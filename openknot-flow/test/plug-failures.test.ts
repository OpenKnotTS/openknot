import {
  command,
  defaultUnitOfWork,
  expose,
  guard,
  hook,
  InternalFlowError,
  listener,
  PostCommitError,
  UnitOfWorkError,
  publisher,
  topic,
  unitOfWork,
  writer,
} from "../src/index.ts";
import type { UowActive } from "../src/index.ts";
import { provideFlow, transactional } from "../src/wire.ts";
import { rejection } from "./fixtures/rejection.ts";
import { recording } from "./fixtures/unit-of-work.ts";
import { error, failure, reader, success } from "@openknot-ts/behavior";
import type { ErrorReport } from "@openknot-ts/error-reporting";
import { errorReporter } from "@openknot-ts/error-reporting/wire";
import type { LogRecord } from "@openknot-ts/logging";
import { logging } from "@openknot-ts/logging/wire";
import type { Definition, Environment } from "@openknot-ts/wire";
import { composeModule, defineApplication, plug, runApplication, unit } from "@openknot-ts/wire";
import assert from "node:assert/strict";
import { getEventListeners } from "node:events";
import { test } from "node:test";

/** Typed errors made with `error()`: one a plug throws as its own failure, one a handler throws on its own. */
const PlugRefused = error("PlugRefused", (what: string) => ({ message: `Refused ${what}`, what }));
const Misplaced = error("Misplaced");
/** A capability's failure its factory declares expected, as an anticipated outcome. */
const PlugConflict = error("PlugConflict", (what: string) => ({ message: `Conflict on ${what}`, what }), {
  expected: true,
});

function observed(ports: readonly Definition[], providers: readonly Definition[] = [], env: Environment = {}) {
  const reports: ErrorReport[] = [];
  const records: LogRecord[] = [];
  const reporting = unit({ provides: errorReporter, factory: () => (report: ErrorReport) => reports.push(report) });
  const logs = unit({
    provides: logging,
    factory: () => ({ write: (record: LogRecord) => void records.push(record) }),
  });
  return {
    reports,
    records,
    start: () =>
      runApplication(
        defineApplication({
          modules: [
            provideFlow(ports as never),
            composeModule({ providers: [reporting, logs, ...providers].map((source) => ({ source })) }),
          ],
        }),
        { env: { LOG_LEVEL: "warn", ...env } },
      ),
  };
}

test("a typed error that work throws on its own, not a plug, is unexpected", async () => {
  const thrown = Misplaced("not a plug failure");
  const throwing = guard({
    requirements: {},
    run: () => {
      throw thrown;
    },
  });
  const byHandler = expose({
    tag: "by.handler",
    handler: command<string>()({
      run: () => {
        throw thrown;
      },
    }),
  });
  const byGuard = expose({
    tag: "by.guard",
    handler: command<string>()({ run: () => success() }),
    guards: { throwing },
  });
  const byListener = listener<string>()({
    tag: "by.listener",
    run: () => {
      throw thrown;
    },
  });
  const { reports, records, start } = observed([byHandler, byGuard, byListener]);
  const app = await start();
  try {
    for (const invoke of [
      () => app.resolve(byHandler)({ input: "x" }),
      () => app.resolve(byGuard)({ input: "x" }),
      () => app.resolve(byListener)({ input: "x" }),
    ]) {
      const failed = await rejection(invoke());
      assert.ok(InternalFlowError.is(failed), String(failed));
      assert.equal(failed.cause, thrown);
    }
    assert.deepEqual(
      reports.map((report) => report.expected),
      [false, false, false],
    );
    assert.deepEqual(
      records.map((record) => record.level),
      ["error", "error", "error"],
    );
  } finally {
    await app.stop();
  }
});

