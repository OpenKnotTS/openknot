import type { ModelWriterMethods, UowActive } from "../src/index.ts";
import {
  broadcast,
  command,
  expose,
  hook,
  InputCancelledError,
  InternalFlowError,
  PostCommitError,
  publisher,
  topic,
  unitOfWork,
  upserted,
  writer,
} from "../src/index.ts";
import { isDefect } from "../src/internal/safety.ts";
import { provideFlow, transactional, unitOfWorkChanges } from "../src/wire.ts";
import type { Consumer } from "./fixtures/port-consumers.ts";
import { consumerOf } from "./fixtures/port-consumers.ts";
import { binding } from "./fixtures/port-writers.ts";
import type { Save, State } from "./fixtures/port-writers.ts";
import { recording } from "./fixtures/unit-of-work.ts";
import { collect } from "./fixtures/uow-executor.ts";
import { deleted, error, failure, model, reader, success } from "@openknot-ts/behavior";
import { errorReporter } from "@openknot-ts/error-reporting/wire";
import type { Decoration, Definition } from "@openknot-ts/wire";
import { composeModule, decorate, defineApplication, override, plug, runApplication, unit } from "@openknot-ts/wire";
import assert from "node:assert/strict";
import { describe, test } from "node:test";

const BadState = error("BadState");
const ExpectedBadState = error("ExpectedBadState", () => ({}), { expected: true });

const state: State = { entity: "role", id: "a", name: "one" };

/**
 * An invalid state fails the execution that made it with an `InternalFlowError`. Each Flow boundary it crosses may wrap
 * it once more, so the invariant's error is somewhere down the causes.
 */
function refusedWith(error: unknown, fault: unknown): boolean {
  for (let current = error; InternalFlowError.is(current); current = current.cause) {
    if (current.cause === fault) {
      return true;
    }
  }
  return false;
}

/** The first cause of an error that is no `InternalFlowError`: what an invalid state failed with at its source. */
function rootCause(error: unknown): unknown {
  let current = error;
  while (InternalFlowError.is(current)) {
    current = current.cause;
  }
  return current;
}

describe("writer delivery characterization", () => {
  for (const [kind, commandCount, directCount] of [
    ["plug", 1, 1],
    ["decorated", 1, 1],
    ["twice", 1, 1],
    ["override", 1, 0],
    ["unit", 1, 0],
    ["unit-decorated", 1, 0],
    ["compose", 1, 1],
  ] as const) {
    for (const [consumer, expected] of [
      ["command", commandCount],
      ["scope", directCount],
    ] as const) {
      test(`${kind} through ${consumer}`, async () => {
        const save = writer<Save>();
        const b = binding(kind, save, async (value) => upserted(value));
        const change = command({
          requirements: { save },
          run: async (_, ctx) => {
            await ctx.save(state);
            return success();
          },
        });
        b.definitions.push(change);
        const app = await runApplication(
          defineApplication({
            modules: [composeModule({ providers: b.definitions.map((source) => ({ source })) })],
          }),
          { overrides: b.overrides, stopOn: [] },
        );
        try {
          const recorded: unknown[] = [],
            committed: unknown[] = [],
            settled: unknown[] = [];
          await app.withScope(async (scope) => {
            scope.resolve(unitOfWorkChanges).subscribe({
              recorded: (value) => {
                recorded.push(value);
              },
              committed: (value) => {
                committed.push(value);
              },
              settled: (value) => {
                settled.push(value);
              },
            });
            if (consumer === "command") {
              const result = await scope.resolve(change)();
              assert.equal(result.isError, false);
            } else {
              await scope.resolve(save)(state);
            }
          });
          assert.equal(recorded.length, expected);
          assert.equal(committed.length, expected);
          assert.equal(settled.length, expected);
          for (const identity of recorded) {
            assert.deepEqual(identity, { entity: "role", id: "a" });
          }
          for (const identities of settled) {
            assert.deepEqual(identities, [{ entity: "role", id: "a" }]);
          }
          for (const changes of committed) {
            assert.deepEqual(changes, [{ entity: "role", id: "a", type: "set", state, writer: save }]);
          }
        } finally {
          await app.stop();
        }
      });
    }
  }
});

// README.md#managed-receipts: a logical write reaches listeners once, even when a decorator wraps the plug.
test("a decorated plug called from a hook outside a unit of work delivers once", async () => {
  const save = writer<Save>();
  const b = binding("decorated", save, async (value) => upserted(value));
  const task = hook()({
    requirements: { save },
    run: async (_, ctx) => {
      await ctx.save(state);
      return success();
    },
  });
  b.definitions.push(task);
  const app = await runApplication(
    defineApplication({ modules: [composeModule({ providers: b.definitions.map((source) => ({ source })) })] }),
    { stopOn: [] },
  );
  try {
    const deliveries: unknown[] = [];
    await app.withScope(async (scope) => {
      scope.resolve(unitOfWorkChanges).subscribe({
        recorded() {},
        settled() {},
        committed: (changes) => {
          deliveries.push(changes);
        },
      });
      const result = await scope.resolve(task)(undefined, { signal: new AbortController().signal, actor: undefined });
      assert.equal(result.isError, false);
    });
    assert.deepEqual(deliveries, [[{ entity: "role", id: "a", type: "set", state, writer: save }]]);
  } finally {
    await app.stop();
  }
});

test("model validation checks every upsert before the implementation and leaves deletions unchecked", async () => {
  const fault = new Error("invalid state");
  const Item = model<State>()({ invariants: (value) => (value.name ? success() : failure(fault)) });
  const items = writer(Item);
  const invalid = { ...state, name: "" };
  const calls: string[] = [];
  const data = {
    upsert: async (s: State) => {
      calls.push("upsert");
      return upserted(s);
    },
    upsertAll: async (ss: readonly State[]) => {
      calls.push("upsertAll");
      return ss.map(upserted);
    },
    delete: async (s: State) => {
      calls.push("delete");
      return deleted(s);
    },
    deleteAll: async (ss: readonly State[]) => {
      calls.push("deleteAll");
      return ss.map(deleted);
    },
  };
  const change = command<"single" | "batch" | "delete" | "deleteAll">()({
    requirements: { items },
    run: async (mode, ctx) => {
      if (mode === "single") {
        await ctx.items.upsert(invalid);
      }
      if (mode === "batch") {
        await ctx.items.upsertAll([state, invalid]);
      }
      if (mode === "delete") {
        await ctx.items.delete(invalid);
      }
      if (mode === "deleteAll") {
        await ctx.items.deleteAll([invalid]);
      }
      return success();
    },
  });
  const app = await runApplication(
    defineApplication({
      modules: [composeModule({ providers: { change, storage: plug({ port: items, bind: () => data }) } })],
    }),
    { stopOn: [] },
  );
  try {
    for (const mode of ["single", "batch"] as const) {
      const result = await app.withScope((scope) => scope.resolve(change)(mode));
      assert.ok(result.isError);
      assert.ok(refusedWith(result.error, fault));
      assert.deepEqual(calls, []);
    }
    for (const mode of ["delete", "deleteAll"] as const) {
      const result = await app.withScope((scope) => scope.resolve(change)(mode));
      assert.equal(result.isError, false);
    }
    assert.deepEqual(calls, ["delete", "deleteAll"]);
  } finally {
    await app.stop();
  }
});

test("standalone managed writes report listener failures after delivery, singly and together", async () => {
  const cases: readonly (readonly ("recorded" | "committed" | "settled")[])[] = [
    ["recorded"],
    ["committed"],
    ["settled"],
    ["recorded", "committed", "settled"],
  ];
  for (const phases of cases) {
    const save = writer<Save>();
    const failures = {
      recorded: new Error("recorded"),
      committed: new Error("committed"),
      settled: new Error("settled"),
    };
    const source = plug({ port: save, bind: () => async (value) => upserted(value) });
    const app = await runApplication(defineApplication({ modules: [composeModule({ providers: { source } })] }), {
      stopOn: [],
    });
    try {
      await app.withScope(async (scope) => {
        scope.resolve(unitOfWorkChanges).subscribe({
          recorded() {
            if (phases.includes("recorded")) {
              throw failures.recorded;
            }
          },
          committed() {
            if (phases.includes("committed")) {
              throw failures.committed;
            }
          },
          settled() {
            if (phases.includes("settled")) {
              throw failures.settled;
            }
          },
        });
        await assert.rejects(scope.resolve(save)(state), (error) => {
          assert.ok(PostCommitError.is(error));
          assert.equal(error.type, "PostCommitError");
          assert.equal(error.phase, "changes");
          if (phases.length === 1) {
            assert.equal(error.cause, failures[phases[0]!]);
          } else {
            assert.ok(error.cause instanceof AggregateError);
            assert.deepEqual(error.cause.errors, [failures.committed, failures.recorded, failures.settled]);
          }
          return true;
        });
      });
    } finally {
      await app.stop();
    }
  }
});

