import { command, guard, hook, InputCancelledError, InternalFlowError, listener, unitOfWork } from "../src/index.ts";
import type { UowCommitted, UowCompleted, UowRolledBack } from "../src/index.ts";
import { createGuardExecutor } from "../src/internal/guard-execution.ts";
import type {} from "../src/wire.ts";
import { error, failure, reader, success } from "@openknot-ts/behavior";
import { composeModule, defineApplication, override, plug, runApplication, unit } from "@openknot-ts/wire";
import assert from "node:assert/strict";
import { getEventListeners } from "node:events";
import { test } from "node:test";

test("an already aborted direct call skips a guard but runs a hook with the caller's actor and signal", async () => {
  const actor = { userId: "caller" };
  const seen: { kind: string; signal: AbortSignal; actor: unknown }[] = [];
  const gate = guard({
    run: (_, ctx) => {
      seen.push({ kind: "guard", signal: ctx.signal, actor: ctx.actor });
      return success();
    },
  });
  const task = hook()({
    run: (_, ctx) => {
      seen.push({ kind: "hook", signal: ctx.signal, actor: ctx.actor });
      return success();
    },
  });
  const controller = new AbortController();
  controller.abort();
  const app = await runApplication(defineApplication({ modules: [composeModule({ providers: { gate, task } })] }), {
    stopOn: [],
  });
  try {
    await app.withScope(async (scope) => {
      const guarded = await scope.resolve(gate)(undefined, { signal: controller.signal });
      const hooked = await scope.resolve(task)(undefined, { signal: controller.signal, actor });
      assert.ok(guarded.isError && InputCancelledError.is(guarded.error));
      assert.equal(hooked.isError, false);
    });
    assert.deepEqual(seen, [{ kind: "hook", signal: controller.signal, actor }]);
  } finally {
    await app.stop();
  }
});

test("guard without an environment preserves abort reason and owns its fallback signal", async () => {
  const seen: AbortSignal[] = [];
  const gate = guard({
    run: (_, ctx) => {
      seen.push(ctx.signal);
      return success();
    },
  });
  const invoke = createGuardExecutor(gate, {});
  const aborted = new AbortController();
  const reason = new Error("cancelled before guard");
  aborted.abort(reason);
  const stopped = await invoke(undefined, { signal: aborted.signal });
  assert.ok(stopped.isError && InputCancelledError.is(stopped.error));
  assert.equal(stopped.error.cause, reason);
  assert.equal(seen.length, 0);
  const completed = await invoke(undefined);
  assert.equal(completed.isError, false);
  assert.equal(seen.length, 1);
  assert.equal(seen[0]!.aborted, true);
});

test("guard and hook direct calls keep visible signals, frozen context, precedence and release signal listeners", async () => {
  const dependency = unit({ factory: () => "dependency" });
  const seen: {
    kind: string;
    keys: string[];
    frozen: boolean;
    signal: AbortSignal;
    actor: unknown;
    dependency: unknown;
    extra?: unknown;
  }[] = [];
  const gate = guard({
    requirements: { dependency },
    run: (_, ctx) => {
      seen.push({
        kind: "guard",
        keys: Object.keys(ctx).sort(),
        frozen: Object.isFrozen(ctx),
        signal: ctx.signal,
        actor: ctx.actor,
        dependency: ctx.dependency,
      });
      return success();
    },
  });
  const task = hook()({
    requirements: { dependency },
    run: (_, ctx) => {
      seen.push({
        kind: "hook",
        keys: Object.keys(ctx).sort(),
        frozen: Object.isFrozen(ctx),
        signal: ctx.signal,
        actor: ctx.actor,
        dependency: ctx.dependency,
        extra: Reflect.get(ctx, "extra"),
      });
      return success();
    },
  });
  const actor = { userId: "caller" };
  const controller = new AbortController();
  const before = getEventListeners(controller.signal, "abort").length;
  const app = await runApplication(
    defineApplication({ modules: [composeModule({ providers: { gate, task, dependency } })] }),
    { stopOn: [] },
  );
  try {
    await app.withScope(async (scope) => {
      assert.equal((await scope.resolve(gate)(undefined, { signal: controller.signal })).isError, false);
      assert.equal(
        (
          await scope.resolve(task)(undefined, {
            signal: controller.signal,
            actor,
            dependency: "caller",
            extra: 42,
          } as never)
        ).isError,
        false,
      );
    });
    assert.deepEqual(seen, [
      {
        kind: "guard",
        keys: ["actor", "dependency", "signal"],
        frozen: true,
        signal: controller.signal,
        actor: undefined,
        dependency: "dependency",
      },
      {
        kind: "hook",
        keys: ["actor", "dependency", "extra", "signal"],
        frozen: true,
        signal: controller.signal,
        actor,
        dependency: "caller",
        extra: 42,
      },
    ]);
    assert.equal(getEventListeners(controller.signal, "abort").length, before);
  } finally {
    await app.stop();
  }
});