test("a typed error a plug throws keeps its identity, is a defect unless declared expected, and rolls the Unit of Work back", async () => {
  const find = reader<() => Promise<number>>();
  const save = writer<(value: number) => Promise<void>>();
  const events = publisher<number>();
  const refusal = PlugRefused("everything");
  const change = command<"reader" | "writer" | "publisher" | "rethrown" | "rewrapped">()({
    requirements: { find, save, events },
    run: async (source, ctx) => {
      if (source === "reader") {
        await ctx.find();
      } else if (source === "writer") {
        await ctx.save(1);
      } else if (source === "publisher") {
        await ctx.events.publishNow(1);
      } else {
        try {
          await ctx.find();
        } catch (caught) {
          // The same error rethrown keeps what it is; a new one made from it is the handler's own throw.
          throw source === "rethrown" ? caught : Misplaced("wrapped", { cause: caught });
        }
      }
      return success();
    },
  });
  const endpoint = expose({ tag: "plug.failures", handler: change });
  const outcomes: string[] = [];
  const database = unitOfWork();
  const { reports, records, start } = observed(
    [endpoint],
    [
      plug({ port: find, bind: () => () => Promise.reject(refusal) }),
      plug({ port: save, bind: () => () => Promise.reject(refusal) }),
      plug({
        port: events,
        bind: () => () => {
          throw refusal;
        },
      }),
      plug({ port: database, bind: () => recording(outcomes) }),
      unit({
        provides: defaultUnitOfWork,
        lifetime: "scoped",
        requirements: { database },
        factory: ({ database }) => database,
      }),
    ],
  );
  const app = await start();
  try {
    for (const source of ["reader", "writer", "publisher", "rethrown"] as const) {
      assert.equal(await rejection(app.resolve(endpoint)({ input: source })), refusal, source);
    }
    const rewrapped = await rejection(app.resolve(endpoint)({ input: "rewrapped" }));
    assert.ok(InternalFlowError.is(rewrapped));
    assert.ok(Misplaced.is(rewrapped.cause));
    assert.deepEqual(outcomes, ["rollback", "rollback", "rollback", "rollback", "rollback"]);
    // Undeclared, the plug's failure is infrastructure: reported as unexpected and logged at error with the error.
    assert.deepEqual(
      reports.map((report) => report.expected),
      [false, false, false, false, false],
    );
    assert.deepEqual(
      records.map((record) => [
        record.level,
        record.attributes.error === refusal || InternalFlowError.is(record.attributes.error),
      ]),
      Array.from({ length: 5 }, () => ["error", true]),
    );
  } finally {
    await app.stop();
  }
});

test("an instance a plug threw in one execution is not a plug failure when work throws it in another", async () => {
  const BUSY = PlugRefused("busy");
  const find = reader<() => Promise<number>>();
  const change = command<"plug" | "own">()({
    requirements: { find },
    run: async (source, ctx) => {
      if (source === "own") {
        throw BUSY;
      }
      await ctx.find();
      return success();
    },
  });
  const endpoint = expose({ tag: "reused.constant", handler: change });
  const { start } = observed([endpoint], [plug({ port: find, bind: () => () => Promise.reject(BUSY) })]);
  const app = await start();
  try {
    assert.equal(await rejection(app.resolve(endpoint)({ input: "plug" })), BUSY);
    const own = await rejection(app.resolve(endpoint)({ input: "own" }));
    assert.ok(InternalFlowError.is(own));
    assert.equal(own.cause, BUSY);
    assert.equal(await rejection(app.resolve(endpoint)({ input: "plug" })), BUSY);
  } finally {
    await app.stop();
  }
});

test("a writer the handler did not await still fails the command with the plug's own error, rolled back", async () => {
  const save = writer<(value: number) => Promise<void>>();
  const refusal = PlugRefused("late write");
  const change = command({
    requirements: { save },
    run: (_, ctx) => {
      // The handler ignores the write's outcome; the Unit of Work still settles it before it commits.
      ctx.save(1).catch(() => undefined);
      return success();
    },
  });
  const endpoint = expose({ tag: "unawaited.write", handler: change });
  const outcomes: string[] = [];
  const database = unitOfWork();
  const { start } = observed(
    [endpoint],
    [
      plug({ port: save, bind: () => () => Promise.reject(refusal) }),
      plug({ port: database, bind: () => recording(outcomes) }),
      unit({
        provides: defaultUnitOfWork,
        lifetime: "scoped",
        requirements: { database },
        factory: ({ database }) => database,
      }),
    ],
  );
  const app = await start();
  try {
    assert.equal(await rejection(app.resolve(endpoint)({ input: undefined })), refusal);
    assert.deepEqual(outcomes, ["rollback"]);
  } finally {
    await app.stop();
  }
});