test("model validation runs before write recording and validates a full batch before starting the plug", async () => {
  const events: string[] = [];
  const invalid = new Error("invalid");
  const Item = model<State>()({
    invariants: (value) => {
      events.push(`validate:${value.name}`);
      return value.name === "bad" ? failure(invalid) : success();
    },
  });
  const items = writer(Item);
  const database = unitOfWork();
  const bad = { ...state, id: "b", name: "bad" };
  const source = {
    upsert: async (value: State) => {
      events.push("plug:upsert");
      return upserted(value);
    },
    upsertAll: async (values: readonly State[]) => {
      events.push("plug:upsertAll");
      return values.map(upserted);
    },
    delete: async (value: State) => deleted(value),
    deleteAll: async (values: readonly State[]) => values.map(deleted),
  };
  const change = command({
    unitOfWork: database,
    requirements: { items },
    run: async (_, ctx) => {
      try {
        await ctx.items.upsertAll([state, bad]);
      } catch (error) {
        // An undecorated call is refused once, where its state is found invalid.
        assert.ok(InternalFlowError.is(error) && error.cause === invalid);
        events.push("caught");
      }
      return success();
    },
  });
  const app = await runApplication(
    defineApplication({
      modules: [
        composeModule({ providers: { change, database: plug({ port: database, bind: () => recording(events) }) } }),
      ],
    }),
    { overrides: [override(items, source)], stopOn: [] },
  );
  try {
    const result = await app.withScope((scope) => scope.resolve(change)());
    assert.equal(result.isError, false);
    assert.deepEqual(events, ["validate:one", "validate:bad", "caught", "commit"]);
  } finally {
    await app.stop();
  }
});

type Shaping = "undecorated" | "same" | "valid" | "invalid";

const invalid = new Error("invalid state");
const named = (id: string): State => ({ ...state, id, name: `name ${id}` });
const unnamed: State = { ...state, id: "unnamed", name: "" };
/** What a decorator makes of each state it is given: the same object, a valid one or an invalid one. */
const shaped = (shaping: Shaping, value: State): State =>
  shaping === "valid" ? { ...value, name: "changed" } : shaping === "invalid" ? { ...value, name: "" } : value;

interface Observation {
  readonly checks: number;
  readonly received: readonly State[];
  readonly delivered: readonly string[];
  readonly failure: (Error & { readonly type?: string; readonly cause?: unknown }) | undefined;
}

/** One call of a model writer's upsert or upsertAll that a plug binds, through a consumer, as the rules observe it. */
async function observeUpserts(options: {
  readonly method: "upsert" | "upsertAll";
  readonly consumer: Consumer | "scope";
  readonly shaping: Shaping;
  readonly valid: boolean;
  readonly cancelled?: boolean;
}): Promise<Observation> {
  const { method, consumer, shaping, valid, cancelled = false } = options;
  let checks = 0;
  const Item = model<State>()({
    invariants: (value) => {
      checks++;
      return value.name ? success() : failure(invalid);
    },
  });
  const items = writer(Item);
  const received: State[] = [];
  const delivered: string[] = [];
  const implementation = {
    upsert: async (value: State) => (received.push(value), upserted(value)),
    upsertAll: async (values: readonly State[]) => (received.push(...values), values.map(upserted)),
    delete: async (value: State) => deleted(value),
    deleteAll: async (values: readonly State[]) => values.map(deleted),
  };
  const given = method === "upsert" ? named("a") : [named("a"), named("b")];
  const input = valid ? given : Array.isArray(given) ? [given[0]!, unnamed] : unnamed;
  const cancel = new AbortController();
  const use = async (resolved: ModelWriterMethods<typeof Item>) => {
    if (cancelled) {
      cancel.abort();
    }
    await (Array.isArray(input) ? resolved.upsertAll(input) : resolved.upsert(input as State));
    return success();
  };
  const providers: (Definition | Decoration)[] = [plug({ port: items, bind: () => implementation })];
  if (shaping !== "undecorated") {
    providers.push(
      decorate(items, {
        requirements: {},
        wrap: (inner) => ({
          ...inner,
          upsert: (value) => inner.upsert(shaped(shaping, value)),
          upsertAll: (values) => inner.upsertAll(values.map((value) => shaped(shaping, value))),
        }),
      }),
    );
  }
  const consumed = consumerOf(
    items,
    consumer === "scope" ? "command" : consumer,
    (resolved) => use(resolved as never),
    [],
  );
  const app = await runApplication(
    defineApplication({
      modules: [
        ...consumed.modules,
        composeModule({ providers: [...providers, ...consumed.definitions].map((source) => ({ source })) }),
      ],
    }),
    { stopOn: [] },
  );
  try {
    let thrown: unknown;
    await app.withScope(async (scope) => {
      scope.resolve(unitOfWorkChanges).subscribe({
        recorded: (id) => void delivered.push(`recorded:${id.id}`),
        committed: (changes) => void delivered.push(`committed:${changes.map((change) => change.id).join(",")}`),
        settled: (ids) => void delivered.push(`settled:${ids.map((id) => id.id).join(",")}`),
      });
      if (consumer === "scope") {
        await use(scope.resolve(items) as never).catch((error: unknown) => void (thrown = error));
      } else {
        const outcome = await consumed.invoke(app, scope, cancel.signal);
        thrown = outcome.isError ? outcome.error : undefined;
      }
    });
    return { checks, received, delivered, failure: thrown as Observation["failure"] };
  } finally {
    await app.stop();
  }
}

