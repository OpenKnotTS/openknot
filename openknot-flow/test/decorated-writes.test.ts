import type { CommitContext, Upserted } from "../src/index.ts";
import {
  command,
  hook,
  InternalFlowError,
  InputCancelledError,
  PostCommitError,
  query,
  unitOfWork,
  UnitOfWorkError,
  upserted,
  writer,
} from "../src/index.ts";
import type { Work } from "../src/internal/uow-runtime.ts";
import type { Write } from "../src/internal/write-runtime.ts";
import { unitOfWorkChanges } from "../src/wire.ts";
import { recording } from "./fixtures/unit-of-work.ts";
import { deleted, model, success } from "@openknot-ts/behavior";
import type { Definition } from "@openknot-ts/wire";
import { composeModule, decorate, defineApplication, override, plug, runApplication, unit } from "@openknot-ts/wire";
import assert from "node:assert/strict";
import { test } from "node:test";

/**
 * A write that passes through a decorated writer is one logical write: the decorator's call and the plug's call it
 * makes are joined, so receipts, deliveries, failures and conflicts are those of a write that was never decorated.
 */

interface Role {
  readonly entity: "role";
  readonly id: string;
  readonly name: string;
  readonly version?: number;
}
type Save = (role: Role) => Promise<Upserted<Role>>;
type Where = "command" | "query" | "hook";
const role = (id: string, name: string, version?: number): Role => ({
  entity: "role",
  id,
  name,
  ...(version === undefined ? {} : { version }),
});

/** What a read layer asks of a Unit of Work while it runs. */
interface Changes {
  touched(result: unknown): boolean;
  wrote(entity: string): boolean;
}

interface Run {
  readonly signal?: AbortSignal;
  readonly binding?: "plug" | "provided" | "override";
  readonly where?: Where;
  readonly implementation?: Save;
  readonly decorator?: ((inner: Save, events: string[], changes: Changes) => Save) | undefined;
  /** A listener that fails when it is told about this entity. */
  readonly failing?: { readonly id: string; readonly error: Error } | undefined;
  /** What the handler does with the writer. */
  readonly body: (
    save: Save,
    events: string[],
    uow?: { afterCommit(effect: (committed: CommitContext) => void): void },
  ) => Promise<void>;
  readonly subscribe?: boolean;
}

/** One handler, a writer a plug binds (decorated or not), and every delivery its listeners receive. */
async function execute(options: Run) {
  const { where = "command", subscribe = true } = options;
  const events: string[] = [];
  const save = writer<Save>();
  const database = unitOfWork();
  const body = async (ctx: { readonly save: Save; readonly uow?: unknown }) => {
    await options.body(ctx.save, events, ctx.uow as Parameters<Run["body"]>[2]);
    return success();
  };
  const handler =
    where === "command"
      ? command({ unitOfWork: database, requirements: { save }, run: (_, ctx) => body(ctx) })
      : where === "query"
        ? query({ unitOfWork: database, requirements: { save }, run: (_, ctx) => body(ctx) })
        : hook()({ requirements: { save }, run: (_, ctx) => body(ctx) });
  const implementation: Save = options.implementation ?? (async (value) => upserted(value));
  const definitions: Definition[] = [
    handler,
    plug({ port: database, bind: () => recording(events) }),
    ...(options.binding === "provided"
      ? [unit({ provides: save, lifetime: "scoped", factory: () => implementation })]
      : [plug({ port: save, bind: () => implementation })]),
  ];
  const decorations =
    options.decorator === undefined
      ? []
      : [
          decorate(save, {
            requirements: { changes: unitOfWorkChanges },
            wrap: (inner, { changes }) => options.decorator!(inner, events, changes),
          }),
        ];
  const app = await runApplication(
    defineApplication({
      modules: [composeModule({ providers: [...definitions, ...decorations].map((source) => ({ source })) as never })],
    }),
    { stopOn: [], ...(options.binding === "override" ? { overrides: [override(save, implementation)] } : {}) },
  );
  try {
    return await app.withScope(async (scope) => {
      if (subscribe) {
        scope.resolve(unitOfWorkChanges).subscribe({
          recorded: (id) => void events.push(`recorded:${id.id}`),
          committed: (changes) => {
            events.push(
              `committed:${changes.map((change) => `${change.type}:${change.id}:${Reflect.get(change.state as object, "name")}`).join(",")}`,
            );
            if (options.failing !== undefined && changes.some((change) => change.id === options.failing!.id)) {
              throw options.failing.error;
            }
          },
          settled: (ids) => void events.push(`settled:${ids.map((id) => id.id).join(",")}`),
        });
      }
      const invoke = scope.resolve(handler as never) as (input?: unknown, options?: object) => Promise<unknown>;
      const result = await invoke(undefined, {
        signal: options.signal ?? new AbortController().signal,
        actor: undefined,
      });
      return { events, result: result as { readonly isError: boolean; readonly error?: Error } };
    });
  } finally {
    await app.stop();
  }
}

const decorated =
  (change: (receipt: Upserted<Role>) => Upserted<Role>): Run["decorator"] =>
  (inner) =>
  async (value) =>
    change(await inner(value));

for (const where of ["command", "hook"] as const) {
  test(`cancellation wins in ${where} when a decorator rethrows a plug failure`, async () => {
    const controller = new AbortController();
    const fault = new Error("storage down");
    const { result } = await execute({
      where,
      signal: controller.signal,
      implementation: async () => {
        throw fault;
      },
      decorator: (inner) => async (value) => {
        try {
          return await inner(value);
        } catch (error) {
          controller.abort();
          throw error;
        }
      },
      body: async (save) => {
        await save(role("a", "new"));
      },
    });
    assert.ok(result.isError && InputCancelledError.is(result.error), where);
  });
}

test("an inner standalone write delivers before its decorator resumes", async () => {
  const { events } = await execute({
    where: "hook",
    decorator: (inner, events) => async (value) => {
      const receipt = await inner(value);
      events.push("decorator resumed");
      return receipt;
    },
    body: async (save) => {
      await save(role("a", "new"));
    },
  });
  assert.deepEqual(events, ["recorded:a", "committed:set:a:new", "settled:a", "decorator resumed"]);
});

test("outside a unit of work a changed state is delivered after the inner state", async () => {
  const { events } = await execute({
    where: "hook",
    decorator: decorated((receipt) => upserted({ ...receipt.next, name: "decorated" })),
    body: async (save) => void (await save(role("a", "plug"))),
  });
  assert.deepEqual(events, [
    "recorded:a",
    "committed:set:a:plug",
    "settled:a",
    "recorded:a",
    "committed:set:a:decorated",
    "settled:a",
  ]);
});

test("outside a unit of work an inner write that persisted is delivered although its decorator fails or returns no receipt", async () => {
  const fault = new Error("decorator failed");
  const failing = await execute({
    where: "hook",
    decorator: (inner) => async (value) => {
      await inner(value);
      throw fault;
    },
    body: async (save, events) => {
      await save(role("a", "plug")).catch((error: unknown) => void events.push(`caught:${error === fault}`));
    },
  });
  assert.deepEqual(failing.events, ["recorded:a", "committed:set:a:plug", "settled:a", "caught:true"]);
  const silent = await execute({
    where: "hook",
    decorator: (inner) => (async (value: Role) => void (await inner(value))) as unknown as Save,
    body: async (save) => void (await save(role("a", "plug"))),
  });
  assert.deepEqual(silent.events, ["recorded:a", "committed:set:a:plug", "settled:a"]);
});

test("outside a unit of work each inner write delivers independently", async () => {
  const pairs: readonly (readonly [Role, Role])[] = [
    [role("a", "one"), role("a", "two")],
    [role("a", "one"), role("b", "two")],
  ];
  for (const [first, second] of pairs) {
    for (const concurrent of [false, true]) {
      const { events } = await execute({
        where: "hook",
        decorator: (inner) => async () => {
          const calls = concurrent
            ? await Promise.all([inner(first), inner(second)])
            : [await inner(first), await inner(second)];
          return calls[1]!;
        },
        body: async (save) => void (await save(role("z", "ignored"))),
      });
      const delivered = events.filter((event) => event.startsWith("committed:"));
      assert.deepEqual(delivered, [`committed:set:${first.id}:one`, `committed:set:${second.id}:two`]);
      assert.equal(events.filter((event) => event.startsWith("recorded:")).length, 2);
    }
  }
});

test("outside a unit of work concurrent inner writes deliver in settlement order", async () => {
  const later = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
  const run = async (versions: readonly [number | undefined, number | undefined]) => {
    const { events } = await execute({
      where: "hook",
      implementation: async (value) => {
        // The first call settles after the second one.
        await later(value.name === "first" ? 10 : 0);
        return upserted(value.version === undefined ? value : { ...value, version: value.version + 1 });
      },
      decorator: (inner) => async () => {
        const [made] = await Promise.all([
          inner(role("a", "first", versions[0])),
          inner(role("a", "second", versions[1])),
        ]);
        return made;
      },
      body: async (save) => void (await save(role("z", "ignored"))),
    });
    return events.filter((event) => event.startsWith("committed:"));
  };
  assert.deepEqual(await run([undefined, undefined]), ["committed:set:a:second", "committed:set:a:first"]);
  // Each independent journal delivers when its own write settles.
  assert.deepEqual(await run([1, 2]), ["committed:set:a:second", "committed:set:a:first"]);
  assert.deepEqual(await run([2, 1]), ["committed:set:a:second", "committed:set:a:first"]);
});