test(
  "an unawaited write of a nested execution fails the root with the plug's own error, whether or not the nested one has ended",
  { timeout: 10_000 },
  async () => {
    for (const own of [true, false]) {
      for (const wait of [20, 0]) {
        const save = writer<(value: number) => Promise<void>>();
        const conflict = PlugConflict("late nested write");
        const nested = command({
          requirements: { save },
          run: async (_, ctx) => {
            ctx.save(1).catch(() => undefined);
            await new Promise((resolve) => setTimeout(resolve, wait));
            return success();
          },
        });
        const root = command({
          requirements: { nested },
          run: async (_, ctx) => {
            await ctx.nested(undefined, own ? { signal: new AbortController().signal } : {});
            return success();
          },
        });
        const endpoint = expose({ tag: "nested.unawaited", handler: root });
        const outcomes: string[] = [];
        const database = unitOfWork();
        const { start } = observed(
          [endpoint],
          [
            plug({
              port: save,
              bind: () => () => new Promise<void>((_, reject) => setTimeout(() => reject(conflict), 5)),
            }),
            plug({ port: database, bind: () => recording(outcomes) }),
            unit({
              provides: defaultUnitOfWork,
              lifetime: "scoped",
              requirements: { database },
              factory: ({ database }) => database,
            }),
          ],
        );
        const app = await start();
        try {
          assert.equal(
            await rejection(app.resolve(endpoint)({ input: undefined })),
            conflict,
            `own signal ${own}, nested waits ${wait} ms`,
          );
          assert.deepEqual(outcomes, ["rollback"]);
        } finally {
          await app.stop();
        }
      }
    }
  },
);

test("a staged publication a plug refuses fails after commit as a PostCommitError caused by that same error", async () => {
  const events = publisher<number>();
  const refusal = PlugRefused("send");
  const change = command({
    requirements: { events },
    run: async (_, ctx) => {
      await ctx.events.publish(1);
      return success();
    },
  });
  const endpoint = expose({ tag: "staged.send", handler: change });
  const outcomes: string[] = [];
  const database = unitOfWork();
  const { start } = observed(
    [endpoint],
    [
      plug({
        port: events,
        bind: () => () => {
          throw refusal;
        },
      }),
      plug({ port: database, bind: () => recording(outcomes) }),
      unit({
        provides: defaultUnitOfWork,
        lifetime: "scoped",
        requirements: { database },
        factory: ({ database }) => database,
      }),
    ],
  );
  const app = await start();
  try {
    const failed = await rejection(app.resolve(endpoint)({ input: undefined }));
    assert.ok(PostCommitError.is(failed));
    assert.equal(failed.cause, refusal);
    assert.deepEqual(outcomes, ["commit"]);
  } finally {
    await app.stop();
  }
});

test("a native subscription is a plug call: its typed error keeps its identity, any other throw is internal", async () => {
  const refusal = PlugRefused("subscribe");
  const plain = new Error("socket closed");
  const feed = topic<string, number>()({});
  for (const [thrown, expected] of [
    [refusal, refusal],
    [plain, undefined],
  ] as const) {
    const { start } = observed(
      [feed],
      [
        plug({
          port: feed,
          bind: () => ({
            subscribe: () => {
              throw thrown;
            },
            publish: () => undefined,
          }),
        }),
      ],
    );
    const app = await start();
    try {
      const failed = await rejection(app.resolve(feed).subscribe({ input: "roles" }));
      if (expected === undefined) {
        assert.ok(InternalFlowError.is(failed));
        assert.equal(failed.cause, plain);
      } else {
        assert.equal(failed, expected);
      }
    } finally {
      await app.stop();
    }
  }
});