describe("model invariants hold at the consumer and at the plug", () => {
  const consumers = ["command", "hook", "guard", "unit", "scope"] as const;
  // Handlers, hooks and guards check at their own boundary; a plain unit and a direct call reach the plug alone.
  const bounded = (consumer: (typeof consumers)[number]) => consumer !== "unit" && consumer !== "scope";

  for (const consumer of consumers) {
    test(`a plug never receives invalid state from ${consumer}, however a decorator shapes it`, async () => {
      for (const method of ["upsert", "upsertAll"] as const) {
        for (const shaping of ["undecorated", "same", "valid", "invalid"] as const) {
          for (const valid of [true, false]) {
            const label = `${method}, ${shaping}, ${valid ? "valid" : "invalid"} input`;
            const seen = await observeUpserts({ method, consumer, shaping, valid });
            const count = method === "upsert" ? 1 : 2;
            // A decorator that makes valid state of invalid input repairs it for a caller with no boundary of its own.
            const rejected = shaping === "invalid" || (!valid && (bounded(consumer) || shaping !== "valid"));
            if (rejected) {
              assert.deepEqual(seen.received, [], label);
              assert.deepEqual(seen.delivered, [], label);
              assert.equal(seen.failure?.type, "InternalFlowError", label);
              assert.ok(refusedWith(seen.failure, invalid), label);
            } else {
              assert.equal(seen.failure, undefined, label);
              assert.deepEqual(
                seen.received.map((value) => value.name),
                method === "upsert"
                  ? [shaped(shaping, named("a")).name]
                  : [shaped(shaping, named("a")).name, shaped(shaping, named("b")).name],
                label,
              );
              assert.ok(
                seen.delivered.some((event) => event.startsWith("committed")),
                label,
              );
            }
            // Each state is checked once, where it is given; one a decorator changes is checked again where it arrives.
            const outer = bounded(consumer) ? count : 0;
            const expected =
              bounded(consumer) && !valid
                ? count
                : shaping === "valid"
                  ? outer + count
                  : shaping === "invalid"
                    ? outer + 1
                    : count;
            assert.equal(seen.checks, expected, label);
          }
        }
      }
    });
  }

  test("cancellation is checked before invariants", async () => {
    for (const consumer of ["command", "hook", "guard"] as const) {
      for (const shaping of ["undecorated", "invalid"] as const) {
        const seen = await observeUpserts({ method: "upsert", consumer, shaping, valid: false, cancelled: true });
        const label = `${consumer}, ${shaping}`;
        assert.equal(seen.failure?.type, "InputCancelledError", label);
        assert.equal(seen.checks, 0, label);
        assert.deepEqual(seen.received, [], label);
      }
    }
  });

  test("a write another model's writer makes inside a decorator is checked against its own model", async () => {
    for (const accepted of [false, true]) {
      const strict = new Error("too short");
      const Item = model<State>()({ invariants: (value) => (value.name ? success() : failure(invalid)) });
      const Strict = model<State>()({
        invariants: (value) => (accepted || value.name.length > 3 ? success() : failure(strict)),
      });
      const items = writer(Item);
      const others = writer(Strict);
      const reached = { items: [] as State[], others: [] as State[] };
      const implementation = (name: keyof typeof reached) => ({
        upsert: async (value: State) => (reached[name].push(value), upserted(value)),
        upsertAll: async (values: readonly State[]) => (reached[name].push(...values), values.map(upserted)),
        delete: async (value: State) => deleted(value),
        deleteAll: async (values: readonly State[]) => values.map(deleted),
      });
      const change = command({
        requirements: { items },
        // The object the decorator hands on is one the writer of `items` has checked already.
        run: async (_, ctx) => (await ctx.items.upsert({ ...state, name: "one" }), success()),
      });
      const app = await runApplication(
        defineApplication({
          modules: [
            composeModule({
              providers: [
                change,
                plug({ port: items, bind: () => implementation("items") }),
                plug({ port: others, bind: () => implementation("others") }),
                decorate(items, {
                  requirements: { others },
                  wrap: (inner, { others }) => ({
                    ...inner,
                    upsert: async (value) => (await others.upsert(value), inner.upsert(value)),
                  }),
                }),
              ].map((source) => ({ source })),
            }),
          ],
        }),
        { stopOn: [] },
      );
      try {
        const result = await app.withScope((scope) => scope.resolve(change)());
        assert.equal(result.isError, !accepted, `${accepted}`);
        if (result.isError) {
          assert.ok(refusedWith(result.error, strict));
        }
        assert.deepEqual(
          reached.others.map((value) => value.name),
          accepted ? ["one"] : [],
          `${accepted}`,
        );
        assert.deepEqual(
          reached.items.map((value) => value.name),
          accepted ? ["one"] : [],
          `${accepted}`,
        );
      } finally {
        await app.stop();
      }
    }
  });

  test("concurrent writes of one writer check their own states, in a Unit of Work and outside it", async () => {
    for (const inside of [true, false]) {
      for (const shaping of ["undecorated", "same", "valid"] as const) {
        let checks = 0;
        const Item = model<State>()({ invariants: (value) => (checks++, value.name ? success() : failure(invalid)) });
        const items = writer(Item);
        const received: string[] = [];
        const providers: (Definition | Decoration)[] = [
          plug({
            port: items,
            bind: () => ({
              upsert: async (value: State) => (received.push(value.id), upserted(value)),
              upsertAll: async (values: readonly State[]) => values.map(upserted),
              delete: async (value: State) => deleted(value),
              deleteAll: async (values: readonly State[]) => values.map(deleted),
            }),
          }),
        ];
        if (shaping !== "undecorated") {
          providers.push(
            decorate(items, {
              requirements: {},
              wrap: (inner) => ({
                ...inner,
                // Yielding lets the calls overlap, each one inside its own decorator.
                upsert: async (value) => {
                  await new Promise((resolve) => setImmediate(resolve));
                  return inner.upsert(shaped(shaping, value));
                },
              }),
            }),
          );
        }
        const states = [named("a"), unnamed, named("b")];
        const settle = (write: (value: State) => Promise<unknown>) =>
          Promise.allSettled(states.map(async (value) => write(value)));
        const statuses = async (call: () => ReturnType<typeof settle>) => (await call()).map(({ status }) => status);
        const change = command({
          requirements: { items },
          run: async (_, ctx) => {
            const settled = await statuses(() => settle((value) => ctx.items.upsert(value)));
            // Inside a Unit of Work the consumer's boundary refuses the invalid state whatever a decorator would make.
            assert.deepEqual(settled, ["fulfilled", "rejected", "fulfilled"], `${shaping} inside`);
            return success();
          },
        });
        const app = await runApplication(
          defineApplication({
            modules: [composeModule({ providers: [change, ...providers].map((source) => ({ source })) as never })],
          }),
          { stopOn: [] },
        );
        try {
          const label = `${shaping}, ${inside ? "inside" : "outside"}`;
          if (inside) {
            const result = await app.withScope((scope) => scope.resolve(change)());
            assert.equal(result.isError, false, label);
            assert.deepEqual(received.sort(), ["a", "b"], label);
            assert.equal(checks, shaping === "valid" ? 5 : 3, label);
          } else {
            // Outside, only the plug checks, and what a decorator changes is what it checks.
            const settled = await app.withScope((scope) =>
              statuses(() => settle((value) => scope.resolve(items).upsert(value))),
            );
            assert.deepEqual(
              settled,
              shaping === "valid" ? ["fulfilled", "fulfilled", "fulfilled"] : ["fulfilled", "rejected", "fulfilled"],
              label,
            );
            assert.deepEqual(received.sort(), shaping === "valid" ? ["a", "b", "unnamed"] : ["a", "b"], label);
            assert.equal(checks, 3, label);
          }
        } finally {
          await app.stop();
        }
      }
    }
  });

  test("a write that ended keeps none of the states its invariants checked, though a timer keeps its context", async () => {
    const kept: WeakRef<object>[] = [];
    const timers: NodeJS.Timeout[] = [];
    // A native timer keeps the context of the write that started it, as a client's command timeout does.
    const hold = () => void timers.push(setTimeout(() => undefined, 60_000).unref());
    const Item = model<State>()({ invariants: (value) => (value.name ? success() : failure(invalid)) });
    const items = writer(Item);
    const change = command({
      requirements: { items },
      run: async (_, ctx) => {
        const draft = { ...state, name: "draft" };
        kept.push(new WeakRef(draft));
        await ctx.items.upsert(draft);
        await ctx.items.upsertAll([{ ...state, name: "batch" }]);
        return success();
      },
    });
    const app = await runApplication(
      defineApplication({
        modules: [
          composeModule({
            providers: [
              change,
              plug({
                port: items,
                bind: () => ({
                  upsert: async (value: State) => (hold(), upserted({ ...value })),
                  upsertAll: async (values: readonly State[]) => (
                    hold(),
                    values.map((value) => upserted({ ...value }))
                  ),
                  delete: async (value: State) => deleted(value),
                  deleteAll: async (values: readonly State[]) => values.map(deleted),
                }),
              }),
              decorate(items, {
                requirements: {},
                wrap: (inner) => ({
                  ...inner,
                  upsert: (value) => {
                    const changed = { ...value, name: "changed" };
                    kept.push(new WeakRef(changed));
                    hold();
                    return inner.upsert(changed);
                  },
                  upsertAll: (values) => {
                    kept.push(...values.map((value) => new WeakRef(value)));
                    hold();
                    return inner.upsertAll(values);
                  },
                }),
              }),
            ].map((source) => ({ source })) as never,
          }),
        ],
      }),
      { stopOn: [] },
    );
    try {
      const result = await app.withScope((scope) => scope.resolve(change)());
      assert.equal(result.isError, false);
      await collect();
      assert.equal(kept.length, 3);
      assert.deepEqual(
        kept.map((value) => value.deref() !== undefined),
        [false, false, false],
      );
    } finally {
      for (const timer of timers) {
        clearTimeout(timer);
      }
      await app.stop();
    }
  });
});

/** One instance, which every invalid state of the `shared` rows fails with, in every execution. */
const sharedFault = new Error("shared");