test("outside a unit of work an inner write that failed is not one that ends or settles the write it is joined to", async () => {
  const fault = new Error("plug failed");
  const swallowed = await execute({
    where: "hook",
    implementation: async (value) => {
      if (value.name === "bad") {
        throw fault;
      }
      return upserted(value);
    },
    decorator: (inner) => async (value) => {
      await inner(role("a", "bad")).catch(() => undefined);
      await inner(role("a", "good"));
      return inner(value);
    },
    body: async (save) => void (await save(role("a", "last"))),
  });
  assert.deepEqual(swallowed.events, [
    "recorded:a",
    "committed:set:a:good",
    "settled:a",
    "recorded:a",
    "committed:set:a:last",
    "settled:a",
  ]);
  // Each completed write is delivered before the decorator fails.
  const failing = await execute({
    where: "hook",
    decorator: (inner) => async () => {
      await inner(role("a", "one"));
      await inner(role("a", "two"));
      throw fault;
    },
    body: async (save, events) => {
      await save(role("a", "ignored")).catch((error: unknown) => void events.push(`caught:${error === fault}`));
    },
  });
  assert.deepEqual(failing.events, [
    "recorded:a",
    "committed:set:a:one",
    "settled:a",
    "recorded:a",
    "committed:set:a:two",
    "settled:a",
    "caught:true",
  ]);
});

test("inside a unit of work a write that outlives the write it is joined to never conflicts with its receipts", async () => {
  const release = Promise.withResolvers<void>();
  const { events, result } = await execute({
    implementation: async (value) => {
      if (value.name === "late") {
        await release.promise;
      }
      return upserted(value);
    },
    decorator: (inner) => async () => {
      void inner(role("a", "late")).catch(() => undefined);
      return upserted(role("a", "decorated"));
    },
    body: async (save, events) => {
      await save(role("a", "plug"));
      events.push("returned");
      release.resolve();
    },
  });
  assert.equal(result.isError, false, events.join());
  assert.ok(events.includes("committed:set:a:late"), events.join());
});

test("a write that has nothing to deliver answers synchronously, joined or not, with or without a unit of work", async () => {
  const { createUnitOfWorkExecutor } = await import("../src/internal/uow-runtime.ts");
  const { start } = await import("./fixtures/uow-executor.ts");
  const uow = createUnitOfWorkExecutor();
  const receipt = upserted(role("a", "one"));
  const owner = {};
  const joined = () => uow.write(() => uow.write(() => receipt, [], owner), [], owner);
  assert.equal(joined(), receipt);
  let inside: unknown;
  await start(uow, async () => {
    inside = joined();
    return success();
  });
  assert.equal(inside, receipt);
  // Told of a managed receipt, it answers when the listeners were told.
  uow.subscribe({ recorded() {}, committed() {}, settled() {} });
  const told = joined();
  assert.ok(told instanceof Promise);
  assert.equal(await told, receipt);
  // An unmanaged result has nothing to tell.
  const plain = { value: 1 };
  assert.equal(
    uow.write(() => uow.write(() => plain, [], owner), [], owner),
    plain,
  );
});

test("outside a unit of work a decorator that never calls its writer delivers what it returns, and another writer keeps its own delivery", async () => {
  const solo = await execute({
    where: "hook",
    decorator: () => async (value) => upserted({ ...value, name: "made up" }),
    body: async (save) => void (await save(role("a", "plug"))),
  });
  assert.deepEqual(solo.events, ["recorded:a", "committed:set:a:made up", "settled:a"]);

  const other = writer<Save>();
  const seen: string[] = [];
  const save = writer<Save>();
  const task = hook()({
    requirements: { save },
    run: async (_, ctx) => {
      await ctx.save(role("a", "plug"));
      return success();
    },
  });
  const app = await runApplication(
    defineApplication({
      modules: [
        composeModule({
          providers: [
            task,
            plug({ port: save, bind: () => async (value) => upserted(value) }),
            plug({ port: other, bind: () => async (value) => upserted(value) }),
            decorate(save, {
              requirements: { other },
              wrap:
                (inner, { other }) =>
                async (value) => {
                  await other(role("b", "other"));
                  return inner(value);
                },
            }),
          ].map((source) => ({ source })) as never,
        }),
      ],
    }),
    { stopOn: [] },
  );
  try {
    await app.withScope(async (scope) => {
      scope.resolve(unitOfWorkChanges).subscribe({
        recorded() {},
        settled() {},
        committed: (changes) => void seen.push(changes.map((change) => `${change.id}`).join(",")),
      });
      await (scope.resolve(task) as (input: unknown, options: object) => Promise<unknown>)(undefined, {
        signal: new AbortController().signal,
        actor: undefined,
      });
    });
  } finally {
    await app.stop();
  }
  assert.deepEqual(seen, ["b", "a"]);
});

test("outside a unit of work an inner write the decorator did not await delivers itself once it settles", async () => {
  const release = Promise.withResolvers<void>();
  const late = Promise.withResolvers<void>();
  const { events } = await execute({
    where: "hook",
    implementation: async (value) => {
      if (value.id === "late") {
        await release.promise;
      }
      return upserted(value);
    },
    decorator: (inner) => async (value) => {
      void inner(role("late", "unawaited")).then(() => late.resolve());
      return inner(value);
    },
    body: async (save, events) => {
      await save(role("a", "plug"));
      events.push("returned");
      release.resolve();
      await late.promise;
      await new Promise((resolve) => setImmediate(resolve));
    },
  });
  assert.deepEqual(events, [
    "recorded:a",
    "committed:set:a:plug",
    "settled:a",
    "returned",
    "recorded:late",
    "committed:set:late:unawaited",
    "settled:late",
  ]);
});

test("inside a unit of work a decorator's new receipt of an unversioned entity belongs to the write that made it", async () => {
  const { events, result } = await execute({
    decorator: decorated((receipt) => upserted({ ...receipt.next, name: "decorated" })),
    body: async (save, events) => {
      const returned = await save(role("a", "plug"));
      events.push(`returned:${returned.next.name}`);
    },
  });
  assert.equal(result.isError, false);
  assert.deepEqual(events, ["recorded:a", "returned:decorated", "commit", "committed:set:a:decorated", "settled:a"]);
});

test("inside a unit of work the later receipt of a write is its latest, the decorator's when it is as new", async () => {
  for (const [version, expected] of [
    [1, "decorator"],
    [5, "plug"],
  ] as const) {
    let plugged: Upserted<Role> | undefined;
    let returned: Upserted<Role> | undefined;
    const { events, result } = await execute({
      implementation: async (value) => (plugged = upserted({ ...value, version: (value.version ?? 0) + 1 })),
      decorator: (inner) => async (value) => {
        // The decorator may ask the plug for more than it was asked for, so its own receipt is older.
        const made = await inner({ ...value, version });
        return (returned = upserted({ ...made.next, version: value.version! + 1 }));
      },
      body: async (save, events, uow) => {
        const receipt = await save(role("a", "stored", 1));
        uow!.afterCommit((committed) => {
          const latest = [committed.latest(plugged!), committed.latest(receipt)];
          events.push(
            `latest:${latest.map((item) => (item === returned ? "decorator" : item === plugged ? "plug" : "other")).join(",")}`,
          );
        });
      },
    });
    assert.equal(result.isError, false, expected);
    assert.ok(events.includes(`latest:${expected},${expected}`), `${expected}: ${events.join()}`);
  }
});

test("inside a unit of work versions are checked on what the plug returned and what the decorator returns, against their own arguments", async () => {
  for (const faulty of ["plug", "decorator"] as const) {
    const { result } = await execute({
      implementation: async (value) =>
        upserted({ ...value, version: (value.version ?? 0) + (faulty === "plug" ? 5 : 1) }),
      decorator: (inner) => async (value) => {
        const made = await inner(value);
        return upserted({ ...made.next, version: (value.version ?? 0) + (faulty === "decorator" ? 7 : 1) });
      },
      body: async (save) => void (await save(role("a", "one", 1))),
    });
    assert.ok(result.isError, faulty);
  }
});

test("inside a unit of work a receipt the decorator returns as the inner write made it is not checked again against the decorator's own arguments", async () => {
  const { result } = await execute({
    implementation: async (value) => upserted({ ...value, version: (value.version ?? 0) + 1 }),
    decorator: (inner) => (value) => inner({ ...value, version: 5 }),
    body: async (save) => void (await save(role("a", "one", 1))),
  });
  assert.equal(result.isError, false);
});

test("inside a unit of work two concurrent calls of a decorated writer are two writes and conflict as undecorated ones do", async () => {
  for (const decorator of [undefined, (inner: Save) => inner]) {
    const gate = Promise.withResolvers<void>();
    let started = 0;
    const { result, events } = await execute({
      implementation: async (value) => {
        started++;
        if (started === 2) {
          gate.resolve();
        }
        await gate.promise;
        return upserted(value);
      },
      ...(decorator === undefined ? {} : { decorator }),
      body: async (save, events) => {
        const settled = await Promise.allSettled([save(role("a", "one")), save(role("a", "two"))]);
        events.push(
          ...settled.map((outcome) =>
            outcome.status === "rejected" && UnitOfWorkError.is(outcome.reason) ? "conflict" : outcome.status,
          ),
        );
      },
    });
    assert.ok(result.isError && UnitOfWorkError.is(result.error));
    assert.ok(events.includes("conflict"), `${decorator === undefined}: ${events.join()}`);
  }
});