test("guard and hook classify throws and malformed outcomes while preserving authored failures", async () => {
  const Refused = error("CheckRefused");
  const refusal = Refused("no");
  const defect = new Error("broken");
  for (const mode of ["throw", "reject", "failure", "success", "value", "non-outcome"] as const) {
    const run = () => {
      if (mode === "throw") {
        throw defect;
      }
      if (mode === "reject") {
        return Promise.reject(defect);
      }
      if (mode === "failure") {
        return failure(refusal);
      }
      if (mode === "success") {
        return success();
      }
      if (mode === "value") {
        return success(1) as never;
      }
      return 1 as never;
    };
    const gate = guard({ requirements: {}, run });
    const task = hook()({ requirements: {}, run });
    const app = await runApplication(defineApplication({ modules: [composeModule({ providers: { gate, task } })] }), {
      stopOn: [],
    });
    try {
      await app.withScope(async (scope) => {
        for (const result of [
          await scope.resolve(gate)(),
          await scope.resolve(task)(undefined, { signal: new AbortController().signal, actor: undefined }),
        ]) {
          if (mode === "success") {
            assert.equal(result.isError, false);
          } else if (mode === "failure") {
            assert.ok(result.isError);
            assert.equal(result.error, refusal);
          } else {
            assert.ok(result.isError && InternalFlowError.is(result.error));
            if (mode === "throw" || mode === "reject") {
              assert.equal(result.error.cause, defect);
            } else {
              assert.ok(result.error.cause instanceof TypeError);
            }
          }
        }
      });
    } finally {
      await app.stop();
    }
  }
});

test("invalid guard or hook signals yield failures instead of rejecting", async () => {
  const gate = guard({ run: () => success() });
  const task = hook()({ run: () => success() });
  const app = await runApplication(defineApplication({ modules: [composeModule({ providers: { gate, task } })] }), {
    stopOn: [],
  });
  try {
    await app.withScope(async (scope) => {
      const guarded = await scope.resolve(gate)(undefined, { signal: 17 as never });
      const hooked = await scope.resolve(task)(undefined, { signal: 17 as never, actor: undefined });
      for (const result of [guarded, hooked]) {
        assert.ok(result.isError && InternalFlowError.is(result.error));
        assert.ok(result.error.cause instanceof TypeError);
      }
    });
  } finally {
    await app.stop();
  }
});

test("guard and hook reject a non-void success with their own validation message", async () => {
  const gate = guard({ run: () => success(1) as never });
  const task = hook()({ run: () => success(1) as never });
  const app = await runApplication(defineApplication({ modules: [composeModule({ providers: { gate, task } })] }), {
    stopOn: [],
  });
  try {
    await app.withScope(async (scope) => {
      const g = await scope.resolve(gate)();
      const h = await scope.resolve(task)(undefined, { signal: new AbortController().signal, actor: undefined });
      assert.ok(g.isError && InternalFlowError.is(g.error) && g.error.cause instanceof TypeError);
      assert.ok(h.isError && InternalFlowError.is(h.error) && h.error.cause instanceof TypeError);
      assert.equal(g.error.cause.message, "Guard run() must return an Outcome with a void success");
      assert.equal(h.error.cause.message, "Hook run() must return a void Outcome");
    });
  } finally {
    await app.stop();
  }
});

test("a hook with its own signal passes its plug failure to its listener caller", async () => {
  const Refused = error("OwnSignalRefused");
  const refusal = Refused();
  const read = reader<() => Promise<void>>();
  const task = hook()({
    requirements: { read },
    run: async (_, ctx) => {
      await ctx.read();
      return success();
    },
  });
  const input = listener({
    requirements: { task },
    run: async (_, ctx) => {
      const result = await ctx.task(undefined, { signal: new AbortController().signal, actor: ctx.actor });
      if (result.isError) {
        throw result.error;
      }
      return success();
    },
  });
  const source = plug({
    port: read,
    bind: () => async () => {
      throw refusal;
    },
  });
  const app = await runApplication(
    defineApplication({ modules: [composeModule({ providers: { input, task, source } })] }),
    { stopOn: [] },
  );
  try {
    await assert.rejects(app.resolve(input)({}), (error) => error === refusal);
  } finally {
    await app.stop();
  }
});