/** What an invariant fails with: returned as a failure or thrown, an error of any kind or a value that is none. */
const kinds = [
  "untyped",
  "typed",
  "expected",
  "schema",
  "flow",
  "shared",
  "thrown primitive",
  "thrown typed",
  "thrown expected",
] as const;
type Kind = (typeof kinds)[number];

/** The invariants of a model for a kind, and the error a caller finds at the end of the causes of an invalid state. */
function invalidWith(kind: Kind): { readonly invariants: never; readonly fault: unknown } {
  const fault =
    kind === "typed" || kind === "thrown typed"
      ? BadState()
      : kind === "expected" || kind === "thrown expected"
        ? ExpectedBadState()
        : kind === "flow"
          ? InputCancelledError(new Error("authored"))
          : kind === "shared"
            ? sharedFault
            : kind === "thrown primitive"
              ? "invalid"
              : new Error("invalid");
  const schema = {
    "~standard": {
      version: 1,
      vendor: "test",
      validate: (value: State) => (value.name ? { value } : { issues: [{ message: "invalid" }] }),
    },
  };
  const invariants = kind.startsWith("thrown")
    ? (value: State) => {
        if (!value.name) {
          throw fault;
        }
        return success();
      }
    : (value: State) => (value.name ? success() : failure(fault as Error));
  return { invariants: (kind === "schema" ? schema : invariants) as never, fault };
}

/** An invalid state is the invariant's error at the end of the causes, or a schema's `ModelValidationError`. */
function assertInvalidWith(kind: Kind, error: unknown, fault: unknown, label: string): void {
  if (kind === "schema") {
    assert.equal((rootCause(error) as { type?: string }).type, "ModelValidationError", label);
  } else {
    assert.ok(refusedWith(error, fault), label);
  }
}

for (const kind of kinds) {
  test(`invariant refusals are defects, never plug failures: ${kind}`, async () => {
    for (const path of ["direct", "same", "other", "two levels", "unit"] as const) {
      for (const mode of ["awaited", "caught", "unawaited"] as const) {
        for (const inside of [false, true]) {
          const label = `${kind}, ${path}, ${mode}, ${inside ? "work" : "outside"}`;
          const { invariants, fault } = invalidWith(kind);
          const Item = model<State>()({ invariants });
          const items = writer(Item),
            audit = writer(Item),
            third = writer(Item);
          const database = unitOfWork();
          const log: string[] = [];
          let signal: AbortSignal | undefined;
          const source = {
            upsert: async (value: State) => (log.push("stored"), upserted(value)),
            upsertAll: async (values: readonly State[]) => values.map(upserted),
            delete: async (value: State) => deleted(value),
            deleteAll: async (values: readonly State[]) => values.map(deleted),
          };
          const run = async (_: unknown, ctx: { items: ModelWriterMethods<typeof Item>; signal: AbortSignal }) => {
            signal = ctx.signal;
            try {
              const pending = ctx.items.upsert(path === "direct" ? { ...state, name: "" } : state);
              if (mode === "unawaited") {
                void pending.catch(() => undefined);
              } else {
                await pending;
              }
            } catch (error) {
              if (mode !== "caught") {
                throw error;
              }
            }
            return success();
          };
          const handler = command({ unitOfWork: database, requirements: { items }, run });
          const task = hook()({ requirements: { items }, run });
          const change = inside ? handler : task;
          const relay = unit({
            lifetime: "scoped",
            requirements: { audit },
            factory: ({ audit }) => ({ save: (value: State) => audit.upsert(value) }),
          });
          const definitions: (Definition | Decoration)[] = [
            change,
            plug({ port: database, bind: () => recording(log) }),
            plug({ port: items, bind: () => source }),
            plug({ port: audit, bind: () => source }),
            plug({ port: third, bind: () => source }),
          ];
          if (path === "same") {
            definitions.push(
              decorate(items, {
                requirements: {},
                wrap: (inner) => ({ ...inner, upsert: (value) => inner.upsert({ ...value, name: "" }) }),
              }),
            );
          }
          if (path === "other" || path === "two levels") {
            definitions.push(
              decorate(items, {
                requirements: { audit },
                wrap: (inner, { audit }) => ({
                  ...inner,
                  upsert: async (value) => {
                    await audit.upsert(path === "other" ? { ...value, name: "" } : value);
                    return inner.upsert(value);
                  },
                }),
              }),
            );
          }
          if (path === "two levels") {
            definitions.push(
              decorate(audit, {
                requirements: { third },
                wrap: (inner, { third }) => ({
                  ...inner,
                  upsert: async (value) => {
                    await third.upsert({ ...value, name: "" });
                    return inner.upsert(value);
                  },
                }),
              }),
            );
          }
          if (path === "unit") {
            definitions.push(
              relay,
              decorate(items, {
                requirements: { relay },
                wrap: (inner, { relay }) => ({
                  ...inner,
                  upsert: async (value) => {
                    await relay.save({ ...value, name: "" });
                    return inner.upsert(value);
                  },
                }),
              }),
            );
          }
          const app = await runApplication(
            defineApplication({ modules: [composeModule({ providers: definitions.map((source) => ({ source })) })] }),
            { stopOn: [] },
          );
          try {
            const result = await app.withScope((scope) => {
              scope.resolve(unitOfWorkChanges).subscribe({
                recorded: () => void log.push("recorded"),
                committed: () => void log.push("committed"),
                settled: () => void log.push("settled"),
              });
              return inside
                ? scope.resolve(handler)()
                : scope.resolve(task)(undefined, {
                    signal: new AbortController().signal,
                    actor: undefined,
                  });
            });
            const shouldFail =
              mode === "awaited" ||
              (mode === "unawaited" && (path === "direct" || path === "same")) ||
              (inside && path !== "direct");
            assert.equal(result.isError, shouldFail, label);
            if (result.isError) {
              assert.equal(result.error.type, "InternalFlowError", label);
              assertInvalidWith(kind, result.error, fault, label);
              assert.equal(isDefect(result.error, signal), true, label);
            }
            assert.equal(log.includes("stored"), false, label);
            assert.equal(log.includes("recorded"), false, label);
            assert.equal(log.includes("committed"), false, label);
            if (inside) {
              assert.deepEqual(log, [shouldFail ? "rollback" : "commit"], label);
            }
          } finally {
            await app.stop();
          }
        }
      }
    }
  });
}

test("a decorator can catch a refusal and write a valid state", async () => {
  const item = model<State>()({ invariants: (value) => (value.name ? success() : failure(new Error("invalid"))) });
  const items = writer(item);
  const database = unitOfWork();
  const log: string[] = [];
  const change = command({
    unitOfWork: database,
    requirements: { items },
    run: async (_, ctx) => {
      await ctx.items.upsert(state);
      return success();
    },
  });
  const app = await runApplication(
    defineApplication({
      modules: [
        composeModule({
          providers: [
            change,
            plug({ port: database, bind: () => recording(log) }),
            plug({
              port: items,
              bind: () => ({
                upsert: async (value: State) => (log.push("stored"), upserted(value)),
                upsertAll: async (values: readonly State[]) => values.map(upserted),
                delete: async (value: State) => deleted(value),
                deleteAll: async (values: readonly State[]) => values.map(deleted),
              }),
            }),
            decorate(items, {
              requirements: {},
              wrap: (inner) => ({
                ...inner,
                upsert: async (value) => {
                  try {
                    await inner.upsert({ ...value, name: "" });
                  } catch {}
                  return inner.upsert(value);
                },
              }),
            }),
          ].map((source) => ({ source })),
        }),
      ],
    }),
    { stopOn: [] },
  );
  try {
    const result = await app.withScope((scope) => scope.resolve(change)());
    assert.equal(result.isError, false);
    assert.deepEqual(log, ["stored", "commit"]);
  } finally {
    await app.stop();
  }
});