test("a plug's failure is mapped once, under the calling execution, and is the instance the decorator, the handler and the caller see", async () => {
  const fault = PostCommitError("publications", new Error("foreign"));
  for (const decorator of [
    undefined,
    (inner: Save, events: string[]): Save =>
      async (value) => {
        try {
          return await inner(value);
        } catch (error) {
          events.push(`decorator:${InternalFlowError.is(error) && error.cause === fault}`);
          throw error;
        }
      },
  ]) {
    const seen: unknown[] = [];
    const { result, events } = await execute({
      implementation: () => Promise.reject(fault),
      ...(decorator === undefined ? {} : { decorator }),
      body: async (save, events) => {
        try {
          await save(role("a", "one"));
        } catch (error) {
          seen.push(error);
          events.push(`handler:${InternalFlowError.is(error) && error.cause === fault}`);
          throw error;
        }
      },
    });
    assert.ok(result.isError && InternalFlowError.is(result.error));
    assert.equal(result.error, seen[0], "the caller receives the instance the handler caught");
    assert.equal(result.error.cause, fault, "mapped once");
    assert.deepEqual(
      events.filter((event) => event.startsWith("decorator") || event.startsWith("handler")),
      decorator === undefined ? ["handler:true"] : ["decorator:true", "handler:true"],
    );
  }
});

test("a decorator's own error is mapped as it always was, and a swallowed plug failure still rolls back", async () => {
  const foreign = PostCommitError("publications", new Error("foreign"));
  const own = await execute({
    decorator: () => async () => Promise.reject(foreign),
    body: async (save) => void (await save(role("a", "one"))),
  });
  assert.ok(own.result.isError && InternalFlowError.is(own.result.error) && own.result.error.cause === foreign);
  const swallowed = await execute({
    implementation: () => Promise.reject(new Error("storage failed")),
    decorator: (inner) => async (value) => {
      try {
        return await inner(value);
      } catch {
        return upserted(value);
      }
    },
    body: async (save) => void (await save(role("a", "one"))),
  });
  assert.ok(swallowed.result.isError);
  assert.ok(swallowed.events.includes("rollback") && !swallowed.events.includes("commit"));
});

test("what the unit of work raises around a decorated write is its own, and listeners' failures reach the caller once, unmapped", async () => {
  const readOnly = await execute({
    where: "query",
    decorator: decorated((receipt) => upserted({ ...receipt.next })),
    body: async (save, events) => {
      try {
        await save(role("a", "one"));
      } catch (error) {
        events.push(`caught:${UnitOfWorkError.is(error)}`);
        throw error;
      }
    },
  });
  assert.ok(readOnly.events.includes("caught:true"));
  assert.ok(readOnly.result.isError && UnitOfWorkError.is(readOnly.result.error));

  const listenerFault = new Error("listener failed");
  const save = writer<Save>();
  const task = hook()({
    requirements: { save },
    run: async (_, ctx) => {
      try {
        await ctx.save(role("a", "one"));
      } catch (error) {
        seen.push(error);
      }
      return success();
    },
  });
  const seen: unknown[] = [];
  const app = await runApplication(
    defineApplication({
      modules: [
        composeModule({
          providers: [
            task,
            plug({ port: save, bind: () => async (value) => upserted(value) }),
            decorate(save, {
              requirements: {},
              wrap: (inner) => async (value) => upserted({ ...(await inner(value)).next }),
            }),
          ].map((source) => ({ source })) as never,
        }),
      ],
    }),
    { stopOn: [] },
  );
  try {
    await app.withScope(async (scope) => {
      scope.resolve(unitOfWorkChanges).subscribe({
        recorded() {},
        settled() {},
        committed() {
          throw listenerFault;
        },
      });
      await (scope.resolve(task) as (input: unknown, options: object) => Promise<unknown>)(undefined, {
        signal: new AbortController().signal,
        actor: undefined,
      });
    });
  } finally {
    await app.stop();
  }
  assert.equal(seen.length, 1);
  assert.ok(PostCommitError.is(seen[0]) && seen[0].cause === listenerFault);
});

test("only a write directly inside another of the same writer joins it", async () => {
  const { createUnitOfWorkExecutor } = await import("../src/internal/uow-runtime.ts");
  const uow = createUnitOfWorkExecutor();
  const first = {};
  const second = {};
  const log: string[] = [];
  uow.subscribe({
    recorded: (id) => void log.push(`recorded:${id.id}`),
    committed: (changes) =>
      void log.push(
        `committed:${changes.map((change) => `${change.id}:${Reflect.get(change.state as object, "name")}`).join(",")}`,
      ),
    settled: () => void log.push("settled"),
  });
  const write = (writerOf: object, value: Role, inside?: () => unknown) =>
    uow.write(async () => (await inside?.(), upserted(value)), [value], writerOf) as Promise<unknown>;
  // Different states from joined writes are each delivered.
  await write(first, role("a", "outer"), () => write(first, role("a", "inner")));
  assert.deepEqual(log.splice(0), [
    "recorded:a",
    "committed:a:inner",
    "settled",
    "recorded:a",
    "committed:a:outer",
    "settled",
  ]);
  // Through another writer it does not: A inside B inside A is its own write, with its own delivery.
  await write(first, role("a", "outer"), () =>
    write(second, role("b", "middle"), () => write(first, role("c", "inner"))),
  );
  assert.deepEqual(
    log
      .splice(0)
      .filter((entry) => entry.startsWith("committed"))
      .sort(),
    ["committed:a:outer", "committed:b:middle", "committed:c:inner"],
  );
});

test("inside a unit of work sequential decorated writes of one entity are never mistaken for overlapping ones", async () => {
  const { events, result } = await execute({
    decorator: decorated((receipt) => upserted({ ...receipt.next, name: "decorated" })),
    body: async (save) => {
      await save(role("a", "one"));
      await save(role("a", "two"));
      await Promise.all([save(role("b", "one")), save(role("c", "one"))]);
      await save(role("b", "two"));
    },
  });
  assert.equal(result.isError, false, events.join());
});

test("an execution a decorator starts is not joined to the write it runs inside", async () => {
  const save = writer<Save>();
  const database = unitOfWork();
  let nested: (() => Promise<unknown>) | undefined;
  const inner = command({
    unitOfWork: database,
    requirements: { save },
    run: async (_, ctx) => {
      await ctx.save(role("a", "nested"));
      return success();
    },
  });
  const outer = command({
    unitOfWork: database,
    requirements: { save },
    run: async (_, ctx) => {
      await ctx.save(role("a", "outer"));
      return success();
    },
  });
  const app = await runApplication(
    defineApplication({
      modules: [
        composeModule({
          providers: [
            outer,
            inner,
            plug({ port: database, bind: () => recording([]) }),
            plug({ port: save, bind: () => async (value) => upserted(value) }),
            decorate(save, {
              requirements: {},
              wrap: (call) => async (value) => {
                const start = nested;
                nested = undefined;
                await start?.();
                return upserted({ ...(await call(value)).next });
              },
            }),
          ].map((source) => ({ source })) as never,
        }),
      ],
    }),
    { stopOn: [] },
  );
  try {
    const result = await app.withScope((scope) => {
      nested = () => (scope.resolve(inner) as () => Promise<unknown>)();
      return (scope.resolve(outer) as () => Promise<{ error?: Error }>)();
    });
    // The nested command's write of the entity ends while the outer's is running: two writes, which conflict.
    assert.ok(UnitOfWorkError.is(result.error), String(result.error));
  } finally {
    await app.stop();
  }
});

test("a decorated model writer is one write too: unversioned new receipts do not conflict, and a delivery happens once", async () => {
  for (const where of ["command", "hook"] as const) {
    const Item = model<Role>()({ invariants: () => success() });
    const items = writer(Item);
    const database = unitOfWork();
    const events: string[] = [];
    const body = async (ctx: {
      readonly items: { upsert(role: Role): Promise<Upserted<Role>>; delete(role: Role): Promise<unknown> };
    }) => {
      await ctx.items.upsert(role("a", "plug"));
      await ctx.items.delete(role("a", "plug"));
      return success();
    };
    const handler =
      where === "command"
        ? command({ unitOfWork: database, requirements: { items }, run: (_, ctx) => body(ctx as never) })
        : hook()({ requirements: { items }, run: (_, ctx) => body(ctx as never) });
    const app = await runApplication(
      defineApplication({
        modules: [
          composeModule({
            providers: [
              handler,
              plug({ port: database, bind: () => recording(events) }),
              plug({
                port: items,
                bind: () => ({
                  upsert: async (value: Role) => upserted(value),
                  upsertAll: async (values: readonly Role[]) => values.map((value) => upserted(value)),
                  delete: async (value: Role) => deleted(value),
                  deleteAll: async (values: readonly Role[]) => values.map((value) => deleted(value)),
                }),
              }),
              decorate(items, {
                requirements: {},
                wrap: (call) => ({
                  ...call,
                  upsert: async (value) => upserted({ ...(await call.upsert(value)).next, name: "decorated" }),
                  delete: async (value) => deleted({ ...(await call.delete(value)).previous, name: "decorated" }),
                }),
              }),
            ].map((source) => ({ source })) as never,
          }),
        ],
      }),
      { stopOn: [] },
    );
    try {
      await app.withScope(async (scope) => {
        scope.resolve(unitOfWorkChanges).subscribe({
          recorded: (id) => void events.push(`recorded:${id.id}`),
          committed: (changes) =>
            void events.push(
              `committed:${changes.map((change) => `${change.type}:${Reflect.get(change.state as object, "name")}`).join(",")}`,
            ),
          settled: () => void events.push("settled"),
        });
        const result = await (
          scope.resolve(handler) as (input: unknown, options: object) => Promise<{ isError: boolean }>
        )(undefined, {
          signal: new AbortController().signal,
          actor: undefined,
        });
        assert.equal(result.isError, false, `${where} ${events.join()}`);
      });
      // Outside a transaction each inner and changed decorator state is delivered.
      assert.equal(events.filter((event) => event.startsWith("committed")).length, where === "hook" ? 4 : 1, where);
      assert.ok(
        events.filter((event) => event.startsWith("committed") && event.includes("decorated")).length ===
          (where === "hook" ? 2 : 1),
        events.join(),
      );
    } finally {
      await app.stop();
    }
  }
});