test("a nested execution's plug failure keeps its identity when its caller rethrows it, with a signal of its own or not", async () => {
  const find = reader<() => Promise<number>>();
  const refusal = PlugRefused("nested");
  const inner = command({
    requirements: { find },
    run: async (_, ctx) => {
      await ctx.find();
      return success();
    },
  });
  const outer = listener<"shared" | "own">()({
    tag: "nested.rethrow",
    requirements: { inner },
    run: async (mode, ctx) => {
      const result = await ctx.inner(undefined, mode === "own" ? { signal: ctx.signal } : {});
      if (result.isError) {
        throw result.error;
      }
      return success();
    },
  });
  const { start } = observed([outer], [inner, plug({ port: find, bind: () => () => Promise.reject(refusal) })]);
  const app = await start();
  try {
    for (const mode of ["shared", "own"] as const) {
      assert.equal(await rejection(app.resolve(outer)({ input: mode })), refusal, mode);
    }
  } finally {
    await app.stop();
  }
});

test("a guard's and a listener's own port calls keep a plug's typed failure", async () => {
  const find = reader<() => Promise<number>>();
  const refusal = PlugRefused("port call");
  const checking = guard({
    requirements: { find },
    run: async (_, ctx) => {
      await ctx.find();
      return success();
    },
  });
  const guarded = expose({
    tag: "guard.port",
    handler: command({ run: () => success() }),
    guards: { checking },
  });
  const audit = listener<string>()({
    tag: "listener.port",
    requirements: { find },
    run: async (_, ctx) => {
      await ctx.find();
      return success();
    },
  });
  const { reports, start } = observed(
    [guarded, audit],
    [checking, plug({ port: find, bind: () => () => Promise.reject(refusal) })],
  );
  const app = await start();
  try {
    assert.equal(await rejection(app.resolve(guarded)({ input: undefined })), refusal);
    assert.equal(await rejection(app.resolve(audit)({ input: "x" })), refusal);
    assert.deepEqual(
      reports.map((report) => report.expected),
      [false, false],
    );
  } finally {
    await app.stop();
  }
});

test("a typed error a plug throws is expected when its factory declares it, and only then is it no defect", async () => {
  const find = reader<() => Promise<number>>();
  const conflict = PlugConflict("roles");
  const undeclared = PlugRefused("roles");
  let thrown: Error = conflict;
  const audit = listener<string>()({
    tag: "declared.expected",
    requirements: { find },
    run: async (_, ctx) => {
      await ctx.find();
      return success();
    },
  });
  const { reports, records, start } = observed(
    [audit],
    [plug({ port: find, bind: () => () => Promise.reject(thrown) })],
  );
  const app = await start();
  try {
    assert.equal(await rejection(app.resolve(audit)({ input: "x" })), conflict);
    thrown = undeclared;
    assert.equal(await rejection(app.resolve(audit)({ input: "x" })), undeclared);
    assert.deepEqual(
      reports.map((report) => report.expected),
      [true, false],
    );
    assert.deepEqual(
      records.map((record) => [record.level, "error" in record.attributes]),
      [
        ["warn", false],
        ["error", true],
      ],
    );
  } finally {
    await app.stop();
  }
});

test("a transactional publication's send keeps a plug's typed failure and rolls the Unit of Work back", async () => {
  const stored = publisher<string>();
  const refusal = PlugRefused("outbox");
  const change = command({
    requirements: { stored },
    run: async (_, ctx) => {
      await ctx.stored.publish("a");
      return success();
    },
  });
  const endpoint = expose({ tag: "transactional.send", handler: change });
  const outcomes: string[] = [];
  const database = unitOfWork();
  const { start } = observed(
    [endpoint],
    [
      plug({
        port: stored,
        bind: () =>
          transactional(() => {
            throw refusal;
          }),
      }),
      plug({ port: database, bind: () => recording(outcomes) }),
      unit({
        provides: defaultUnitOfWork,
        lifetime: "scoped",
        requirements: { database },
        factory: ({ database }) => database,
      }),
    ],
  );
  const app = await start();
  try {
    assert.equal(await rejection(app.resolve(endpoint)({ input: undefined })), refusal);
    assert.deepEqual(outcomes, ["rollback"]);
  } finally {
    await app.stop();
  }
});