test("a nested execution's invariant failure remains foreign to the enclosing write", async () => {
  const fault = BadState();
  const Item = model<State>()({ invariants: (value) => (value.name ? success() : failure(fault)) });
  const items = writer(Item),
    audit = writer(Item);
  const source = {
    upsert: async (value: State) => upserted(value),
    upsertAll: async (values: readonly State[]) => values.map(upserted),
    delete: async (value: State) => deleted(value),
    deleteAll: async (values: readonly State[]) => values.map(deleted),
  };
  const nested = hook()({
    requirements: { audit },
    run: async (_, ctx) => {
      await ctx.audit.upsert({ ...state, name: "" });
      return success();
    },
  });
  const outer = hook()({
    requirements: { items },
    run: async (_, ctx) => {
      await ctx.items.upsert(state);
      return success();
    },
  });
  let invoke: (() => Promise<unknown>) | undefined;
  let nestedFailure: unknown;
  const app = await runApplication(
    defineApplication({
      modules: [
        composeModule({
          providers: [
            nested,
            outer,
            plug({ port: items, bind: () => source }),
            plug({ port: audit, bind: () => source }),
            decorate(items, {
              requirements: {},
              wrap: (inner) => ({
                ...inner,
                upsert: async (value) => {
                  const result = (await invoke?.()) as { isError: boolean; error?: Error };
                  nestedFailure = result.error;
                  if (result.isError) {
                    throw result.error;
                  }
                  return inner.upsert(value);
                },
              }),
            }),
          ].map((source) => ({ source })),
        }),
      ],
    }),
    { stopOn: [] },
  );
  try {
    const result = await app.withScope((scope) => {
      invoke = () => scope.resolve(nested)(undefined, { signal: new AbortController().signal, actor: undefined });
      return scope.resolve(outer)(undefined, { signal: new AbortController().signal, actor: undefined });
    });
    assert.ok(result.isError);
    assert.equal(result.error.type, "InternalFlowError");
    assert.equal(result.error.cause, nestedFailure);
    assert.ok(refusedWith(nestedFailure, fault));
  } finally {
    await app.stop();
  }
});

test("one error instance that is an invariant's and a plug's keeps each role", async () => {
  const fault = ExpectedBadState();
  const items = writer(model<State>()({ invariants: (value) => (value.name ? success() : failure(fault)) }));
  const generic = writer<() => Promise<void>>();
  const database = unitOfWork();
  const reports: boolean[] = [];
  const log: string[] = [];
  let signal: AbortSignal | undefined;
  let refusal: unknown;
  const change = command({
    unitOfWork: database,
    requirements: { items, generic },
    run: async (_, ctx) => {
      signal = ctx.signal;
      try {
        await ctx.items.upsert({ ...state, name: "" });
      } catch (error) {
        refusal = error;
      }
      await ctx.generic();
      return success();
    },
  });
  const source = {
    upsert: async (value: State) => upserted(value),
    upsertAll: async (values: readonly State[]) => values.map(upserted),
    delete: async (value: State) => deleted(value),
    deleteAll: async (values: readonly State[]) => values.map(deleted),
  };
  const app = await runApplication(
    defineApplication({
      modules: [
        composeModule({
          providers: [
            change,
            unit({ provides: errorReporter, factory: () => (report) => reports.push(report.expected) }),
            plug({ port: database, bind: () => recording(log) }),
            plug({ port: items, bind: () => source }),
            plug({
              port: generic,
              bind: () => async () => {
                throw fault;
              },
            }),
          ].map((source) => ({ source })),
        }),
      ],
    }),
    { stopOn: [] },
  );
  try {
    const result = await app.withScope((scope) => scope.resolve(change)());
    assert.ok(InternalFlowError.is(refusal) && refusedWith(refusal, fault));
    assert.ok(result.isError);
    assert.equal(result.error, fault);
    assert.equal(isDefect(refusal, signal), true);
    assert.equal(isDefect(fault, signal), false);
    assert.deepEqual(log, ["rollback"]);
  } finally {
    await app.stop();
  }
});

test("a refusal and a plug failure end the same way under cancellation", async () => {
  for (const path of ["direct", "same", "other", "two levels"] as const) {
    for (const timing of ["before", "after", "none"] as const) {
      for (const signal of ["work", "nested"] as const) {
        for (const use of ["awaited", "caught", "unawaited"] as const) {
          const run = async (kind: "refusal" | "plug") => {
            const log: string[] = [];
            const reports: string[] = [];
            const controller = new AbortController();
            const fault = new Error("failure");
            const item = model<State>()({ invariants: (value) => (value.name ? success() : failure(fault)) });
            const items = writer(item),
              audit = writer(item),
              third = writer(item),
              database = unitOfWork();
            const source = {
              upsert: async (value: State) => {
                if (kind === "plug") {
                  throw fault;
                }
                return upserted(value);
              },
              upsertAll: async (values: readonly State[]) => values.map(upserted),
              delete: async (value: State) => deleted(value),
              deleteAll: async (values: readonly State[]) => values.map(deleted),
            };
            const failing = <T>(call: () => Promise<T>): Promise<T> => {
              if (timing === "before") {
                controller.abort(new Error("cancelled"));
              }
              const fail = (error: unknown): never => {
                if (timing === "after") {
                  controller.abort(new Error("cancelled"));
                }
                throw error;
              };
              try {
                return call().catch(fail);
              } catch (error) {
                return fail(error);
              }
            };
            const input = kind === "refusal" ? { ...state, name: "" } : state;
            const nested = command({
              unitOfWork: database,
              requirements: { items },
              run: async (_, ctx) => {
                try {
                  const pending = path === "direct" ? failing(() => ctx.items.upsert(input)) : ctx.items.upsert(state);
                  if (use === "unawaited") {
                    void pending.catch(() => undefined);
                  } else {
                    await pending;
                  }
                } catch (error) {
                  if (use !== "caught") {
                    throw error;
                  }
                }
                return success();
              },
            });
            const outer = command({
              unitOfWork: database,
              requirements: { nested },
              run: async (_, ctx) => ctx.nested(undefined, signal === "nested" ? { signal: controller.signal } : {}),
            });
            const endpoint = expose({ handler: outer });
            const definitions: (Definition | Decoration)[] = [
              unit({ provides: errorReporter, factory: () => (report) => reports.push((report.error as Error).name) }),
              nested,
              outer,
              plug({ port: database, bind: () => recording(log) }),
              ...[items, audit, third].map((port) => plug({ port, bind: () => source })),
            ];
            if (path === "same") {
              definitions.push(
                decorate(items, {
                  requirements: {},
                  wrap: (inner) => ({ ...inner, upsert: () => failing(() => inner.upsert(input)) }),
                }),
              );
            }
            if (path === "other" || path === "two levels") {
              definitions.push(
                decorate(items, {
                  requirements: { audit },
                  wrap: (inner, { audit }) => ({
                    ...inner,
                    upsert: async (value) => {
                      await (path === "other" ? failing(() => audit.upsert(input)) : audit.upsert(value));
                      return inner.upsert(value);
                    },
                  }),
                }),
              );
            }
            if (path === "two levels") {
              definitions.push(
                decorate(audit, {
                  requirements: { third },
                  wrap: (inner, { third }) => ({
                    ...inner,
                    upsert: async (value) => {
                      await failing(() => third.upsert(input));
                      return inner.upsert(value);
                    },
                  }),
                }),
              );
            }
            const app = await runApplication(
              defineApplication({
                modules: [
                  composeModule({ providers: definitions.map((source) => ({ source })) }),
                  provideFlow([endpoint as never]),
                ],
              }),
              { stopOn: [] },
            );
            try {
              let problem: Error | undefined;
              try {
                await app.resolve(endpoint)({
                  input: undefined,
                  ...(signal === "work" ? { signal: controller.signal } : {}),
                });
              } catch (error) {
                problem = error as Error;
              }
              return {
                type: problem === undefined ? "success" : (problem as Error & { type: string }).type,
                cause: (rootCause(problem) as Error | undefined)?.name,
                causeIsFault: refusedWith(problem, fault),
                log,
                reports,
              };
            } finally {
              await app.stop();
            }
          };
          const refusal = await run("refusal"),
            plugFailure = await run("plug");
          const label = `${path} ${timing} ${signal} ${use}`;
          if (timing !== "none" && !(path === "direct" && timing === "after" && use === "unawaited")) {
            assert.deepEqual(refusal, plugFailure, label);
            if (refusal.type === "InputCancelledError") {
              assert.deepEqual(refusal.reports, [], label);
            }
          } else if (timing === "none") {
            if (path === "direct" && use === "caught") {
              assert.equal(refusal.type, "success", label);
              assert.deepEqual(refusal.log, ["commit"], label);
              assert.deepEqual(refusal.reports, [], label);
              assert.equal(plugFailure.type, "InternalFlowError", label);
              assert.equal(plugFailure.causeIsFault, true, label);
              assert.deepEqual(plugFailure.log, ["rollback"], label);
              assert.deepEqual(plugFailure.reports, ["InternalFlowError"], label);
            } else {
              assert.deepEqual(refusal, plugFailure, label);
              assert.equal(refusal.type, "InternalFlowError", label);
              assert.equal(refusal.causeIsFault, true, label);
              assert.deepEqual(refusal.log, ["rollback"], label);
            }
          } else {
            assert.equal(refusal.type, "InternalFlowError", label);
            assert.equal(plugFailure.type, "InputCancelledError", label);
            assert.deepEqual(refusal.log, ["rollback"], label);
            assert.deepEqual(plugFailure.log, ["rollback"], label);
            assert.deepEqual(refusal.reports, ["InternalFlowError"], label);
            assert.deepEqual(plugFailure.reports, [], label);
          }
        }
      }
    }
  }

  // The nested command is still running when the outer work settles.
  const results = [];
  for (const kind of ["refusal", "plug"] as const) {
    const log: string[] = [];
    const controller = new AbortController();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const items = writer(
      model<State>()({ invariants: (value) => (value.name ? success() : failure(new Error("invalid"))) }),
    );
    const database = unitOfWork();
    const nested = command({
      unitOfWork: database,
      requirements: { items },
      run: async (_, ctx) => {
        try {
          await ctx.items.upsert(state);
        } catch {
          await gate;
        }
        return success();
      },
    });
    const outer = command({
      unitOfWork: database,
      requirements: { nested },
      run: async (_, ctx) => {
        void ctx.nested(undefined, { signal: controller.signal });
        return success();
      },
    });
    const source = {
      upsert: async (value: State) => {
        if (kind === "plug") {
          throw new Error("plug");
        }
        return upserted(value);
      },
      upsertAll: async (values: readonly State[]) => values.map(upserted),
      delete: async (value: State) => deleted(value),
      deleteAll: async (values: readonly State[]) => values.map(deleted),
    };
    const app = await runApplication(
      defineApplication({
        modules: [
          composeModule({
            providers: [
              nested,
              outer,
              plug({ port: database, bind: () => recording(log) }),
              plug({ port: items, bind: () => source }),
              decorate(items, {
                requirements: {},
                wrap: (inner) => ({
                  ...inner,
                  upsert: async (value) => {
                    controller.abort(InputCancelledError(new Error("cancelled")));
                    return inner.upsert(kind === "refusal" ? { ...value, name: "" } : value);
                  },
                }),
              }),
            ].map((source) => ({ source })),
          }),
        ],
      }),
      { stopOn: [] },
    );
    try {
      const result = await app.withScope((scope) => scope.resolve(outer)());
      results.push({ type: result.isError ? result.error.type : "success", log });
    } finally {
      release();
      await app.stop();
    }
  }
  assert.deepEqual(results, [
    { type: "InternalFlowError", log: ["rollback"] },
    { type: "InternalFlowError", log: ["rollback"] },
  ]);
});

