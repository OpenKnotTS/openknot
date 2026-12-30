import type { Upserted } from "../src/index.ts";
import {
  command,
  expose,
  guard,
  hook,
  InternalFlowError,
  PostCommitError,
  publisher,
  query,
  unitOfWork,
  upserted,
  writer,
} from "../src/index.ts";
import { unitOfWorkChanges } from "../src/wire.ts";
import { recording } from "./fixtures/unit-of-work.ts";
import { deleted, error, reader, success } from "@openknot-ts/behavior";
import { composeModule, decorate, defineApplication, plug, runApplication, unit } from "@openknot-ts/wire";
import assert from "node:assert/strict";
import { test } from "node:test";

/**
 * What the failures table and the managed receipts paragraph of the README say of a writer call, one row for each
 * caller, failure and cancellation: what the caller of the port receives, and how the execution ends.
 */

const Typed = error("Typed");
interface Role {
  readonly entity: "role";
  readonly id: string;
  readonly name: string;
  readonly version?: number;
}
type Save = (role: Role) => Promise<Upserted<Role>>;

/** A Flow error of another execution, a plain error and a typed error, each one instance. */
const foreign = PostCommitError("publications", new Error("foreign"));
const plain = new Error("plain");
const typed = Typed();

function describe(value: unknown): string {
  if (value === undefined) {
    return "none";
  }
  const named = new Map<unknown, string>([
    [foreign, "foreign"],
    [plain, "plain"],
    [typed, "typed"],
  ]).get(value);
  if (named !== undefined) {
    return `${named} itself`;
  }
  const { type, name, cause } = value as { type?: string; name?: string; cause?: unknown };
  return `${type ?? name}${cause === foreign ? " of foreign" : ""}`;
}

type Caller = "command" | "query" | "hook" | "guard" | "unit" | "outside";
type Kind = "foreign" | "typed" | "plain" | "version" | "overlap" | "listener" | "ok";

/** One writer call made by `caller`, with its plug failing as `kind`, and the execution cancelled by the plug or not. */
async function call(caller: Caller, kind: Kind, cancelled: boolean, decorated: boolean) {
  const save = writer<Save>();
  const database = unitOfWork();
  const controller = new AbortController();
  const failures = { foreign, plain, typed } as const;
  const implementation: Save = async (value) => {
    if (cancelled) {
      controller.abort();
    }
    if (kind === "foreign" || kind === "plain" || kind === "typed") {
      throw failures[kind];
    }
    return upserted(kind === "version" ? { ...value, version: 99 } : value);
  };
  let caught: unknown;
  let inner: unknown;
  const body = async (write: Save) => {
    try {
      const role = { entity: "role", id: "a", name: "1", ...(kind === "version" ? { version: 1 } : {}) } as const;
      await (kind === "overlap" ? Promise.all([write(role), write({ ...role, name: "2" })]) : write(role));
    } catch (thrown) {
      caught = thrown;
      throw thrown;
    }
  };
  const used = unit({ lifetime: "scoped", requirements: { save }, factory: ({ save }) => ({ go: () => body(save) }) });
  const checking = guard({ requirements: { save }, run: async (_, ctx) => (await body(ctx.save), success()) });
  const endpoint = expose({ handler: command({ run: () => success() }), guards: { checking } });
  const handlers = {
    command: command({
      unitOfWork: database,
      requirements: { save },
      run: async (_, ctx) => (await body(ctx.save), success()),
    }),
    // @ts-expect-error A query that persists does not compile; the runtime refuses it too.
    query: query({
      unitOfWork: database,
      requirements: { save },
      run: async (_, ctx) => (await body(ctx.save), success()),
    }),
    hook: hook()({ requirements: { save }, run: async (_, ctx) => (await body(ctx.save), success()) }),
    unit: command({
      unitOfWork: database,
      requirements: { used },
      run: async (_, ctx) => (await ctx.used.go(), success()),
    }),
  };
  const providers = [
    plug({ port: database, bind: () => recording([]) }),
    plug({ port: save, bind: () => implementation }),
    used,
    checking,
    endpoint,
    ...Object.values(handlers),
    ...(decorated
      ? [
          decorate(save, {
            requirements: {},
            wrap:
              (next: Save): Save =>
              async (value) => {
                try {
                  return await next(value);
                } catch (thrown) {
                  inner = thrown;
                  throw thrown;
                }
              },
          }),
        ]
      : []),
  ];
  const app = await runApplication(
    defineApplication({ modules: [composeModule({ providers: providers.map((source) => ({ source })) as never })] }),
    { stopOn: [] },
  );
  let ended: unknown;
  try {
    await app.withScope(async (scope) => {
      if (kind === "listener") {
        scope.resolve(unitOfWorkChanges).subscribe({
          recorded() {},
          settled() {},
          committed() {
            throw foreign;
          },
        });
      }
      if (caller === "outside") {
        await body(scope.resolve(save) as Save).catch(() => undefined);
      } else if (caller === "guard") {
        await (app.resolve(endpoint) as (options: object) => Promise<unknown>)({
          input: undefined,
          signal: controller.signal,
        }).catch((thrown: unknown) => void (ended = thrown));
      } else {
        const run = scope.resolve(handlers[caller] as never) as (
          input: unknown,
          options: object,
        ) => Promise<{
          readonly isError: boolean;
          readonly error?: unknown;
        }>;
        const outcome = await run(undefined, { signal: controller.signal, actor: undefined });
        ended = outcome.isError ? outcome.error : undefined;
      }
    });
  } finally {
    await app.stop();
  }
  return { caught: describe(caught), ended: describe(ended), inner: describe(inner) };
}