test("a beforeCommit hook's port call that a plug fails vetoes the commit as a UnitOfWorkError caused by that error", async () => {
  const find = reader<() => Promise<number>>();
  const refusal = PlugRefused("hook port");
  const checking = hook<UowActive>()({
    requirements: { find },
    run: async (_, ctx) => {
      await ctx.find();
      return success();
    },
  });
  const change = command({ run: () => success() });
  const endpoint = expose({ tag: "hook.port", handler: change });
  const outcomes: string[] = [];
  const database = unitOfWork({ hooks: { beforeCommit: [checking] } });
  const { start } = observed(
    [endpoint],
    [
      checking,
      plug({ port: find, bind: () => () => Promise.reject(refusal) }),
      plug({ port: database, bind: () => recording(outcomes) }),
      unit({
        provides: defaultUnitOfWork,
        lifetime: "scoped",
        requirements: { database },
        factory: ({ database }) => database,
      }),
    ],
  );
  const app = await start();
  try {
    const failed = await rejection(app.resolve(endpoint)({ input: undefined }));
    assert.ok(UnitOfWorkError.is(failed), String(failed));
    assert.equal(failed.cause, refusal);
    assert.deepEqual(outcomes, ["rollback"]);
  } finally {
    await app.stop();
  }
});

test("a guard called with a signal of its own still shares its plug's typed failure with the caller that rethrows it", async () => {
  const find = reader<() => Promise<number>>();
  const refusal = PlugRefused("guard with its own signal");
  const checking = guard({
    requirements: { find },
    run: async (_, ctx) => {
      await ctx.find();
      return success();
    },
  });
  const audit = listener<"shared" | "own">()({
    tag: "guard.own.signal",
    requirements: { checking },
    run: async (mode, ctx) => {
      const result = await ctx.checking(undefined, mode === "own" ? { signal: new AbortController().signal } : {});
      if (result.isError) {
        throw result.error;
      }
      return success();
    },
  });
  const { start } = observed([audit], [checking, plug({ port: find, bind: () => () => Promise.reject(refusal) })]);
  const app = await start();
  try {
    for (const mode of ["shared", "own"] as const) {
      assert.equal(await rejection(app.resolve(audit)({ input: mode })), refusal, mode);
    }
  } finally {
    await app.stop();
  }
});

test("an instance a plug threw in one execution is still an authored failure in another, whichever comes first", async () => {
  const BUSY = PlugRefused("busy");
  const find = reader<() => Promise<number>>();
  const audit = listener<"plug" | "authored">()({
    tag: "shared.instance",
    requirements: { find },
    run: async (source, ctx) => {
      if (source === "plug") {
        await ctx.find();
      }
      return failure(BUSY);
    },
  });
  for (const order of [
    ["plug", "authored"],
    ["authored", "plug"],
  ] as const) {
    const { reports, records, start } = observed(
      [audit],
      [plug({ port: find, bind: () => () => Promise.reject(BUSY) })],
    );
    const app = await start();
    try {
      for (const source of order) {
        assert.equal(await rejection(app.resolve(audit)({ input: source })), BUSY, source);
      }
      // The plug's failure is a defect, the authored one is expected, and neither takes the other's classification.
      assert.deepEqual(
        reports.map((report) => report.expected),
        order.map((source) => source === "authored"),
        order.join(" then "),
      );
      assert.deepEqual(
        records.map((record) => record.level),
        order.map((source) => (source === "authored" ? "warn" : "error")),
        order.join(" then "),
      );
    } finally {
      await app.stop();
    }
  }
});