test("the first write failure determines the work failure", async () => {
  for (const first of ["refusal", "plug"] as const) {
    const refused = new Error("refused"),
      failed = new Error("plug");
    const items = writer(model<State>()({ invariants: (value) => (value.name ? success() : failure(refused)) }));
    const audit = writer<Save>();
    const database = unitOfWork();
    const log: string[] = [];
    const change = command({
      unitOfWork: database,
      requirements: { items, audit },
      run: async (_, ctx) => {
        const calls = { refusal: () => ctx.items.upsert(state), plug: () => ctx.audit(state) };
        for (const name of [first, first === "refusal" ? "plug" : "refusal"] as const) {
          try {
            await calls[name]();
          } catch {}
        }
        return success();
      },
    });
    const source = {
      upsert: async (value: State) => upserted(value),
      upsertAll: async (values: readonly State[]) => values.map(upserted),
      delete: async (value: State) => deleted(value),
      deleteAll: async (values: readonly State[]) => values.map(deleted),
    };
    const app = await runApplication(
      defineApplication({
        modules: [
          composeModule({
            providers: [
              change,
              plug({ port: database, bind: () => recording(log) }),
              plug({ port: items, bind: () => source }),
              plug({
                port: audit,
                bind: () => async () => {
                  throw failed;
                },
              }),
              decorate(items, {
                requirements: {},
                wrap: (inner) => ({ ...inner, upsert: (value) => inner.upsert({ ...value, name: "" }) }),
              }),
            ].map((source) => ({ source })),
          }),
        ],
      }),
      { stopOn: [] },
    );
    try {
      const result = await app.withScope((scope) => scope.resolve(change)());
      assert.ok(result.isError);
      assert.equal(result.error.type, "InternalFlowError");
      assert.ok(refusedWith(result.error, first === "refusal" ? refused : failed));
      assert.deepEqual(log, ["rollback"]);
    } finally {
      await app.stop();
    }
  }
});

test("an unawaited write that outlives its nested execution fails its work like a plug failure", async () => {
  const results = [];
  for (const kind of ["refusal", "plug"] as const) {
    const log: string[] = [];
    const controller = new AbortController();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const items = writer(
      model<State>()({ invariants: (value) => (value.name ? success() : failure(new Error("invalid"))) }),
    );
    const database = unitOfWork();
    const nested = command({
      unitOfWork: database,
      requirements: { items },
      run: async (_, ctx) => {
        void ctx.items.upsert(state).catch(() => undefined);
        return success();
      },
    });
    const outer = command({
      unitOfWork: database,
      requirements: { nested },
      run: async (_, ctx) => {
        await ctx.nested(undefined, { signal: controller.signal });
        controller.abort(new Error("cancelled"));
        release();
        return success();
      },
    });
    const source = {
      upsert: async (value: State) => {
        if (kind === "plug") {
          throw new Error("plug");
        }
        return upserted(value);
      },
      upsertAll: async (values: readonly State[]) => values.map(upserted),
      delete: async (value: State) => deleted(value),
      deleteAll: async (values: readonly State[]) => values.map(deleted),
    };
    const app = await runApplication(
      defineApplication({
        modules: [
          composeModule({
            providers: [
              nested,
              outer,
              plug({ port: database, bind: () => recording(log) }),
              plug({ port: items, bind: () => source }),
              decorate(items, {
                requirements: {},
                wrap: (inner) => ({
                  ...inner,
                  upsert: async (value) => {
                    await gate;
                    return inner.upsert(kind === "refusal" ? { ...value, name: "" } : value);
                  },
                }),
              }),
            ].map((source) => ({ source })),
          }),
        ],
      }),
      { stopOn: [] },
    );
    try {
      const result = await app.withScope((scope) => scope.resolve(outer)());
      results.push({ type: result.isError ? result.error.type : "success", log });
    } finally {
      await app.stop();
    }
  }
  assert.deepEqual(results, [
    { type: "InternalFlowError", log: ["rollback"] },
    { type: "InternalFlowError", log: ["rollback"] },
  ]);
});

/** What the call of every plug of the test below resolves to. */
interface ResolvedPorts {
  readonly find: () => Promise<void>;
  readonly events: { publish(message: string): Promise<void>; publishNow(message: string): Promise<void> };
  readonly generic: () => Promise<void>;
  readonly updates: { publish(key: string, message: string, options: { signal: AbortSignal }): Promise<void> };
  readonly notices: { publish(message: string, options: { signal: AbortSignal }): Promise<void> };
}