test("guard and hook retain a successful outcome when their signal aborts during run", async () => {
  for (const kind of ["guard", "hook"] as const) {
    const caller = new AbortController();
    const reason = new Error("cancelled during check");
    let visible: AbortSignal | undefined;
    const run = (_: unknown, ctx: { readonly signal: AbortSignal }) => {
      visible = ctx.signal;
      caller.abort(reason);
      return success();
    };
    const gate = guard({ requirements: {}, run });
    const task = hook()({ requirements: {}, run });
    const app = await runApplication(defineApplication({ modules: [composeModule({ providers: { gate, task } })] }), {
      stopOn: [],
    });
    try {
      const result = await app.withScope((scope) =>
        kind === "guard"
          ? scope.resolve(gate)(undefined, { signal: caller.signal })
          : scope.resolve(task)(undefined, { signal: caller.signal, actor: undefined }),
      );
      assert.equal(result.isError, false, kind);
      assert.equal(visible, caller.signal, kind);
      assert.equal(visible?.reason, reason, kind);
    } finally {
      await app.stop();
    }
  }
});

test("guard and hook without supplied signals see a finished owned lifetime", async () => {
  const signals: AbortSignal[] = [];
  const gate = guard({
    run: (_, ctx) => {
      signals.push(ctx.signal);
      return success();
    },
  });
  const task = hook()({
    run: (_, ctx) => {
      signals.push(ctx.signal);
      return success();
    },
  });
  const app = await runApplication(defineApplication({ modules: [composeModule({ providers: { gate, task } })] }), {
    stopOn: [],
  });
  try {
    await app.withScope(async (scope) => {
      assert.equal((await scope.resolve(gate)()).isError, false);
      assert.equal((await scope.resolve(task)(undefined, { actor: undefined } as never)).isError, false);
    });
    assert.equal(signals.length, 2);
    assert.ok(signals.every((signal) => signal.aborted));
  } finally {
    await app.stop();
  }
});

test("settling hooks retain a live signal and actor after caller cancellation", async () => {
  const Refused = error("SettlingRefused");
  for (const mode of ["commit", "rollback"] as const) {
    const caller = new AbortController();
    const actor = { userId: "caller" };
    const seen: string[] = [];
    const after = hook<UowCommitted>()({
      run: (_, ctx) => {
        caller.abort();
        seen.push(`commit:${ctx.signal.aborted}:${ctx.actor === actor}`);
        return success();
      },
    });
    const rollback = hook<UowRolledBack>()({
      run: (_, ctx) => {
        caller.abort();
        seen.push(`rollback:${ctx.signal.aborted}:${ctx.actor === actor}`);
        return success();
      },
    });
    const completed = hook<UowCompleted>()({
      run: (_, ctx) => {
        seen.push(`completion:${ctx.signal.aborted}:${ctx.actor === actor}`);
        return success();
      },
    });
    const database = unitOfWork({
      hooks: { afterCommit: [after], afterRollback: [rollback], afterCompletion: [completed] },
    });
    const change = command({ unitOfWork: database, run: () => (mode === "commit" ? success() : failure(Refused())) });
    const driver = plug({ port: database, bind: () => ({ transaction: (work) => work() }) });
    const app = await runApplication(
      defineApplication({ modules: [composeModule({ providers: { change, driver } })] }),
      { stopOn: [] },
    );
    try {
      const result = await app.withScope((scope) => scope.resolve(change)(undefined, { signal: caller.signal, actor }));
      assert.equal(result.isError, mode === "rollback");
      assert.deepEqual(seen, [`${mode}:false:true`, "completion:false:true"]);
    } finally {
      await app.stop();
    }
  }
});

test("overridden guard and hook remain the final resolved implementations", async () => {
  const gate = guard({
    run: () => {
      throw new Error("original guard");
    },
  });
  const task = hook()({
    run: () => {
      throw new Error("original hook");
    },
  });
  const fakeGuard = async () => success();
  const fakeHook = async () => success();
  const app = await runApplication(defineApplication({ modules: [composeModule({ providers: { gate, task } })] }), {
    overrides: [override(gate, fakeGuard), override(task, fakeHook)],
    stopOn: [],
  });
  try {
    await app.withScope(async (scope) => {
      assert.equal(scope.resolve(gate), fakeGuard);
      assert.equal(scope.resolve(task), fakeHook);
      assert.equal((await scope.resolve(gate)()).isError, false);
      assert.equal(
        (await scope.resolve(task)(undefined, { signal: new AbortController().signal, actor: undefined })).isError,
        false,
      );
    });
  } finally {
    await app.stop();
  }
});