test("a guard's, a hook's and a Unit of Work's own records classify a plug's failure by its factory's declaration", async () => {
  const find = reader<() => Promise<number>>();
  const save = writer<(value: number) => Promise<void>>();
  const checking = guard({
    requirements: { find },
    run: async (_, ctx) => {
      await ctx.find();
      return success();
    },
  });
  const verifying = hook<UowActive>()({
    requirements: { find },
    run: async (_, ctx) => {
      await ctx.find();
      return success();
    },
  });
  const byGuard = expose({ tag: "log.guard", handler: command({ run: () => success() }), guards: { checking } });
  const byUnitOfWork = expose({
    tag: "log.uow",
    handler: command({
      requirements: { save },
      run: async (_, ctx) => {
        await ctx.save(1);
        return success();
      },
    }),
  });
  const byHook = expose({ tag: "log.hook", handler: command({ run: () => success() }) });
  for (const [thrown, level] of [
    [PlugRefused("undeclared"), "error"],
    [PlugConflict("declared"), "warn"],
  ] as const) {
    const database = unitOfWork({ hooks: { beforeCommit: [verifying] } });
    const { records, start } = observed(
      [byGuard, byUnitOfWork, byHook],
      [
        checking,
        verifying,
        plug({ port: find, bind: () => () => Promise.reject(thrown) }),
        plug({ port: save, bind: () => () => Promise.reject(thrown) }),
        plug({ port: database, bind: () => recording([]) }),
        unit({
          provides: defaultUnitOfWork,
          lifetime: "scoped",
          requirements: { database },
          factory: ({ database }) => database,
        }),
      ],
      { LOG_LEVEL_GUARD: "info", LOG_LEVEL_HOOK: "info", LOG_LEVEL_UNIT_OF_WORK: "info" },
    );
    const app = await start();
    try {
      const written = level === "error" ? "error" : "no error";
      const failures = async (invoke: () => Promise<unknown>, kind: string) => {
        records.length = 0;
        await rejection(invoke());
        return records
          .filter((record) => record.attributes.kind === kind && record.message.endsWith("failed"))
          .map((record) => [record.level, record.attributes.error === undefined ? "no error" : "error"]);
      };
      assert.deepEqual(
        await failures(() => app.resolve(byGuard)({ input: undefined }), "guard"),
        [[level, written]],
        `guard, ${level}`,
      );
      assert.deepEqual(
        await failures(() => app.resolve(byUnitOfWork)({ input: undefined }), "unit-of-work"),
        [[level, written]],
        `unit of work, ${level}`,
      );
      assert.deepEqual(
        await failures(() => app.resolve(byHook)({ input: undefined }), "hook"),
        [[level, written]],
        `hook, ${level}`,
      );
    } finally {
      await app.stop();
    }
  }
});

test("one caller signal reused by direct guard calls never makes a plug's earlier failure the guard's own throw", async () => {
  const BUSY = PlugRefused("busy");
  const find = reader<() => Promise<number>>();
  let calling: "own" | "plug" = "own";
  const checking = guard({
    requirements: { find },
    run: async (_, ctx) => {
      if (calling === "plug") {
        await ctx.find();
      }
      throw BUSY;
    },
  });
  const app = await runApplication(
    defineApplication({
      modules: [
        composeModule({
          providers: [checking, plug({ port: find, bind: () => () => Promise.reject(BUSY) })].map((source) => ({
            source,
          })),
        }),
      ],
    }),
  );
  try {
    const caller = new AbortController();
    const check = () => app.withScope((scope) => scope.resolve(checking)(undefined, { signal: caller.signal }));
    const outcomes = [];
    for (const mode of ["own", "plug", "own"] as const) {
      calling = mode;
      outcomes.push(await check());
    }
    assert.deepEqual(
      outcomes.map((outcome) => outcome.isError && (InternalFlowError.is(outcome.error) ? "internal" : "kept")),
      ["internal", "kept", "internal"],
    );
  } finally {
    await app.stop();
  }
});