const callers: readonly Caller[] = ["command", "query", "hook", "guard", "unit", "outside"];
const kinds: readonly Kind[] = ["foreign", "typed", "plain", "version", "overlap", "listener", "ok"];

const EXPECTED: string[] = [
  "command foreign live: caller gets InternalFlowError of foreign, ends with InternalFlowError of foreign",
  "command foreign cancelled: caller gets AbortError, ends with InputCancelledError",
  "command typed live: caller gets typed itself, ends with typed itself",
  "command typed cancelled: caller gets AbortError, ends with InputCancelledError",
  "command plain live: caller gets plain itself, ends with InternalFlowError",
  "command plain cancelled: caller gets AbortError, ends with InputCancelledError",
  "command version live: caller gets TypeError, ends with InternalFlowError",
  "command version cancelled: caller gets AbortError, ends with InternalFlowError",
  "command overlap live: caller gets UnitOfWorkError, ends with UnitOfWorkError",
  "command overlap cancelled: caller gets AbortError, ends with InputCancelledError",
  "command listener live: caller gets none, ends with PostCommitError of foreign",
  "command listener cancelled: caller gets none, ends with InputCancelledError",
  "command ok live: caller gets none, ends with none",
  "command ok cancelled: caller gets none, ends with InputCancelledError",
  "query foreign live: caller gets InternalFlowError of foreign, ends with InternalFlowError of foreign",
  "query foreign cancelled: caller gets AbortError, ends with InputCancelledError",
  "query typed live: caller gets typed itself, ends with typed itself",
  "query typed cancelled: caller gets AbortError, ends with InputCancelledError",
  "query plain live: caller gets plain itself, ends with InternalFlowError",
  "query plain cancelled: caller gets AbortError, ends with InputCancelledError",
  "query version live: caller gets TypeError, ends with InternalFlowError",
  "query version cancelled: caller gets AbortError, ends with InternalFlowError",
  "query overlap live: caller gets UnitOfWorkError, ends with UnitOfWorkError",
  "query overlap cancelled: caller gets AbortError, ends with UnitOfWorkError",
  "query listener live: caller gets UnitOfWorkError, ends with UnitOfWorkError",
  "query listener cancelled: caller gets AbortError, ends with UnitOfWorkError",
  "query ok live: caller gets UnitOfWorkError, ends with UnitOfWorkError",
  "query ok cancelled: caller gets AbortError, ends with UnitOfWorkError",
  "hook foreign live: caller gets InternalFlowError of foreign, ends with InternalFlowError of foreign",
  "hook foreign cancelled: caller gets AbortError, ends with InputCancelledError",
  "hook typed live: caller gets typed itself, ends with typed itself",
  "hook typed cancelled: caller gets AbortError, ends with InputCancelledError",
  "hook plain live: caller gets plain itself, ends with InternalFlowError",
  "hook plain cancelled: caller gets AbortError, ends with InputCancelledError",
  "hook version live: caller gets TypeError, ends with InternalFlowError",
  "hook version cancelled: caller gets AbortError, ends with InputCancelledError",
  "hook overlap live: caller gets none, ends with none",
  "hook overlap cancelled: caller gets AbortError, ends with InputCancelledError",
  "hook listener live: caller gets PostCommitError of foreign, ends with PostCommitError of foreign",
  "hook listener cancelled: caller gets AbortError, ends with InputCancelledError",
  "hook ok live: caller gets none, ends with none",
  "hook ok cancelled: caller gets none, ends with none",
  "guard foreign live: caller gets InternalFlowError of foreign, ends with InternalFlowError of foreign",
  "guard foreign cancelled: caller gets AbortError, ends with InputCancelledError",
  "guard typed live: caller gets typed itself, ends with typed itself",
  "guard typed cancelled: caller gets AbortError, ends with InputCancelledError",
  "guard plain live: caller gets plain itself, ends with InternalFlowError",
  "guard plain cancelled: caller gets AbortError, ends with InputCancelledError",
  "guard version live: caller gets TypeError, ends with InternalFlowError",
  "guard version cancelled: caller gets AbortError, ends with InputCancelledError",
  "guard overlap live: caller gets none, ends with none",
  "guard overlap cancelled: caller gets AbortError, ends with InputCancelledError",
  "guard listener live: caller gets PostCommitError of foreign, ends with PostCommitError of foreign",
  "guard listener cancelled: caller gets AbortError, ends with InputCancelledError",
  "guard ok live: caller gets none, ends with none",
  "guard ok cancelled: caller gets none, ends with InputCancelledError",
  "unit foreign live: caller gets InternalFlowError of foreign, ends with InternalFlowError of foreign",
  "unit foreign cancelled: caller gets AbortError, ends with InputCancelledError",
  "unit typed live: caller gets typed itself, ends with typed itself",
  "unit typed cancelled: caller gets AbortError, ends with InputCancelledError",
  "unit plain live: caller gets plain itself, ends with InternalFlowError",
  "unit plain cancelled: caller gets AbortError, ends with InputCancelledError",
  "unit version live: caller gets TypeError, ends with InternalFlowError",
  "unit version cancelled: caller gets AbortError, ends with InternalFlowError",
  "unit overlap live: caller gets UnitOfWorkError, ends with UnitOfWorkError",
  "unit overlap cancelled: caller gets AbortError, ends with UnitOfWorkError",
  "unit listener live: caller gets none, ends with PostCommitError of foreign",
  "unit listener cancelled: caller gets none, ends with InputCancelledError",
  "unit ok live: caller gets none, ends with none",
  "unit ok cancelled: caller gets none, ends with InputCancelledError",
  "outside foreign live: caller gets InternalFlowError of foreign, ends with none",
  "outside foreign cancelled: caller gets InternalFlowError of foreign, ends with none",
  "outside typed live: caller gets typed itself, ends with none",
  "outside typed cancelled: caller gets typed itself, ends with none",
  "outside plain live: caller gets plain itself, ends with none",
  "outside plain cancelled: caller gets plain itself, ends with none",
  "outside version live: caller gets TypeError, ends with none",
  "outside version cancelled: caller gets TypeError, ends with none",
  "outside overlap live: caller gets none, ends with none",
  "outside overlap cancelled: caller gets none, ends with none",
  "outside listener live: caller gets PostCommitError of foreign, ends with none",
  "outside listener cancelled: caller gets PostCommitError of foreign, ends with none",
  "outside ok live: caller gets none, ends with none",
  "outside ok cancelled: caller gets none, ends with none",
];