/** Collects garbage once the current job no longer keeps its objects alive, in the next turn of the event loop. */
async function collect(): Promise<void> {
  const gc = (globalThis as { gc?: (options: object) => void }).gc ?? assert.fail("run with node --expose-gc");
  await new Promise((resolve) => setImmediate(resolve));
  gc({ type: "major", execution: "sync", flavor: "last-resort" });
}

test("native work a decorated write starts keeps none of its receipts once the write has ended", async () => {
  const kept: WeakRef<object>[] = [];
  const timers: NodeJS.Timeout[] = [];
  for (let index = 0; index < 20; index++) {
    await execute({
      subscribe: false,
      implementation: async (value) => {
        // A native client starts a timer within the call, as a command timeout does: it keeps the call's context.
        const timer = setTimeout(() => undefined, 60_000);
        timer.unref();
        timers.push(timer);
        const receipt = upserted({ ...value, id: `t${index}` });
        kept.push(new WeakRef(receipt), new WeakRef(receipt.next));
        return receipt;
      },
      decorator: (inner) => async (value) => {
        const made = await inner(value);
        const returned = upserted({ ...made.next });
        kept.push(new WeakRef(returned), new WeakRef(returned.next));
        return returned;
      },
      body: async (save) => void (await save(role("a", "one"))),
    });
  }
  // What a write inside raised is kept no longer than the write: a failure's own data is let go too.
  for (let index = 0; index < 20; index++) {
    await execute({
      subscribe: false,
      implementation: async () => {
        const timer = setTimeout(() => undefined, 60_000);
        timer.unref();
        timers.push(timer);
        const held = { index };
        kept.push(new WeakRef(held));
        throw Object.assign(new Error("plug failed"), { held });
      },
      decorator: (inner) => async (value) => inner(value),
      body: async (save) => void (await save(role("a", "one")).catch(() => undefined)),
    });
  }
  try {
    await collect();
    assert.equal(kept.length, 100);
    assert.equal(kept.filter((value) => value.deref() !== undefined).length, 0);
  } finally {
    for (const timer of timers) {
      clearTimeout(timer);
    }
  }
});

test("a plug that answers without a promise joins its decorator's write as one that answers with one", async () => {
  const run = (implementation: Save) =>
    execute({
      where: "hook",
      implementation,
      decorator: (inner) => async (value) => {
        await inner(value);
        return upserted(role("b", "decorated"));
      },
      body: async (save) => void (await save(role("a", "plug"))),
    });
  const asynchronous = await run(async (value) => upserted(value));
  const synchronous = await run(((value: Role) => upserted(value)) as unknown as Save);
  assert.deepEqual(asynchronous.events.filter((event) => event.startsWith("committed")).length, 2);
  assert.deepEqual(synchronous.events, asynchronous.events);
});

test("inside a unit of work an inner write the decorator did not await is waited for, and fails the work", async () => {
  const fault = new Error("late plug failure");
  const { result } = await execute({
    implementation: async () => {
      await new Promise((resolve) => setTimeout(resolve, 5));
      throw fault;
    },
    decorator: (inner) => async (value) => {
      inner(value).catch(() => undefined);
      return upserted(value);
    },
    body: async (save) => void (await save(role("a", "one"))),
  });
  assert.equal(result.isError, true);
  assert.equal(result.error?.cause, fault);
});

test("a unit of work started inside a write is not joined to it", async () => {
  const { createUnitOfWorkExecutor } = await import("../src/internal/uow-runtime.ts");
  const { start } = await import("./fixtures/uow-executor.ts");
  const uow = createUnitOfWorkExecutor();
  const first = {};
  const log: string[] = [];
  uow.subscribe({
    recorded: (id) => void log.push(`recorded:${id.id}`),
    committed: (changes) =>
      void log.push(
        `committed:${changes.map((change) => `${change.id}:${Reflect.get(change.state as object, "name")}`).join(",")}`,
      ),
    settled: () => void log.push("settled"),
  });
  const write = (value: Role, inside?: () => unknown) =>
    uow.write(async () => (await inside?.(), upserted(value)), [value], first) as Promise<unknown>;
  await write(role("a", "outer"), async () => {
    const outcome = await start(uow, async () => {
      await write(role("b", "inner"));
      return success();
    });
    log.push(`inner:${outcome.isError ? "failed" : "done"}`);
  });
  // The inner unit of work commits what it wrote, before the outer write ends.
  assert.deepEqual(
    log.filter((entry) => entry !== "settled"),
    ["recorded:b", "committed:b:inner", "inner:done", "recorded:a", "committed:a:outer"],
  );
  // A foreign Flow error crossing the plug boundary is classified.
  let raised: unknown;
  const thrown = await (
    uow.write(
      async () => {
        await start(
          uow,
          async () => {
            await write(role("c", "inner")).catch((error: unknown) => void (raised = error));
            return success();
          },
          { mode: "read-only" },
        );
        throw raised;
      },
      [],
      first,
    ) as Promise<unknown>
  ).catch((error: unknown) => error);
  assert.ok(UnitOfWorkError.is(raised));
  assert.ok(InternalFlowError.is(thrown) && thrown.cause === raised);
});

test("inside a unit of work a read layer sees what the inner write recorded while its decorator still runs", async () => {
  const seen: string[] = [];
  const { result } = await execute({
    decorator: (inner, events, changes) => async (value) => {
      seen.push(`before:${changes.wrote("role")}`);
      const made = await inner(value);
      seen.push(`touched:${changes.touched(made.next)}`, `wrote:${changes.wrote("role")}`);
      events.push("decorator:end");
      return upserted({ ...made.next, name: "decorated" });
    },
    body: async (save) => void (await save(role("a", "plug"))),
  });
  assert.equal(result.isError, false);
  assert.deepEqual(seen, ["before:false", "touched:true", "wrote:true"]);
});

test("inside a unit of work two concurrent inner writes of one unversioned entity conflict, as undecorated ones do", async () => {
  const gate = Promise.withResolvers<void>();
  let started = 0;
  const { result } = await execute({
    implementation: async (value) => {
      if (++started === 2) {
        gate.resolve();
      }
      await gate.promise;
      return upserted(value);
    },
    decorator: (inner) => async (value) => {
      await Promise.all([inner(value), inner({ ...value, name: "again" })]);
      return upserted(value);
    },
    body: async (save) => void (await save(role("a", "one"))),
  });
  assert.ok(result.isError && UnitOfWorkError.is(result.error));
});

test("inside a unit of work the inner write and the outer write of one call never conflict, however much runs beside them", async () => {
  const { result, events } = await execute({
    decorator: decorated((receipt) => upserted({ ...receipt.next, name: "decorated" })),
    body: async (save, events) => {
      await Promise.all([save(role("a", "one")), save(role("b", "one")), save(role("c", "one"))]);
      events.push("done");
    },
  });
  assert.equal(result.isError, false, events.join());
  assert.ok(events.includes("done"));
});

test("outside a unit of work an inner listener failure reaches the decorator and caller once", async () => {
  const listener = new Error("listener failed");
  const reported: unknown[] = [];
  const caught: unknown[] = [];
  await execute({
    where: "hook",
    failing: { id: "a", error: listener },
    decorator: (inner) => async (value) => {
      try {
        return await inner(value);
      } catch (error) {
        caught.push(error);
        throw error;
      }
    },
    body: async (save) => {
      await save(role("a", "plug")).catch((error: unknown) => void reported.push(error));
    },
  });
  assert.equal(reported.length, 1);
  const error = reported[0];
  assert.ok(PostCommitError.is(error));
  assert.equal(error.cause, listener);
  assert.equal(caught[0], error);
});

test("outside a unit of work a late inner write reports its listener's failure on its own promise", async () => {
  const listener = new Error("listener failed");
  const release = Promise.withResolvers<void>();
  const reported: unknown[] = [];
  let late: Promise<unknown> | undefined;
  await execute({
    where: "hook",
    failing: { id: "late", error: listener },
    implementation: async (value) => {
      if (value.id === "late") {
        await release.promise;
      }
      return upserted(value);
    },
    decorator: (inner) => async (value) => {
      late = inner(role("late", "unawaited"));
      return inner(value);
    },
    body: async (save) => {
      await save(role("a", "plug"));
      release.resolve();
      await late!.catch((error: unknown) => void reported.push(error));
    },
  });
  assert.equal(reported.length, 1);
  assert.ok(PostCommitError.is(reported[0]) && reported[0].cause === listener);
});