test("a hook called by a listener passes the plug's typed failure on to the listener that rethrows it", async () => {
  const find = reader<() => Promise<number>>();
  const refusal = PlugRefused("hook called by a listener");
  const verifying = hook<UowActive>()({
    requirements: { find },
    run: async (_, ctx) => {
      await ctx.find();
      return success();
    },
  });
  const audit = listener<string>()({
    tag: "hook.called",
    requirements: { verifying },
    run: async (_, ctx) => {
      const result = await ctx.verifying(
        { status: "active", mode: "read-write" },
        { signal: ctx.signal, actor: ctx.actor },
      );
      if (result.isError) {
        throw result.error;
      }
      return success();
    },
  });
  const { reports, start } = observed(
    [audit],
    [verifying, plug({ port: find, bind: () => () => Promise.reject(refusal) })],
  );
  const app = await start();
  try {
    assert.equal(await rejection(app.resolve(audit)({ input: "x" })), refusal);
    assert.deepEqual(
      reports.map((report) => report.expected),
      [false],
    );
  } finally {
    await app.stop();
  }
});

test("a hook called directly reads the caller's own signal as its ctx.signal", async () => {
  let seen: AbortSignal | undefined;
  const verifying = hook<UowActive>()({
    run: (_, ctx) => {
      seen = ctx.signal;
      return success();
    },
  });
  const app = await runApplication(
    defineApplication({ modules: [composeModule({ providers: [verifying].map((source) => ({ source })) })] }),
  );
  try {
    const caller = new AbortController();
    await app.withScope((scope) =>
      scope.resolve(verifying)({ status: "active", mode: "read-write" }, { signal: caller.signal, actor: undefined }),
    );
    assert.equal(seen, caller.signal);
    assert.deepEqual(getEventListeners(caller.signal, "abort"), []);
  } finally {
    await app.stop();
  }
});

test(
  "a hook a handler calls with another signal follows both, and leaves no listener on the one it was given",
  { timeout: 5000 },
  async () => {
    const given = new AbortController();
    const entered = Promise.withResolvers<void>();
    let reason: unknown;
    const verifying = hook<UowActive>()({
      run: async (_, ctx) => {
        entered.resolve();
        await new Promise((resolve) => ctx.signal.addEventListener("abort", resolve, { once: true }));
        reason = ctx.signal.reason;
        return success();
      },
    });
    const audit = listener<string>()({
      tag: "hook.cancelled",
      requirements: { verifying },
      run: async (_, ctx) => {
        await ctx.verifying({ status: "active", mode: "read-write" }, { signal: given.signal, actor: ctx.actor });
        return success();
      },
    });
    const { start } = observed([audit], [verifying]);
    const app = await start();
    try {
      const request = new AbortController();
      const pending = app.resolve(audit)({ input: "x", signal: request.signal });
      await entered.promise;
      const cancellation = new Error("the request was cancelled");
      request.abort(cancellation);
      await pending;
      assert.equal(reason, cancellation, "The hook was cancelled with the execution's request, for its reason.");
      assert.equal(given.signal.aborted, false);
      assert.deepEqual(getEventListeners(given.signal, "abort"), []);
    } finally {
      await app.stop();
    }
  },
);

test("one caller signal reused by direct hook calls never makes a plug's earlier failure the hook's own throw", async () => {
  const BUSY = PlugRefused("busy");
  const find = reader<() => Promise<number>>();
  let calling: "own" | "plug" = "plug";
  const verifying = hook<UowActive>()({
    requirements: { find },
    run: async (_, ctx) => {
      if (calling === "plug") {
        await ctx.find();
      }
      throw BUSY;
    },
  });
  const app = await runApplication(
    defineApplication({
      modules: [
        composeModule({
          providers: [verifying, plug({ port: find, bind: () => () => Promise.reject(BUSY) })].map((source) => ({
            source,
          })),
        }),
      ],
    }),
  );
  try {
    const caller = new AbortController();
    const outcomes = [];
    for (const mode of ["plug", "own"] as const) {
      calling = mode;
      outcomes.push(
        await app.withScope((scope) =>
          scope.resolve(verifying)(
            { status: "active", mode: "read-write" },
            { signal: caller.signal, actor: undefined },
          ),
        ),
      );
    }
    assert.deepEqual(
      outcomes.map((outcome) => outcome.isError && (InternalFlowError.is(outcome.error) ? "internal" : "kept")),
      ["kept", "internal"],
    );
  } finally {
    await app.stop();
  }
});