test("a writer call fails as the README says, for every caller, failure and cancellation, decorated or not", async () => {
  const rows: string[] = [];
  for (const caller of callers) {
    for (const kind of kinds) {
      for (const cancelled of [false, true]) {
        const plainRow = await call(caller, kind, cancelled, false);
        const decoratedRow = await call(caller, kind, cancelled, true);
        const label = `${caller} ${kind} ${cancelled ? "cancelled" : "live"}`;
        assert.deepEqual(
          { caught: decoratedRow.caught, ended: decoratedRow.ended },
          { caught: plainRow.caught, ended: plainRow.ended },
          `${label}: a decorator changes nothing`,
        );
        if (decoratedRow.inner !== "none") {
          assert.equal(decoratedRow.inner, decoratedRow.caught, `${label}: the decorator sees what the caller sees`);
        }
        rows.push(`${label}: caller gets ${plainRow.caught}, ends with ${plainRow.ended}`);
      }
    }
  }
  assert.deepEqual(rows, EXPECTED);
});

/** A plain unit, called by a command or a hook, calls a port whose plug fails with `fault`; what it and the execution see. */
async function throughPlainUnit(port: "reader" | "writer" | "publisher", caller: "command" | "hook", fault: Error) {
  const find = reader<() => Promise<number>>();
  const save = writer<Save>();
  const events = publisher<string>();
  const database = unitOfWork();
  let caught: unknown;
  const used = unit({
    lifetime: "scoped",
    requirements: { reader: { find }, writer: { save }, publisher: { events } }[port],
    factory: (ports: {
      find?: () => Promise<number>;
      save?: Save;
      events?: { publishNow(value: string): Promise<void> };
    }) => ({
      go: async () => {
        try {
          await {
            reader: () => ports.find!(),
            writer: () => ports.save!({ entity: "role", id: "a", name: "1" }),
            publisher: () => ports.events!.publishNow("x"),
          }[port]();
        } catch (thrown) {
          caught = thrown;
          throw thrown;
        }
      },
    }),
  });
  const handler =
    caller === "command"
      ? command({
          unitOfWork: database,
          requirements: { used },
          run: async (_, ctx) => (await ctx.used.go(), success()),
        })
      : hook()({ requirements: { used }, run: async (_, ctx) => (await ctx.used.go(), success()) });
  const failing = () => Promise.reject(fault);
  const app = await runApplication(
    defineApplication({
      modules: [
        composeModule({
          providers: [
            plug({ port: database, bind: () => recording([]) }),
            {
              reader: plug({ port: find, bind: () => failing }),
              writer: plug({ port: save, bind: () => failing }),
              publisher: plug({ port: events, bind: () => failing }),
            }[port],
            used,
            handler,
          ].map((source) => ({ source })) as never,
        }),
      ],
    }),
    { stopOn: [] },
  );
  try {
    return await app.withScope(async (scope) => {
      const run = scope.resolve(handler as never) as (
        input: unknown,
        options: object,
      ) => Promise<{
        readonly isError: boolean;
        readonly error?: unknown;
      }>;
      const outcome = await run(undefined, { signal: new AbortController().signal, actor: undefined });
      return { caught, ended: outcome.isError ? outcome.error : undefined };
    });
  } finally {
    await app.stop();
  }
}