test("inside a unit of work a version the inner write returns is wrong is thrown to the decorator at once", async () => {
  const seen: unknown[] = [];
  const { result } = await execute({
    implementation: async (value) => upserted({ ...value, version: (value.version ?? 0) + 5 }),
    decorator: (inner) => async (value) => {
      try {
        return await inner(value);
      } catch (error) {
        seen.push(error);
        throw error;
      }
    },
    body: async (save) => void (await save(role("a", "one", 1))),
  });
  assert.equal(seen.length, 1);
  assert.ok(seen[0] instanceof TypeError);
  assert.ok(result.isError);
});

test("outside a unit of work an execution a decorator starts delivers its own writes, not with the write it runs inside", async () => {
  const save = writer<Save>();
  const delivered: string[] = [];
  let nested: (() => Promise<unknown>) | undefined;
  const inner = hook()({
    requirements: { save },
    run: async (_, ctx) => {
      await ctx.save(role("n", "nested"));
      return success();
    },
  });
  const outer = hook()({
    requirements: { save },
    run: async (_, ctx) => {
      await ctx.save(role("a", "outer"));
      return success();
    },
  });
  const app = await runApplication(
    defineApplication({
      modules: [
        composeModule({
          providers: [
            outer,
            inner,
            plug({ port: save, bind: () => async (value) => upserted(value) }),
            decorate(save, {
              requirements: {},
              wrap: (call) => async (value) => {
                const start = nested;
                nested = undefined;
                await start?.();
                return call(value);
              },
            }),
          ].map((source) => ({ source })) as never,
        }),
      ],
    }),
    { stopOn: [] },
  );
  try {
    await app.withScope(async (scope) => {
      scope.resolve(unitOfWorkChanges).subscribe({
        recorded() {},
        settled() {},
        committed: (changes) => void delivered.push(changes.map((change) => change.id).join(",")),
      });
      const options = { signal: new AbortController().signal, actor: undefined };
      nested = () =>
        (scope.resolve(inner) as (input: unknown, options: object) => Promise<unknown>)(undefined, options);
      await (scope.resolve(outer) as (input: unknown, options: object) => Promise<unknown>)(undefined, options);
    });
  } finally {
    await app.stop();
  }
  assert.deepEqual(delivered, ["n", "a"]);
});

test("writes of one journal conflict over an unversioned entity unless one is a part of the other", async () => {
  const { createJournal } = await import("../src/internal/journal.ts");
  type Journal = ReturnType<typeof createJournal>;
  const conflicts = (writes: (journal: Journal) => void): boolean => {
    const journal = createJournal();
    // A write that runs beside them keeps them overlapping.
    journal.begin();
    try {
      writes(journal);
      return false;
    } catch (error) {
      return UnitOfWorkError.is(error);
    }
  };
  const write = (journal: Journal, token: ReturnType<Journal["begin"]>, name: string) =>
    journal.finish(token, upserted(role("a", name)), []);
  assert.equal(
    conflicts((journal) => {
      const [first, second] = [journal.begin(), journal.begin()];
      write(journal, first, "one");
      write(journal, second, "two");
    }),
    true,
    "unrelated writes",
  );
  assert.equal(
    conflicts((journal) => {
      const parent = journal.begin();
      const [first, second] = [journal.begin(parent), journal.begin(parent)];
      write(journal, first, "one");
      write(journal, second, "two");
    }),
    true,
    "siblings",
  );
  assert.equal(
    conflicts((journal) => {
      const parent = journal.begin();
      const child = journal.begin(parent);
      write(journal, child, "one");
      write(journal, parent, "two");
    }),
    false,
    "a child, then its parent",
  );
  assert.equal(
    conflicts((journal) => {
      const parent = journal.begin();
      const child = journal.begin(parent);
      write(journal, parent, "one");
      write(journal, child, "two");
    }),
    false,
    "a parent, then its child",
  );
  assert.equal(
    conflicts((journal) => {
      const token = journal.begin();
      write(journal, token, "one");
      write(journal, token, "two");
    }),
    false,
    "one write",
  );
});

test("a write beside a chain of writes conflicts with whichever of them overlaps it, and with none it does not overlap", async () => {
  const { createJournal } = await import("../src/internal/journal.ts");
  type Journal = ReturnType<typeof createJournal>;
  type Token = ReturnType<Journal["begin"]>;
  /** Runs a schedule of writes of one journal and whether it failed the Unit of Work. */
  const fails = (schedule: (journal: Journal, write: (token: Token, id: string, name: string) => void) => void) => {
    const journal = createJournal();
    try {
      schedule(journal, (token, id, name) => void journal.finish(token, upserted(role(id, name)), []));
      return false;
    } catch (error) {
      assert.ok(UnitOfWorkError.is(error));
      return true;
    }
  };

  assert.equal(
    fails((journal, write) => {
      const outer = journal.begin();
      const inner = journal.begin(outer);
      const other = journal.begin();
      write(inner, "a", "inner");
      write(other, "a", "other");
      write(outer, "b", "outer");
    }),
    true,
    "an unrelated write overlaps the inner write",
  );
  assert.equal(
    fails((journal, write) => {
      const outer = journal.begin();
      const inner = journal.begin(outer);
      const other = journal.begin();
      write(inner, "b", "inner");
      write(outer, "a", "outer");
      write(other, "a", "other");
    }),
    true,
    "an unrelated write overlaps the outer write",
  );
  assert.equal(
    fails((journal, write) => {
      const outer = journal.begin();
      const inner = journal.begin(outer);
      const other = journal.begin();
      write(other, "a", "other");
      write(inner, "b", "inner");
      write(outer, "a", "outer");
    }),
    true,
    "the unrelated write ends first",
  );
  assert.equal(
    fails((journal, write) => {
      const outer = journal.begin();
      const inner = journal.begin(outer);
      const other = journal.begin();
      write(outer, "a", "outer");
      write(inner, "b", "inner");
      write(other, "a", "other");
    }),
    true,
    "an inner write outlives its outer one, and an unrelated write began before the outer one ended",
  );
  assert.equal(
    fails((journal, write) => {
      const outer = journal.begin();
      const inner = journal.begin(outer);
      const other = journal.begin();
      write(outer, "b", "outer");
      write(other, "a", "other");
      write(inner, "a", "inner");
    }),
    true,
    "an inner write outlives its outer one and ends while an unrelated write is still running",
  );
  assert.equal(
    fails((journal, write) => {
      const outer = journal.begin();
      const middle = journal.begin(outer);
      const inner = journal.begin(middle);
      const other = journal.begin();
      write(inner, "a", "inner");
      write(middle, "a", "middle");
      write(outer, "a", "outer");
      write(other, "a", "other");
    }),
    true,
    "an unrelated write overlaps a chain of three",
  );

  assert.equal(
    fails((journal, write) => {
      const outer = journal.begin();
      const middle = journal.begin(outer);
      const inner = journal.begin(middle);
      write(inner, "a", "inner");
      write(middle, "a", "middle");
      write(outer, "a", "outer");
    }),
    false,
    "a chain of three is one write",
  );
  assert.equal(
    fails((journal, write) => {
      const outer = journal.begin();
      const inner = journal.begin(outer);
      write(inner, "a", "inner");
      write(outer, "a", "outer");
      write(journal.begin(), "a", "later");
    }),
    false,
    "an unrelated write that begins after the chain ended",
  );
  assert.equal(
    fails((journal, write) => {
      const outer = journal.begin();
      const inner = journal.begin(outer);
      write(inner, "a", "inner");
      const other = journal.begin();
      write(other, "a", "other");
      write(outer, "b", "outer");
    }),
    false,
    "an unrelated write that begins after the inner write ended, while the outer one still runs",
  );
  assert.equal(
    fails((journal, write) => {
      const outer = journal.begin();
      const inner = journal.begin(outer);
      write(outer, "a", "outer");
      const other = journal.begin();
      write(other, "a", "other");
      write(inner, "b", "inner");
    }),
    false,
    "an unrelated write that begins and ends after the outer write ended, while an inner one still runs",
  );
  assert.equal(
    fails((journal, write) => {
      write(journal.begin(), "a", "first");
      write(journal.begin(), "a", "second");
    }),
    false,
    "unrelated writes one after the other",
  );
  assert.equal(
    fails((journal, write) => {
      // A write that runs beside them keeps the first one recorded for comparison after it ended.
      journal.begin();
      write(journal.begin(), "a", "first");
      write(journal.begin(), "a", "second");
    }),
    false,
    "an unrelated write that begins after another ended, while a third one still runs",
  );
  assert.equal(
    fails((journal, write) => {
      // A third write keeps the ended outer and middle writes recorded, and the inner write still belongs to them.
      journal.begin();
      const outer = journal.begin();
      const middle = journal.begin(outer);
      const inner = journal.begin(middle);
      write(outer, "a", "outer");
      write(middle, "a", "middle");
      write(inner, "a", "inner");
    }),
    false,
    "an inner write outlives its ended outer and middle writes",
  );
  assert.equal(
    fails((journal, write) => {
      // A later write inside the middle one must not cut the earlier one from the outer write that is still recorded.
      journal.begin();
      const outer = journal.begin();
      const middle = journal.begin(outer);
      const inner = journal.begin(middle);
      write(outer, "a", "outer");
      journal.begin(middle);
      write(inner, "a", "inner");
    }),
    false,
    "an inner write outlives its ended outer write while another begins inside the middle one",
  );
  assert.equal(
    fails((journal, write) => {
      // A write begins inside one that ended: the record of that one is spliced while its own outer write is kept.
      const beside = journal.begin();
      const outer = journal.begin();
      const middle = journal.begin(outer);
      write(middle, "b", "middle");
      const inner = journal.begin(middle);
      write(outer, "a", "outer");
      write(beside, "z", "beside");
      write(inner, "a", "inner");
    }),
    false,
    "a write that began inside one whose record was spliced is still part of the outer write that is recorded",
  );
  assert.equal(
    fails((journal, write) => {
      journal.begin();
      const outer = journal.begin();
      const middle = journal.begin(outer);
      const inner = journal.begin(middle);
      const other = journal.begin();
      write(outer, "a", "outer");
      write(middle, "b", "middle");
      write(inner, "b", "inner");
      write(other, "a", "other");
    }),
    true,
    "an unrelated write overlaps the outer write of an inner write that outlived it",
  );
});