test("a guard or a hook called with a signal that is none returns an internal failure instead of rejecting", async () => {
  const notSignal = { aborted: false } as AbortSignal;
  const checking = guard({ requirements: {}, run: () => success() });
  const verifying = hook<UowActive>()({ run: () => success() });
  const app = await runApplication(
    defineApplication({
      modules: [composeModule({ providers: [checking, verifying].map((source) => ({ source })) })],
    }),
  );
  try {
    const guarded = await app.withScope((scope) => scope.resolve(checking)(undefined, { signal: notSignal }));
    assert.ok(guarded.isError && InternalFlowError.is(guarded.error));
    const hooked = await app.withScope((scope) =>
      scope.resolve(verifying)({ status: "active", mode: "read-write" }, { signal: notSignal, actor: undefined }),
    );
    assert.ok(hooked.isError && InternalFlowError.is(hooked.error));
  } finally {
    await app.stop();
  }
});

test("a check that refuses a caller's signal inside an execution leaves no listener on the execution's signal", async () => {
  const notSignal = { aborted: false } as AbortSignal;
  const outcomes: boolean[] = [];
  const attached: number[] = [];
  const checking = guard({ requirements: {}, run: () => success() });
  const audit = listener<string>()({
    tag: "refused.signal",
    requirements: { checking },
    run: async (_, ctx) => {
      const before = getEventListeners(ctx.signal, "abort").length;
      const result = await ctx.checking(undefined, { signal: notSignal });
      outcomes.push(result.isError && InternalFlowError.is(result.error));
      attached.push(getEventListeners(ctx.signal, "abort").length - before);
      return success();
    },
  });
  const { start } = observed([audit], [checking]);
  const app = await start();
  try {
    await app.resolve(audit)({ input: "x" });
    assert.deepEqual(outcomes, [true]);
    assert.deepEqual(attached, [0]);
  } finally {
    await app.stop();
  }
});

test("a publication outside any execution is logged by the same rule, and its caller, when not cancelled, receives the plug's own error", async () => {
  const events = publisher<number>();
  const raw = new Error("broker down");
  const conflict = PlugConflict("outside an execution");
  let thrown: Error = conflict;
  const { records, start } = observed(
    [],
    [
      plug({
        port: events,
        bind: () => () => {
          throw thrown;
        },
      }),
    ],
    { LOG_LEVEL_PUBLISH: "warn" },
  );
  const app = await start();
  try {
    for (const failure of [conflict, raw]) {
      thrown = failure;
      await assert.rejects(
        app.withScope((scope) => scope.resolve(events).publish(1)),
        (caught: unknown) => caught === failure,
      );
    }
    const published = records.filter((record) => record.attributes.kind === "publish");
    assert.deepEqual(
      published.map((record) => [record.level, record.attributes.errorType, "error" in record.attributes]),
      [
        ["warn", "PlugConflict", false],
        ["error", "InternalFlowError", true],
      ],
    );
  } finally {
    await app.stop();
  }
});

test(
  "a publication outside any execution whose caller cancels during the send fails with that cancellation",
  { timeout: 5000 },
  async () => {
    const events = publisher<number>();
    const caller = new AbortController();
    const cancelled = new Error("caller cancelled");
    const { records, start } = observed(
      [],
      [
        plug({
          port: events,
          bind: () => () => {
            caller.abort(cancelled);
            throw new Error("broker down");
          },
        }),
      ],
      { LOG_LEVEL_PUBLISH: "warn" },
    );
    const app = await start();
    try {
      await assert.rejects(
        app.withScope((scope) => scope.resolve(events).publish(1, { signal: caller.signal })),
        (error: unknown) => error === cancelled,
      );
      const published = records.filter((record) => record.attributes.kind === "publish");
      assert.deepEqual(
        published.map((record) => [
          record.level,
          record.message,
          record.attributes.errorType,
          "error" in record.attributes,
        ]),
        [["warn", "publish failed", "InputCancelledError", false]],
      );
    } finally {
      await app.stop();
    }
  },
);