test("a refusal through a reader or publisher plug remains an invariant defect", async () => {
  for (const via of ["reader", "publisher", "transactional", "writer", "topic", "broadcast"] as const) {
    for (const kind of kinds) {
      for (const inside of [false, true]) {
        const { invariants, fault } = invalidWith(kind);
        const items = writer(model<State>()({ invariants }));
        const find = reader<() => Promise<void>>();
        const events = publisher<string>();
        const generic = writer<() => Promise<void>>();
        const updates = topic<string, string>()({});
        const notices = broadcast<string>()({});
        const database = unitOfWork();
        const log: string[] = [];
        const reports: boolean[] = [];
        const requirements = { find, events, generic, updates, notices };
        const call = async (ctx: ResolvedPorts) => {
          if (via === "reader") {
            await ctx.find();
          } else if (via === "publisher") {
            await ctx.events.publishNow("message");
          } else if (via === "transactional") {
            await ctx.events.publish("message");
          } else if (via === "writer") {
            await ctx.generic();
          } else if (via === "topic") {
            await ctx.updates.publish("key", "message", { signal: new AbortController().signal });
          } else {
            await ctx.notices.publish("message", { signal: new AbortController().signal });
          }
          return success();
        };
        const change = command({
          ...(inside ? { unitOfWork: database } : {}),
          requirements,
          run: (_, ctx) => call(ctx),
        });
        const outside = expose({ requirements, run: (_, ctx) => call(ctx) });
        const endpoint = inside ? expose({ handler: change }) : outside;
        const source = {
          upsert: async (value: State) => (log.push("stored"), upserted(value)),
          upsertAll: async (values: readonly State[]) => values.map(upserted),
          delete: async (value: State) => deleted(value),
          deleteAll: async (values: readonly State[]) => values.map(deleted),
        };
        const send = (dependency: ModelWriterMethods<typeof items.model>) => async () => {
          await dependency.upsert({ ...state, name: "" });
        };
        const definitions: (Definition | Decoration)[] = [
          change,
          unit({ provides: errorReporter, factory: () => (report) => reports.push(report.expected) }),
          plug({ port: database, bind: () => recording(log) }),
          plug({ port: items, bind: () => source }),
          plug({ port: find, requirements: { items }, bind: ({ items }) => send(items) }),
          plug({
            port: events,
            requirements: { items },
            bind: ({ items }) => (via === "transactional" ? transactional(send(items)) : send(items)),
          }),
          plug({ port: generic, requirements: { items }, bind: ({ items }) => send(items) }),
          plug({
            port: updates,
            requirements: { items },
            bind: ({ items }) => ({ publish: send(items), subscribe: async () => (async function* () {})() }),
          }),
          plug({
            port: notices,
            requirements: { items },
            bind: ({ items }) => ({ publish: send(items), subscribe: async () => (async function* () {})() }),
          }),
        ];
        const app = await runApplication(
          defineApplication({
            modules: [
              composeModule({ providers: definitions.map((source) => ({ source })) }),
              provideFlow([endpoint as never]),
            ],
          }),
          { stopOn: [] },
        );
        try {
          let caught: Error | undefined;
          try {
            await app.resolve(endpoint)({ input: undefined });
          } catch (error) {
            caught = error as Error;
          }
          const staged = inside && (via === "topic" || via === "broadcast");
          assert.ok(caught);
          assert.equal(
            (caught as Error & { type: string }).type,
            staged ? "PostCommitError" : "InternalFlowError",
            `${via} ${kind} ${inside}`,
          );
          assertInvalidWith(kind, staged ? caught.cause : caught, fault, `${via} ${kind} ${inside}`);
          assert.equal(isDefect(caught, undefined), true);
          assert.deepEqual(reports, [false]);
          assert.deepEqual(log, inside ? [staged ? "commit" : "rollback"] : []);
        } finally {
          await app.stop();
        }
      }
    }
  }
});

test("cancellation during write settlement wins over an invariant refusal", async () => {
  for (const kind of ["refusal", "plug"] as const) {
    const fault = new Error("invalid");
    const items = writer(model<State>()({ invariants: (value) => (value.name ? success() : failure(fault)) }));
    const database = unitOfWork();
    const controller = new AbortController();
    const log: string[] = [];
    const change = command({
      unitOfWork: database,
      requirements: { items },
      run: async (_, ctx) => {
        void ctx.items.upsert(state).catch(() => undefined);
        return success();
      },
    });
    const source = {
      upsert: async (value: State) => {
        if (kind === "plug") {
          throw fault;
        }
        return upserted(value);
      },
      upsertAll: async (values: readonly State[]) => values.map(upserted),
      delete: async (value: State) => deleted(value),
      deleteAll: async (values: readonly State[]) => values.map(deleted),
    };
    const app = await runApplication(
      defineApplication({
        modules: [
          composeModule({
            providers: [
              change,
              plug({ port: database, bind: () => recording(log) }),
              plug({ port: items, bind: () => source }),
              decorate(items, {
                requirements: {},
                wrap: (inner) => ({
                  ...inner,
                  upsert: async (value) => {
                    await new Promise<void>((resolve) => setImmediate(resolve));
                    try {
                      return await inner.upsert(kind === "refusal" ? { ...value, name: "" } : value);
                    } catch (error) {
                      controller.abort(new Error("cancelled"));
                      throw error;
                    }
                  },
                }),
              }),
            ].map((source) => ({ source })),
          }),
        ],
      }),
      { stopOn: [] },
    );
    try {
      const result = await app.withScope((scope) => scope.resolve(change)(undefined, { signal: controller.signal }));
      assert.ok(result.isError, kind);
      assert.equal(result.error.type, "InputCancelledError", kind);
      assert.deepEqual(log, ["rollback"], kind);
    } finally {
      await app.stop();
    }
  }
});

test("cancellation in beforeCommit and transactional sends wins over refused writes", async () => {
  for (const phase of ["hook", "transactional"] as const) {
    for (const kind of ["refusal", "plug"] as const) {
      const controller = new AbortController();
      const log: string[] = [];
      const items = writer(
        model<State>()({ invariants: (value) => (value.name ? success() : failure(new Error("invalid"))) }),
      );
      const events = publisher<string>();
      const before = hook<UowActive>()({
        requirements: { items },
        run: async (_, ctx) => {
          try {
            await ctx.items.upsert(state);
          } catch {}
          if (phase === "hook") {
            controller.abort(new Error("cancelled"));
          }
          return success();
        },
      });
      const database = unitOfWork({ hooks: { beforeCommit: [before] } });
      const change = command({
        unitOfWork: database,
        requirements: { events },
        run: async (_, ctx) => {
          if (phase === "transactional") {
            await ctx.events.publish("message");
          }
          return success();
        },
      });
      const source = {
        upsert: async (value: State) => {
          if (kind === "plug") {
            throw new Error("plug");
          }
          return upserted(value);
        },
        upsertAll: async (values: readonly State[]) => values.map(upserted),
        delete: async (value: State) => deleted(value),
        deleteAll: async (values: readonly State[]) => values.map(deleted),
      };
      const app = await runApplication(
        defineApplication({
          modules: [
            composeModule({
              providers: [
                change,
                plug({ port: database, bind: () => recording(log) }),
                plug({ port: items, bind: () => source }),
                plug({
                  port: events,
                  bind: () =>
                    transactional(async () => {
                      controller.abort(new Error("cancelled"));
                    }),
                }),
                decorate(items, {
                  requirements: {},
                  wrap: (inner) => ({
                    ...inner,
                    upsert: (value) => inner.upsert(kind === "refusal" ? { ...value, name: "" } : value),
                  }),
                }),
              ].map((source) => ({ source })),
            }),
          ],
        }),
        { stopOn: [] },
      );
      try {
        const result = await app.withScope((scope) => scope.resolve(change)(undefined, { signal: controller.signal }));
        assert.ok(result.isError, `${phase} ${kind}`);
        assert.equal(result.error.type, "InputCancelledError", `${phase} ${kind}`);
        assert.deepEqual(log, ["rollback"], `${phase} ${kind}`);
      } finally {
        await app.stop();
      }
    }
  }
});