/** How many writes a token chain still reaches, which is what an ended write that was compared no more must not add. */
function reachable(...tokens: { parent: unknown }[]): number {
  const seen = new Set<unknown>();
  for (let token: { parent: unknown } | undefined = tokens[0]; token !== undefined;) {
    tokens.shift();
    for (let up: { parent: unknown } | undefined = token; up !== undefined && !seen.has(up); up = up.parent as never) {
      seen.add(up);
    }
    token = tokens[0];
  }
  return seen.size;
}

test("a write that continues itself inside a Unit of Work keeps no chain of the writes that ended", async () => {
  const { createJournal } = await import("../src/internal/journal.ts");
  const write = (journal: ReturnType<typeof createJournal>, token: ReturnType<typeof journal.begin>, index: number) =>
    journal.finish(token, upserted(role("a", String(index))), []);

  // One level: each write begins the next inside itself and ends right after.
  const one = createJournal();
  let token = one.begin();
  for (let index = 0; index < 1_000; index++) {
    const next = one.begin(token);
    write(one, token, index);
    token = next;
    assert.ok(reachable(token) <= 3, `the last write reaches ${reachable(token)} writes`);
  }

  // Two levels, as a call of a port is: the consumer's write, and inside it the plug's.
  const two = createJournal();
  let outer = two.begin();
  let inner = two.begin(outer);
  let widest = 0;
  for (let index = 0; index < 1_000; index++) {
    const nextOuter = two.begin(inner);
    const nextInner = two.begin(nextOuter);
    write(two, inner, index);
    write(two, outer, index);
    [outer, inner] = [nextOuter, nextInner];
    widest = Math.max(widest, reachable(outer, inner));
  }
  assert.ok(widest <= 6, `the running writes reach ${widest} writes`);

  // A write beside the first call keeps it compared for as long as it runs, and no longer.
  const beside = createJournal();
  const other = beside.begin();
  let first = beside.begin();
  let second = beside.begin(first);
  for (let index = 0; index < 1_000; index++) {
    const nextFirst = beside.begin(second);
    const nextSecond = beside.begin(nextFirst);
    write(beside, second, index);
    write(beside, first, index);
    [first, second] = [nextFirst, nextSecond];
    if (index === 2) {
      beside.finish(other, upserted(role("z", "beside")), []);
    }
    // Writes that ended are compared while the one beside runs: two for each call so far, and what still runs.
    const compared = index < 2 ? 2 * (index + 1) : 0;
    assert.ok(reachable(first, second) <= compared + 6, `call ${index} reaches ${reachable(first, second)} writes`);
  }
  // Only what a later write can conflict with is compared: a versioned write has no key to conflict over, and the
  // consumer's write that returns the receipt its plug's write recorded has none of its own.
  const versioned = createJournal();
  const longRunning = versioned.begin();
  let latest = versioned.begin();
  for (let index = 0; index < 1_000; index++) {
    const next = versioned.begin(latest);
    versioned.finish(latest, upserted(role("a", "versioned", index)), []);
    latest = next;
  }
  assert.ok(reachable(latest) <= 3, `versioned writes beside a long one reach ${reachable(latest)} writes`);
  versioned.finish(longRunning, upserted(role("z", "beside")), []);
  const returned = createJournal();
  const aside = returned.begin();
  let consumer = returned.begin();
  for (let index = 0; index < 1_000; index++) {
    const next = returned.begin(consumer);
    const plug = returned.begin(consumer);
    const receipt = upserted(role("a", String(index)));
    returned.finish(plug, receipt, []);
    returned.finish(consumer, receipt, []);
    consumer = next;
  }
  assert.ok(reachable(consumer) <= 3, `consumers that returned known receipts reach ${reachable(consumer)} writes`);
  returned.finish(aside, upserted(role("z", "beside")), []);
  const whole = createJournal();
  const running = whole.begin();
  let call = whole.begin();
  for (let index = 0; index < 1_000; index++) {
    const next = whole.begin(call);
    write(whole, call, index);
    call = next;
  }
  // The one that runs the whole time keeps every call compared, and the chain still reaches all of them.
  assert.equal(reachable(call), 1_001);
  whole.finish(running, upserted(role("z", "beside")), []);
});

test("a write that ended while only its own chain ran is not kept for comparison, even when others are", async () => {
  const { createJournal } = await import("../src/internal/journal.ts");
  const journal = createJournal();
  const beside = journal.begin();
  const outer = journal.begin();
  const middle = journal.begin(outer);
  const inner = journal.begin(middle);
  // The middle write ends while another runs, but has no key: nothing can conflict with it.
  journal.finish(middle, upserted(role("b", "middle", 1)), []);
  // One that ends while another runs is kept, until the writes that began before it ended have ended.
  const other = journal.begin();
  journal.finish(other, upserted(role("e", "other")), []);
  journal.finish(beside, upserted(role("z", "beside")), []);
  // Only its own chain runs now: no later write can have begun before the inner write ended, so it is not kept,
  // and its chain no longer goes through the middle write, which is not compared either.
  journal.finish(inner, upserted(role("a", "inner")), []);
  assert.equal(inner.parent, outer);
});

test("inside a unit of work a plug that starts its writer's next call before it returns is neither slow nor wrong", async () => {
  const calls = 3_000;
  const finished = Promise.withResolvers<void>();
  const port: { save?: Save } = {};
  let started = 0;
  const { result, events } = await execute({
    // Each call of the writer, which is two nested writes, starts the next from inside itself and ends right after.
    implementation: async (value) => {
      await Promise.resolve();
      started++;
      if (started < calls) {
        void port.save!(role("a", String(started))).catch(finished.reject);
      } else {
        finished.resolve();
      }
      return upserted(value);
    },
    body: async (save) => {
      port.save = save;
      await save(role("a", "0"));
      await finished.promise;
    },
  });
  assert.equal(result.isError, false);
  assert.equal(started, calls);
  assert.ok(events.includes("commit") && !events.includes("rollback"));
});

test("standalone writes skip rewrapped states but deliver new states in a batch and deletes", async () => {
  const { createUnitOfWorkExecutor } = await import("../src/internal/uow-runtime.ts");
  const uow = createUnitOfWorkExecutor();
  const binding = {};
  const seen: string[] = [];
  uow.subscribe({
    recorded: () => {},
    settled: () => {},
    committed: (changes) => {
      seen.push(changes.map((c) => `${c.type}:${c.id}`).join(","));
    },
  });
  const a = role("a", "one");
  const b = role("b", "two");
  await uow.write(
    async () => {
      await uow.write(() => [upserted(a)], [], binding);
      return [upserted(a), upserted(b)];
    },
    [],
    binding,
  );
  await uow.write(
    async () => {
      await uow.write(() => deleted(a), [], binding);
      return deleted(a);
    },
    [],
    binding,
  );
  assert.deepEqual(seen, ["set:a", "set:b", "delete:a"]);
});

test("a write outside a transaction does not join an enclosing transaction's write", async () => {
  const { createUnitOfWorkExecutor } = await import("../src/internal/uow-runtime.ts");
  const { start, frameOf } = await import("./fixtures/uow-executor.ts");
  const uow = createUnitOfWorkExecutor();
  const binding = {};
  const events: string[] = [];
  uow.subscribe({
    recorded: () => {},
    settled: () => {},
    committed: (changes) => {
      events.push(changes.map((c) => String(c.id)).join(","));
    },
  });
  const outcome = await start(uow, async () => {
    await uow.write(
      async () => {
        await uow.enter(frameOf(), undefined, () => uow.write(() => upserted(role("inner", "inner")), [], binding));
        return upserted(role("outer", "outer"));
      },
      [],
      binding,
    );
    return success();
  });
  assert.equal(outcome.isError, false);
  assert.deepEqual(events, ["inner", "outer"]);
});

test("an inner writer called from afterCommit delivers as a standalone write", async () => {
  let afterCommit: ((effect: () => Promise<void>) => void) | undefined;
  const { events, result } = await execute({
    decorator: (inner) => async (value) => {
      afterCommit!(async () => {
        await inner(role("late", "after"));
      });
      return upserted(value);
    },
    body: async (save, _events, uow) => {
      afterCommit = (effect) => uow!.afterCommit(effect);
      void save(role("outer", "before"));
    },
  });
  assert.equal(result.isError, false);
  assert.ok(events.includes("committed:set:late:after"), events.join());
});