test("a plain unit's reader is not mapped, while its writer and publisher are", async () => {
  for (const caller of ["command", "hook"] as const) {
    const read = await throughPlainUnit("reader", caller, foreign);
    assert.equal(read.caught, foreign, `${caller}: the reader's failure is thrown as it is`);
    assert.equal(read.ended, foreign, `${caller}: and ends the execution as it is`);
    for (const port of ["writer", "publisher"] as const) {
      const mapped = await throughPlainUnit(port, caller, foreign);
      assert.ok(InternalFlowError.is(mapped.caught) && mapped.caught.cause === foreign, `${caller} ${port}`);
      assert.ok(InternalFlowError.is(mapped.ended) && mapped.ended.cause === foreign, `${caller} ${port}`);
    }
  }
});

test("a typed error a plain unit's writer or publisher plug throws is retained, and its reader's is any other throw", async () => {
  for (const caller of ["command", "hook"] as const) {
    for (const port of ["writer", "publisher"] as const) {
      const kept = await throughPlainUnit(port, caller, typed);
      assert.equal(kept.caught, typed, `${caller} ${port}`);
      assert.equal(kept.ended, typed, `${caller} ${port}: the execution ends with the plug's own error`);
    }
    const read = await throughPlainUnit("reader", caller, typed);
    assert.equal(read.caught, typed, `${caller} reader: the unit still sees the error`);
    assert.ok(
      InternalFlowError.is(read.ended) && read.ended.cause === typed,
      `${caller} reader: it ends the execution as an internal failure`,
    );
  }
});

test("a returned receipt is checked against the versioned entity the call was given, and against nothing else", async () => {
  const { createUnitOfWorkExecutor } = await import("../src/internal/uow-runtime.ts");
  const uow = createUnitOfWorkExecutor();
  const binding = {};
  const state = (version?: number): Role => ({
    entity: "role",
    id: "a",
    name: "n",
    ...(version === undefined ? {} : { version }),
  });
  const attempt = (run: () => unknown, args: readonly unknown[]) =>
    Promise.resolve()
      .then(() => uow.write(run, args, binding))
      .then(
        () => "accepted",
        (thrown: unknown) => (thrown instanceof TypeError ? "TypeError" : String(thrown)),
      );
  // An upsert returns the input's version plus one, a deletion the input's version.
  assert.equal(await attempt(() => upserted(state(4)), [state(3)]), "accepted");
  assert.equal(await attempt(() => upserted(state(3)), [state(3)]), "TypeError");
  assert.equal(await attempt(() => deleted(state(3)), [state(3)]), "accepted");
  assert.equal(await attempt(() => deleted(state(4)), [state(3)]), "TypeError");
  // Only a versioned entity of the same type and id, alone or in an array, is the input.
  assert.equal(await attempt(() => upserted(state(9)), [[state(3)]]), "TypeError");
  assert.equal(await attempt(() => upserted(state(9)), [state()]), "accepted");
  assert.equal(await attempt(() => upserted(state(9)), []), "accepted");
  assert.equal(await attempt(() => upserted(state(9)), [{ ...state(3), id: "b" }]), "accepted");
});