test("a nested execution's unawaited invalid state still fails the work as invalid state when the work settles", async () => {
  for (const fault of [ExpectedBadState(), InputCancelledError(new Error("authored"))]) {
    const log: string[] = [];
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const items = writer(model<State>()({ invariants: (value) => (value.name ? success() : failure(fault)) }));
    const database = unitOfWork();
    const nested = command({
      unitOfWork: database,
      requirements: { items },
      run: async (_, ctx) => {
        try {
          await ctx.items.upsert(state);
        } catch {
          await gate;
        }
        return success();
      },
    });
    const outer = command({
      unitOfWork: database,
      requirements: { nested },
      run: async (_, ctx) => {
        void ctx.nested(undefined, { signal: new AbortController().signal });
        return success();
      },
    });
    const source = {
      upsert: async (value: State) => upserted(value),
      upsertAll: async (values: readonly State[]) => values.map(upserted),
      delete: async (value: State) => deleted(value),
      deleteAll: async (values: readonly State[]) => values.map(deleted),
    };
    const app = await runApplication(
      defineApplication({
        modules: [
          composeModule({
            providers: [
              nested,
              outer,
              plug({ port: database, bind: () => recording(log) }),
              plug({ port: items, bind: () => source }),
              decorate(items, {
                requirements: {},
                wrap: (inner) => ({ ...inner, upsert: async (value) => inner.upsert({ ...value, name: "" }) }),
              }),
            ].map((source) => ({ source })),
          }),
        ],
      }),
      { stopOn: [] },
    );
    try {
      const result = await app.withScope((scope) => scope.resolve(outer)());
      assert.ok(result.isError);
      assert.equal(result.error.type, "InternalFlowError");
      assert.ok(refusedWith(result.error, fault));
      assert.deepEqual(log, ["rollback"]);
    } finally {
      release();
      await app.stop();
    }
  }
});

test("a refusal a plug rethrows after its caller was cancelled is the cancellation", async () => {
  const controller = new AbortController();
  const fault = ExpectedBadState();
  const reports: unknown[] = [];
  const items = writer(model<State>()({ invariants: () => failure(fault) }));
  const events = publisher<string>();
  const entry = expose({
    requirements: { events },
    run: async (_, ctx) => {
      await ctx.events.publishNow("message");
      return success();
    },
  });
  const source = {
    upsert: async (value: State) => upserted(value),
    upsertAll: async (values: readonly State[]) => values.map(upserted),
    delete: async (value: State) => deleted(value),
    deleteAll: async (values: readonly State[]) => values.map(deleted),
  };
  const app = await runApplication(
    defineApplication({
      modules: [
        composeModule({
          providers: [
            unit({ provides: errorReporter, factory: () => (report) => reports.push(report) }),
            plug({ port: items, bind: () => source }),
            plug({
              port: events,
              requirements: { items },
              bind:
                ({ items }) =>
                async () => {
                  try {
                    await items.upsert(state);
                  } catch (error) {
                    controller.abort(new Error("cancelled"));
                    throw error;
                  }
                },
            }),
          ].map((source) => ({ source })),
        }),
        provideFlow([entry as never]),
      ],
    }),
    { stopOn: [] },
  );
  try {
    await assert.rejects(
      app.resolve(entry)({ input: undefined, signal: controller.signal }),
      (error) => (error as { type?: string }).type === "InputCancelledError",
    );
    assert.deepEqual(reports, []);
  } finally {
    await app.stop();
  }
});

test("a write refused after its caller was cancelled throws the cancellation to the decorator that made it", async () => {
  const controller = new AbortController();
  const reason = new Error("cancelled");
  const items = writer(
    model<State>()({ invariants: (value) => (value.name ? success() : failure(new Error("invalid"))) }),
  );
  const entry = expose({
    requirements: { items },
    run: async (_, ctx) => {
      await ctx.items.upsert(state);
      return success();
    },
  });
  let seen: unknown;
  const source = {
    upsert: async (value: State) => upserted(value),
    upsertAll: async (values: readonly State[]) => values.map(upserted),
    delete: async (value: State) => deleted(value),
    deleteAll: async (values: readonly State[]) => values.map(deleted),
  };
  const app = await runApplication(
    defineApplication({
      modules: [
        composeModule({
          providers: [
            plug({ port: items, bind: () => source }),
            decorate(items, {
              requirements: {},
              wrap: (inner) => ({
                ...inner,
                upsert: async (value) => {
                  controller.abort(reason);
                  try {
                    return await inner.upsert({ ...value, name: "" });
                  } catch (error) {
                    seen = error;
                    throw error;
                  }
                },
              }),
            }),
          ].map((source) => ({ source })),
        }),
        provideFlow([entry as never]),
      ],
    }),
    { stopOn: [] },
  );
  try {
    await assert.rejects(app.resolve(entry)({ input: undefined, signal: controller.signal }));
    assert.equal(seen, reason);
  } finally {
    await app.stop();
  }
});

test("a subscription plug catches its writer's original failure after caller cancellation", async () => {
  const controller = new AbortController();
  const fault = new Error("writer failed");
  const generic = writer<() => Promise<void>>();
  const updates = topic<string, string>()({});
  let caught: unknown;
  const entry = expose({
    requirements: { updates },
    run: async (_, ctx) => {
      await ctx.updates.publish("key", "message");
      return success();
    },
  });
  const app = await runApplication(
    defineApplication({
      modules: [
        composeModule({
          providers: [
            plug({
              port: generic,
              bind: () => async () => {
                throw fault;
              },
            }),
            plug({
              port: updates,
              requirements: { generic },
              bind: ({ generic }) => ({
                subscribe: async () => (async function* () {})(),
                publish: async () => {
                  controller.abort(new Error("cancelled"));
                  try {
                    await generic();
                  } catch (error) {
                    caught = error;
                  }
                },
              }),
            }),
          ].map((source) => ({ source })),
        }),
        provideFlow([entry as never]),
      ],
    }),
    { stopOn: [] },
  );
  try {
    await app.resolve(entry)({ input: undefined, signal: controller.signal });
    assert.equal(caught, fault);
  } finally {
    await app.stop();
  }
});

test("a completed execution retains no invariant refusal", async () => {
  const kept: WeakRef<object>[] = [];
  let timer: NodeJS.Timeout | undefined;
  const items = writer(
    model<State>()({
      invariants: () => {
        const fault = new Error("invalid");
        kept.push(new WeakRef(fault));
        return failure(fault);
      },
    }),
  );
  const change = command({
    requirements: { items },
    run: async (_, ctx) => {
      timer = setTimeout(() => undefined, 60_000).unref();
      try {
        await ctx.items.upsert(state);
      } catch {}
      return success();
    },
  });
  const source = {
    upsert: async (value: State) => upserted(value),
    upsertAll: async (values: readonly State[]) => values.map(upserted),
    delete: async (value: State) => deleted(value),
    deleteAll: async (values: readonly State[]) => values.map(deleted),
  };
  const app = await runApplication(
    defineApplication({
      modules: [composeModule({ providers: { change, native: plug({ port: items, bind: () => source }) } })],
    }),
    { stopOn: [] },
  );
  try {
    const result = await app.withScope((scope) => scope.resolve(change)());
    assert.equal(result.isError, false);
    await collect();
    assert.equal(kept[0]?.deref(), undefined);
  } finally {
    clearTimeout(timer);
    await app.stop();
  }
});

test("a publication outside an execution fails with the invalid state and reports nothing", async () => {
  const fault = ExpectedBadState();
  const reports: unknown[] = [];
  const items = writer(model<State>()({ invariants: () => failure(fault) }));
  const events = broadcast<string>()({});
  const source = {
    upsert: async (value: State) => upserted(value),
    upsertAll: async (values: readonly State[]) => values.map(upserted),
    delete: async (value: State) => deleted(value),
    deleteAll: async (values: readonly State[]) => values.map(deleted),
  };
  const app = await runApplication(
    defineApplication({
      modules: [
        composeModule({
          providers: {
            reporter: unit({ provides: errorReporter, factory: () => (report) => reports.push(report) }),
            native: plug({ port: items, bind: () => source }),
            output: plug({
              port: events,
              requirements: { items },
              bind: ({ items }) => ({
                subscribe: async () => (async function* () {})(),
                publish: async () => {
                  await items.upsert(state);
                },
              }),
            }),
          },
        }),
      ],
    }),
    { stopOn: [] },
  );
  try {
    await app.withScope((scope) =>
      assert.rejects(scope.resolve(events).publishNow("message"), (error) => refusedWith(error, fault)),
    );
    assert.deepEqual(reports, []);
  } finally {
    await app.stop();
  }
});