test("a write continued after transaction failure starts its own join and delivery", async () => {
  const { createUnitOfWorkExecutor } = await import("../src/internal/uow-runtime.ts");
  const { start } = await import("./fixtures/uow-executor.ts");
  const uow = createUnitOfWorkExecutor();
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const done = Promise.withResolvers<void>();
  const binding = {};
  const delivered: string[] = [];
  uow.subscribe({
    recorded: () => {},
    settled: () => {},
    committed: (changes) => {
      delivered.push(...changes.map((change) => String(change.id)));
    },
  });
  const outcome = await start(
    uow,
    async () => {
      void Promise.resolve(
        uow.write(
          async () => {
            started.resolve();
            await release.promise;
            const state = role("late", "state");
            await uow.write(
              async () => {
                await uow.write(() => upserted(state), [], binding);
                return upserted(state);
              },
              [],
              binding,
            );
            done.resolve();
          },
          [],
          binding,
        ),
      ).catch(done.reject);
      return success();
    },
    {
      implementation: {
        async transaction(work) {
          void work().catch(() => {});
          await started.promise;
          throw new Error("transaction connection failed");
        },
      },
    },
  );
  assert.equal(outcome.isError, true);
  release.resolve();
  await done.promise;
  assert.deepEqual(delivered, ["late"]);
});

test("a standalone writer outside an execution classifies a foreign Flow error", async () => {
  const { createUnitOfWorkExecutor } = await import("../src/internal/uow-runtime.ts");
  const uow = createUnitOfWorkExecutor();
  const fault = PostCommitError("changes", new Error("foreign"));
  const caught = await Promise.resolve()
    .then(() =>
      uow.write(
        () => {
          throw fault;
        },
        [],
        {},
      ),
    )
    .catch((error: unknown) => error);
  assert.ok(InternalFlowError.is(caught) && caught.cause === fault);
});

test("a standalone batch delivers its last state and settles every recorded identity", async () => {
  const { createUnitOfWorkExecutor } = await import("../src/internal/uow-runtime.ts");
  const uow = createUnitOfWorkExecutor();
  const binding = {};
  const events: string[] = [];
  uow.subscribe({
    recorded: (id) => void events.push(`record:${id.id}`),
    settled: (ids) => void events.push(`settle:${ids.map((id) => id.id).join(",")}`),
    committed: (changes) =>
      void events.push(...changes.map((c) => `deliver:${Reflect.get(c.state as object, "name")}`)),
  });
  const first = role("a", "first");
  const second = role("a", "second");
  await uow.write(
    async () => {
      await uow.write(() => upserted(second), [], binding);
      return [upserted(first), upserted(second)];
    },
    [],
    binding,
  );
  assert.deepEqual(events, ["record:a", "deliver:second", "settle:a"]);
});

/** What a read layer holds after it applied every change it was told, in order. */
async function cached() {
  const { createUnitOfWorkExecutor } = await import("../src/internal/uow-runtime.ts");
  const uow = createUnitOfWorkExecutor();
  const cache = new Map<string, unknown>();
  const told: string[] = [];
  uow.subscribe({
    recorded: () => {},
    settled: () => {},
    committed: (changes) => {
      for (const change of changes) {
        told.push(`${change.type}:${Reflect.get(change.state as object, "name")}`);
        if (change.type === "delete") {
          cache.delete(String(change.id));
        } else {
          cache.set(String(change.id), change.state);
        }
      }
    },
  });
  return { uow, cache, told, binding: {} };
}

test("outside a unit of work a delete of the state an inner write delivered as a set is delivered too", async () => {
  const { uow, cache, told, binding } = await cached();
  await uow.write(
    async () => {
      const kept = await uow.write(() => upserted(role("a", "archived")), [], binding);
      return deleted((kept as Upserted<Role>).next);
    },
    [],
    binding,
  );
  assert.deepEqual(told, ["set:archived", "delete:archived"]);
  assert.equal(cache.has("a"), false);
});

test("outside a unit of work a set of the state an inner write delivered as a delete is delivered too", async () => {
  const { uow, cache, told, binding } = await cached();
  const state = role("a", "restored");
  cache.set("a", state);
  await uow.write(
    async () => {
      const removed = await uow.write(() => deleted(state), [], binding);
      return upserted((removed as { readonly previous: Role }).previous);
    },
    [],
    binding,
  );
  assert.deepEqual(told, ["delete:restored", "set:restored"]);
  assert.equal(cache.get("a"), state);
});

test("outside a unit of work an older receipt returned after a delete is not delivered again", async () => {
  const { uow, cache, told, binding } = await cached();
  const state = role("a", "once");
  const older = upserted(state);
  await uow.write(
    async () => {
      await uow.write(() => older, [], binding);
      await uow.write(() => deleted(state), [], binding);
      return older;
    },
    [],
    binding,
  );
  assert.deepEqual(told, ["set:once", "delete:once"]);
  assert.equal(cache.has("a"), false);
});

test("outside a unit of work a decorator that archives and then deletes through its writer ends with the entity gone", async () => {
  const { events } = await execute({
    where: "hook",
    decorator: (inner) => async (value) => {
      const kept = await inner({ ...value, name: "archived" });
      return deleted(kept.next) as never;
    },
    body: async (save) => void (await save(role("a", "live"))),
  });
  assert.deepEqual(events, [
    "recorded:a",
    "committed:set:a:archived",
    "settled:a",
    "recorded:a",
    "committed:delete:a:archived",
    "settled:a",
  ]);
});

test("a write that starts the next call of its writer before it ends is the only record of the calls before it that stays", async () => {
  const { createCommitListeners } = await import("../src/internal/commit-listeners.ts");
  const { createExecutionContext } = await import("../src/internal/execution-context.ts");
  const { createWrites } = await import("../src/internal/write-runtime.ts");
  const current = createExecutionContext<Work, Write>();
  const write = createWrites(
    current,
    createCommitListeners(),
    (work) => work,
    () => assert.fail("no Unit of Work here"),
  );
  const binding = {};
  const calls = 2_000;
  const records: WeakRef<object>[] = [];
  const gate = Promise.withResolvers<void>();
  // Each call starts the next one from inside itself and ends right after: the calls form a chain nothing awaits.
  const call = (index: number): Promise<unknown> =>
    write(
      async () => {
        records.push(new WeakRef(current.snapshot()!.write!));
        await Promise.resolve();
        if (index < calls) {
          void call(index + 1);
        } else {
          await gate.promise;
        }
      },
      [],
      binding,
    ) as Promise<unknown>;
  void call(1);
  while (records.length < calls) {
    await new Promise((resolve) => setImmediate(resolve));
  }
  // The last call still runs; it knows the call that started it, and no call before that one.
  const kept = () =>
    records.flatMap((record, index) => (index + 1 < calls - 1 && record.deref() !== undefined ? [index + 1] : []));
  // A collection may leave what optimised frames still hold for one more turn.
  for (let attempt = 0; attempt < 5 && kept().length > 0; attempt++) {
    await collect();
  }
  assert.deepEqual(kept(), [], "an ended call is kept by the calls after it");
  gate.resolve();
});

test("a write that ended keeps what the writes that outlive it deliver or throw no more than any other write", async () => {
  const { createUnitOfWorkExecutor } = await import("../src/internal/uow-runtime.ts");
  const uow = createUnitOfWorkExecutor();
  uow.subscribe({ recorded: () => {}, settled: () => {}, committed: () => {} });
  const binding = {};
  const late = Promise.withResolvers<void>();
  const kept: WeakRef<object>[] = [];
  let timer: NodeJS.Timeout | undefined;
  /** A write of the binding that settles once `late` does, and what became of it is not kept. */
  const outliving = (settle: () => unknown): Promise<void> =>
    Promise.resolve(
      uow.write(
        async () => {
          await late.promise;
          return settle();
        },
        [],
        binding,
      ),
    ).then(
      () => undefined,
      () => undefined,
    );
  const inner: Promise<void>[] = [];
  await uow.write(
    async () => {
      // A native timer keeps the context of the write that started it, as a client's command timeout does.
      timer = setTimeout(() => undefined, 60_000);
      timer.unref();
      inner.push(
        outliving(() => {
          const state = role("a", "late");
          kept.push(new WeakRef(state));
          return upserted(state);
        }),
        outliving(() => {
          const fault = new Error("late");
          kept.push(new WeakRef(fault));
          throw fault;
        }),
      );
      return undefined;
    },
    [],
    binding,
  );
  late.resolve();
  await Promise.all(inner);
  inner.length = 0;
  await collect();
  clearTimeout(timer);
  assert.equal(kept.length, 2);
  assert.equal(kept.filter((value) => value.deref() !== undefined).length, 0);
});

test("an aborted query catches cancellation when a write is refused as read-only", async () => {
  const controller = new AbortController();
  const reason = new Error("cancelled");
  let caught: unknown;
  await execute({
    where: "query",
    signal: controller.signal,
    implementation: async (value) => {
      controller.abort(reason);
      return upserted(value);
    },
    body: async (save) => {
      try {
        await save(role("a", "new"));
      } catch (error) {
        caught = error;
      }
    },
  });
  assert.notEqual(caught, undefined);
  assert.ok(!UnitOfWorkError.is(caught), String(caught));
});

test("an aborted query catches cancellation for a read-only override writer", async () => {
  const controller = new AbortController();
  const save = writer<Save>();
  const database = unitOfWork();
  let caught: unknown;
  const action = query({
    unitOfWork: database,
    requirements: { save },
    run: async (_, ctx) => {
      try {
        await ctx.save(role("a", "new"));
      } catch (error) {
        caught = error;
      }
      return success();
    },
  });
  const app = await runApplication(
    defineApplication({
      modules: [
        composeModule({
          providers: [action, plug({ port: database, bind: () => recording([]) })].map((source) => ({ source })),
        }),
      ],
    }),
    {
      overrides: [
        override(save, async (value) => {
          controller.abort(new Error("cancelled"));
          return upserted(value);
        }),
      ],
      stopOn: [],
    },
  );
  try {
    await app.withScope((scope) => scope.resolve(action)(undefined, { signal: controller.signal }));
  } finally {
    await app.stop();
  }
  assert.ok(caught !== undefined && !UnitOfWorkError.is(caught), String(caught));
});

test("standalone decorated writes validate the final version with or without listeners", async () => {
  for (const subscribe of [false, true]) {
    const { result } = await execute({
      where: "hook",
      subscribe,
      implementation: async (value) => upserted({ ...value, version: value.version! + 1 }),
      decorator: (inner) => async (value) => {
        const first = await inner(value);
        return inner(first.next);
      },
      body: async (save) => {
        await save(role("a", "state", 1));
      },
    });
    assert.ok(result.isError && InternalFlowError.is(result.error));
    assert.match(String(result.error.cause), /returned version 3; expected 2/);
  }
});

test("a hook sees cancellation instead of a failing listener after its signal aborts", async () => {
  const controller = new AbortController();
  const reason = new Error("cancelled");
  const listener = new Error("listener failed");
  const { result } = await execute({
    where: "hook",
    signal: controller.signal,
    failing: {
      id: "a",
      get error() {
        controller.abort(reason);
        return listener;
      },
    },
    body: async (save) => {
      await save(role("a", "new"));
    },
  });
  assert.ok(result.isError && InputCancelledError.is(result.error));
});

test("a callback retained by an ended write starts a fresh join", async () => {
  const { createUnitOfWorkExecutor } = await import("../src/internal/uow-runtime.ts");
  const uow = createUnitOfWorkExecutor();
  const binding = {};
  const state = role("a", "one");
  const release = Promise.withResolvers<void>();
  let late: Promise<unknown> | undefined;
  let delivered = 0;
  uow.subscribe({
    recorded() {},
    settled() {},
    committed: () => {
      delivered++;
    },
  });
  await uow.write(
    () => {
      late = (async () => {
        await release.promise;
        return uow.write(
          async () => {
            await uow.write(() => upserted(state), [], binding);
            return upserted(state);
          },
          [],
          binding,
        );
      })();
    },
    [],
    binding,
  );
  release.resolve();
  await late;
  assert.equal(delivered, 1);
});

for (const binding of ["plug", "provided", "override"] as const) {
  test(`read-only writer ${binding} retains refusal unless its caller is cancelled`, async () => {
    for (const aborted of [false, true]) {
      const controller = new AbortController();
      let caught: unknown;
      await execute({
        where: "query",
        binding,
        signal: controller.signal,
        implementation: async (value) => {
          if (aborted) {
            controller.abort();
          }
          return upserted(value);
        },
        body: async (save) => {
          try {
            await save(role("a", "new"));
          } catch (error) {
            caught = error;
          }
        },
      });
      assert.equal(UnitOfWorkError.is(caught), !aborted, `${binding} aborted=${aborted}: ${String(caught)}`);
    }
  });
  test(`hook writer ${binding} returns listener failure unless cancelled`, async () => {
    for (const aborted of [false, true]) {
      const controller = new AbortController();
      const listener = new Error("listener failed");
      let caught: unknown;
      await execute({
        where: "hook",
        binding,
        signal: controller.signal,
        failing: {
          id: "a",
          get error() {
            if (aborted) {
              controller.abort();
            }
            return listener;
          },
        },
        body: async (save) => {
          try {
            await save(role("a", "new"));
          } catch (error) {
            caught = error;
          }
        },
      });
      assert.equal(PostCommitError.is(caught), !aborted, `${binding} aborted=${aborted}: ${String(caught)}`);
    }
  });
}

test("standalone batches keep recreation after deletion and balance listener counts", async () => {
  const { createUnitOfWorkExecutor } = await import("../src/internal/uow-runtime.ts");
  for (const decorated of [false, true]) {
    const uow = createUnitOfWorkExecutor();
    const binding = {};
    const old = role("a", "old");
    const current = role("a", "recreated");
    const events: string[] = [];
    uow.subscribe({
      recorded: () => void events.push("recorded"),
      settled: () => void events.push("settled"),
      committed: (changes) =>
        void events.push(...changes.map((c) => `${c.type}:${Reflect.get(c.state as object, "name")}`)),
    });
    await uow.write(
      async () => {
        if (decorated) {
          await uow.write(() => upserted(current), [], binding);
        }
        return [deleted(old), upserted(current)];
      },
      [],
      binding,
    );
    assert.equal(events.filter((event) => event === "set:recreated").length, 1);
    assert.ok(!events.some((event) => event.startsWith("delete:")));
    assert.equal(
      events.filter((event) => event === "recorded").length,
      events.filter((event) => event === "settled").length,
    );
  }
});

for (const rewrap of [false, true]) {
  for (const transaction of [false, true]) {
    test(`three nested writes preserve one state, transaction=${transaction}, rewrap=${rewrap}`, async () => {
      const { createUnitOfWorkExecutor } = await import("../src/internal/uow-runtime.ts");
      const { start } = await import("./fixtures/uow-executor.ts");
      const uow = createUnitOfWorkExecutor();
      const binding = {};
      const state = role("a", "one");
      const receipt = upserted(state);
      const changes: string[] = [];
      uow.subscribe({
        recorded() {},
        settled() {},
        committed: (items) => void changes.push(...items.map((item) => String(item.id))),
      });
      const layer = (inner?: () => unknown) =>
        uow.write(
          async () => {
            if (inner) {
              await inner();
            }
            return rewrap ? upserted(state) : receipt;
          },
          [],
          binding,
        );
      const run = async () => {
        await layer(() => layer(() => layer()));
        return success();
      };
      if (transaction) {
        const result = await start(uow, run);
        assert.equal(result.isError, false, String(result.isError && result.error));
      } else {
        await run();
      }
      assert.deepEqual(changes, ["a"]);
    });
  }
}

test("standalone sibling writes each deliver even when the same state is reused", async () => {
  const { createUnitOfWorkExecutor } = await import("../src/internal/uow-runtime.ts");
  const uow = createUnitOfWorkExecutor();
  const binding = {};
  const first = role("a", "first");
  const second = role("a", "second");
  const seen: string[] = [];
  uow.subscribe({
    recorded() {},
    settled() {},
    committed: (items) => void seen.push(...items.map((item) => Reflect.get(item.state as object, "name"))),
  });
  await uow.write(
    async () => {
      for (const value of [first, second, first]) {
        await uow.write(() => upserted(value), [], binding);
      }
    },
    [],
    binding,
  );
  assert.deepEqual(seen, ["first", "second", "first"]);
});

test("a failure from a different writer is classified at its own boundary", async () => {
  const { createUnitOfWorkExecutor } = await import("../src/internal/uow-runtime.ts");
  const uow = createUnitOfWorkExecutor();
  const first = {},
    second = {};
  const foreign = PostCommitError("changes", new Error("foreign"));
  let caught: unknown;
  try {
    await uow.write(
      async () =>
        uow.write(
          () => {
            throw foreign;
          },
          [],
          second,
        ),
      [],
      first,
    );
  } catch (error) {
    caught = error;
  }
  assert.ok(InternalFlowError.is(caught));
  assert.ok(InternalFlowError.is(caught.cause));
  assert.equal(caught.cause.cause, foreign);
});

test("a late write after its transaction ended classifies its failure in its own chain", async () => {
  const { createUnitOfWorkExecutor } = await import("../src/internal/uow-runtime.ts");
  const { start } = await import("./fixtures/uow-executor.ts");
  const uow = createUnitOfWorkExecutor();
  const binding = {};
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const done = Promise.withResolvers<unknown>();
  const foreign = PostCommitError("changes", new Error("foreign"));
  const outcome = await start(
    uow,
    async () => {
      void Promise.resolve(
        uow.write(
          async () => {
            started.resolve();
            await release.promise;
            return uow.write(
              () => {
                throw foreign;
              },
              [],
              binding,
            );
          },
          [],
          binding,
        ),
      ).then(done.resolve, done.resolve);
      return success();
    },
    {
      implementation: {
        async transaction(work) {
          void work().catch(() => {});
          await started.promise;
          throw new Error("transaction failed");
        },
      },
    },
  );
  assert.equal(outcome.isError, true);
  release.resolve();
  const error = await done.promise;
  assert.ok(InternalFlowError.is(error));
  assert.ok(InternalFlowError.is(error.cause));
  assert.equal(error.cause.cause, foreign);
});

test("a callback from an ended child is independent of the still running ancestor", async () => {
  const { createUnitOfWorkExecutor } = await import("../src/internal/uow-runtime.ts");
  const { start } = await import("./fixtures/uow-executor.ts");
  const uow = createUnitOfWorkExecutor();
  const binding = {};
  const state = role("a", "same");
  const release = Promise.withResolvers<void>();
  let late: Promise<unknown> | undefined;
  const result = await start(uow, async () => {
    await uow.write(
      async () => {
        await uow.write(
          () => {
            late = (async () => {
              await release.promise;
              return uow.write(() => upserted(state), [], binding);
            })();
          },
          [],
          binding,
        );
        release.resolve();
        await late;
        return upserted(state);
      },
      [],
      binding,
    );
    return success();
  });
  assert.ok(result.isError && UnitOfWorkError.is(result.error));
});
