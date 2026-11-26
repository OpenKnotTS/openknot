import { InputCancelledError, InternalFlowError, PostCommitError, UnitOfWorkError, upserted } from "../src/index.ts";
import type { UnitOfWorkEffect, UnitOfWorkImplementation } from "../src/index.ts";
import type { ExecutionState } from "../src/internal/execution-context.ts";
import { isDefect } from "../src/internal/safety.ts";
import { createUnitOfWorkExecutor } from "../src/internal/uow-runtime.ts";
import type { Hooks } from "./fixtures/uow-executor.ts";
import {
  collect,
  entering,
  frameOf,
  hook,
  listening,
  native,
  reference,
  role,
  start,
  writer,
} from "./fixtures/uow-executor.ts";
import { error, failure, success } from "@openknot-ts/behavior";
import assert from "node:assert/strict";
import { test } from "node:test";

/**
 * The Unit of Work executor is driven directly here, as Flow's handlers, guards, hooks and publications drive it: what
 * it reads from async context, what it tells commit listeners and when, and what it sends after a commit.
 */

const Refused = error("Refused");

test("the executor keeps its members: getters stay getters and the rest are the same functions on every read", () => {
  const uow = createUnitOfWorkExecutor();
  const kinds = Object.fromEntries(
    Reflect.ownKeys(uow)
      .map((key) => {
        const descriptor = Object.getOwnPropertyDescriptor(uow, key)!;
        return [String(key), "get" in descriptor ? "getter" : typeof descriptor.value] as const;
      })
      .sort(([left], [right]) => left.localeCompare(right)),
  );
  assert.deepEqual(kinds, {
    activeSignal: "getter",
    afterCompletion: "function",
    commitContext: "getter",
    defers: "function",
    enter: "function",
    executionSignal: "getter",
    fail: "function",
    frame: "getter",
    logs: "undefined",
    plugged: "object",
    propagation: "getter",
    publish: "function",
    run: "function",
    settling: "getter",
    subscribe: "function",
    touched: "function",
    tracing: "undefined",
    transaction: "function",
    withExecution: "function",
    wrote: "function",
    write: "function",
  });
  assert.equal(uow.run, uow.run);
  assert.notEqual(uow.run, createUnitOfWorkExecutor().run);
});

test("enter starts an execution of its own: nothing of the work or execution around it is visible inside", async () => {
  const uow = createUnitOfWorkExecutor();
  const outer = new AbortController();
  const inner = new AbortController();
  const propagation = { traceparent: "inner" };
  const frame = frameOf();
  const seen: Record<string, unknown>[] = [];
  const result = await start(
    uow,
    async () => {
      const read = () => ({
        frame: uow.frame,
        active: uow.activeSignal,
        execution: uow.executionSignal,
        propagation: uow.propagation,
        settling: uow.settling,
        defers: uow.defers(false),
      });
      seen.push(read());
      seen.push(uow.enter(frameOf(), undefined, read));
      seen.push(uow.enter(frame, { signal: inner.signal, actor: "a", propagation }, read));
      return success();
    },
    { signal: outer.signal },
  );
  assert.equal(result.isError, false);
  assert.equal(seen[0]!.active, outer.signal);
  assert.equal(seen[0]!.defers, true);
  assert.deepEqual(
    { ...seen[1], frame: typeof seen[1]!.frame },
    {
      frame: "object",
      active: undefined,
      execution: undefined,
      propagation: undefined,
      settling: false,
      defers: false,
    },
  );
  assert.deepEqual(seen[2], {
    frame,
    active: undefined,
    execution: inner.signal,
    propagation,
    settling: false,
    defers: false,
  });
  assert.equal(uow.frame, undefined);
  assert.equal(uow.executionSignal, undefined);
});

test("withExecution reuses its caller's context only when frame, signal, actor and propagation are all the same", () => {
  const uow = createUnitOfWorkExecutor();
  const signal = new AbortController().signal;
  const propagation = { traceparent: "one" };
  const frame = frameOf();
  const state: ExecutionState = { signal, actor: "alice", propagation };

  uow.enter(frame, state, () => {
    const same = entering(() =>
      uow.withExecution({ ...state }, () => ({ frame: uow.frame, signal: uow.executionSignal })),
    );
    assert.equal(same.entered, 0);
    assert.deepEqual(same.value, { frame, signal });
    const entered = entering(() => uow.withExecution({ ...state }, () => uow.frame, frame));
    assert.equal(entered.entered, 0);
    assert.equal(entered.value, frame);

    const other = new AbortController().signal;
    const elsewhere = frameOf();
    for (const [name, changed, entering_] of [
      ["signal", { ...state, signal: other }, undefined],
      ["actor", { ...state, actor: "bob" }, undefined],
      ["propagation", { ...state, propagation: { traceparent: "two" } }, undefined],
      ["frame", { ...state }, elsewhere],
    ] as const) {
      const run = entering(() =>
        uow.withExecution(
          changed,
          () => ({ frame: uow.frame, signal: uow.executionSignal, propagation: uow.propagation }),
          entering_,
        ),
      );
      assert.equal(run.entered, 1, name);
      assert.equal(run.value.frame, entering_ ?? frame, name);
      assert.equal(run.value.signal, changed.signal, name);
      assert.equal(run.value.propagation, changed.propagation, name);
    }
    // Back in the caller's own context.
    assert.equal(uow.frame, frame);
    assert.equal(uow.executionSignal, signal);
  });

  const outside = entering(() =>
    uow.withExecution(state, () => ({ frame: uow.frame, signal: uow.executionSignal }), frame),
  );
  assert.equal(outside.entered, 1);
  assert.deepEqual(outside.value, { frame, signal });
  const unframed = uow.withExecution(state, () => uow.frame);
  assert.equal(unframed, undefined);
});

test("withExecution keeps the Unit of Work its caller runs in and enters the frame it is given", async () => {
  const uow = createUnitOfWorkExecutor();
  const root = new AbortController();
  const nested = new AbortController();
  const frame = frameOf();
  let seen: Record<string, unknown> | undefined;
  await start(
    uow,
    async () => {
      uow.withExecution(
        { signal: nested.signal, actor: undefined, propagation: undefined },
        () => {
          seen = {
            active: uow.activeSignal,
            execution: uow.executionSignal,
            frame: uow.frame,
            transaction: uow.transaction(),
          };
        },
        frame,
      );
      return success();
    },
    { signal: root.signal },
  );
  assert.equal(seen!.active, root.signal);
  assert.equal(seen!.execution, nested.signal);
  assert.equal(seen!.frame, frame);
  assert.equal(typeof seen!.transaction, "object");
});

test("a Unit of Work's signal and propagation are its own, whatever execution starts it or runs in it", async () => {
  const uow = createUnitOfWorkExecutor();
  const outer = new AbortController();
  const root = new AbortController();
  const started = { traceparent: "started" };
  const later = { traceparent: "later" };
  const seen: Record<string, unknown>[] = [];
  const frame = frameOf();
  const read = () => ({
    active: uow.activeSignal,
    execution: uow.executionSignal,
    propagation: uow.propagation,
    settling: uow.settling,
    defers: uow.defers(false),
    wrote: uow.wrote("role"),
    transaction: uow.transaction(),
    frame: uow.frame,
  });
  await uow.enter(frame, { signal: outer.signal, actor: undefined, propagation: started }, () =>
    start(
      uow,
      async (context) => {
        seen.push(read());
        seen.push(uow.withExecution({ signal: outer.signal, actor: undefined, propagation: later }, read));
        await uow.write(async () => upserted(role("a")), [], writer);
        context.afterCommit(() => {
          seen.push(read());
        });
        return success();
      },
      {
        signal: root.signal,
        hooks: {
          beforeCommit: hook(() => seen.push(read())),
          afterCommit: hook(() => seen.push(read())),
          afterCompletion: hook(() => seen.push(read())),
        },
      },
    ),
  );
  const [running, nested, before, after, effect, completion] = seen;
  assert.equal(running!.active, root.signal);
  assert.equal(running!.execution, outer.signal);
  assert.equal(running!.propagation, started);
  assert.equal(running!.settling, false);
  assert.equal(running!.defers, true);
  for (const item of seen) {
    assert.equal(item.frame, frame, "the scope's frame follows the work through every phase");
  }
  assert.equal(nested!.active, root.signal);
  assert.equal(nested!.propagation, started, "the Unit of Work's own propagation comes before its execution's");
  assert.equal(before!.active, root.signal);
  assert.equal(before!.settling, false);
  assert.equal(before!.wrote, true);
  assert.equal(typeof before!.transaction, "object");

  // After the transaction ended, work runs under a signal only the Unit of Work's completion ends.
  const settled = after!.execution as AbortSignal;
  assert.notEqual(settled, root.signal);
  assert.notEqual(settled, outer.signal);
  assert.equal(after!.active, undefined);
  assert.equal(after!.settling, true);
  assert.equal(after!.defers, true);
  assert.equal(after!.wrote, false);
  assert.equal(after!.transaction, undefined);
  assert.equal(after!.propagation, started);
  assert.equal(effect!.execution, settled);
  assert.equal(effect!.settling, true);
  assert.equal(effect!.active, undefined);
  assert.equal(completion!.execution, settled);
  assert.equal(completion!.settling, true);
  assert.equal(completion!.defers, false, "nothing is staged once the Unit of Work is cleaning up");
  assert.equal(settled.aborted, true);
  assert.notEqual(settled.reason, root.signal.reason);
});

test("a Unit of Work's propagation is the one its execution had when it started, or none", async () => {
  const uow = createUnitOfWorkExecutor();
  const state = { signal: new AbortController().signal, actor: undefined, propagation: { traceparent: "x" } };
  let inside: unknown;
  let alone: unknown;
  await start(uow, async () => {
    alone = uow.withExecution(state, () => uow.propagation);
    return success();
  });
  await uow.enter(frameOf(), state, () =>
    start(uow, async () => {
      inside = uow.withExecution({ ...state, propagation: undefined }, () => uow.propagation);
      return success();
    }),
  );
  assert.equal(alone, state.propagation, "outside a Unit of Work, the execution's");
  assert.equal(inside, state.propagation, "inside one, the Unit of Work's");
  assert.equal(
    uow.withExecution(state, () => uow.propagation),
    state.propagation,
  );
  assert.equal(uow.propagation, undefined);
});

test("a rolled-back Unit of Work runs its rollback hooks outside the transaction, under their own signal", async () => {
  const uow = createUnitOfWorkExecutor();
  const root = new AbortController();
  const seen: Record<string, unknown>[] = [];
  const read = () => ({
    active: uow.activeSignal,
    execution: uow.executionSignal,
    settling: uow.settling,
    defers: uow.defers(false),
  });
  const result = await start(uow, async () => failure(new Error("no")), {
    signal: root.signal,
    hooks: { afterRollback: hook(() => seen.push(read())), afterCompletion: hook(() => seen.push(read())) },
  });
  assert.ok(result.isError);
  assert.equal(seen.length, 2);
  for (const item of seen) {
    assert.equal(item.active, undefined);
    assert.equal(item.settling, true);
    assert.notEqual(item.execution, undefined);
    assert.notEqual(item.execution, root.signal);
  }
  assert.equal(seen[0]!.execution, seen[1]!.execution, "one signal for all work after the transaction");
  assert.equal(seen[0]!.defers, false);
});

test("a Unit of Work started inside another joins it, and one with a different definition or mode fails it", async () => {
  const uow = createUnitOfWorkExecutor();
  const transactions: unknown[] = [];
  const outer = await start(uow, async () => {
    transactions.push(uow.transaction());
    const joined = await uow.run(
      { kind: "unit-of-work", reference, implementation: native, hooks: {} },
      "read-write",
      { actor: undefined },
      new AbortController().signal,
      async () => {
        transactions.push(uow.transaction());
        return success("joined");
      },
    );
    assert.equal(joined.isError, false);
    return success();
  });
  assert.equal(outer.isError, false);
  assert.equal(transactions[0], transactions[1]);
  assert.equal(typeof transactions[0], "object");
  assert.equal(uow.transaction(), undefined);

  const readOnly = await start(
    uow,
    async () => {
      const nested = await uow.run(
        { kind: "unit-of-work", reference, implementation: native, hooks: {} },
        "read-write",
        { actor: undefined },
        new AbortController().signal,
        async () => success(),
      );
      assert.ok(nested.isError && UnitOfWorkError.is(nested.error));
      return success();
    },
    { mode: "read-only" },
  );
  assert.ok(readOnly.isError && UnitOfWorkError.is(readOnly.error));
});

test("fail marks the Unit of Work that is running work, and nothing before or after", async () => {
  const uow = createUnitOfWorkExecutor();
  uow.fail(new Error("no work"));
  const log: string[] = [];
  const reason = new Error("marked");
  const marked = await start(uow, async () => {
    uow.fail(reason);
    return success();
  });
  assert.ok(marked.isError);
  assert.equal(marked.error, reason);

  const late = await start(uow, async () => success(), {
    hooks: {
      afterCommit: hook(() => {
        uow.fail(new Error("late"));
        log.push("afterCommit");
      }),
      afterCompletion: hook((event) => {
        uow.fail(new Error("late"));
        log.push(String(event.status));
      }),
    },
  });
  assert.equal(late.isError, false);
  assert.deepEqual(log, ["afterCommit", "committed"]);
});

test("a completed Unit of Work keeps no failure, veto or receipt alive in the native work that outlives it", async () => {
  const uow = createUnitOfWorkExecutor();
  const timers: NodeJS.Timeout[] = [];
  const kept: WeakRef<object>[] = [];
  const settleTimers = (): void => {
    // A native client's timer keeps the context of the call that created it.
    const timer = setTimeout(() => undefined, 60_000);
    timer.unref();
    timers.push(timer);
  };
  const lateFailure = (): void => {
    const timer = setTimeout(() => {
      const late = new Error("late failure");
      kept.push(new WeakRef(late));
      uow.fail(late);
    }, 20);
    timer.unref();
    timers.push(timer);
  };
  const attempt = async (): Promise<void> => {
    const first = await start(uow, async () => {
      settleTimers();
      const failed = new Error("failed");
      kept.push(new WeakRef(failed));
      return failure(failed);
    });
    assert.ok(first.isError);
    const rolledBack = await start(uow, async () => {
      settleTimers();
      const held = { name: "completion" };
      kept.push(new WeakRef(held));
      uow.afterCompletion(() => void held.name);
      return failure(new Error("rolled back"));
    });
    assert.ok(rolledBack.isError);
    const second = await start(
      uow,
      async () => {
        settleTimers();
        lateFailure();
        return success();
      },
      {
        hooks: {
          beforeCommit: [
            async () => {
              const vetoed = new Error("vetoed");
              kept.push(new WeakRef(vetoed));
              return failure(vetoed);
            },
          ] as never,
        },
      },
    );
    assert.ok(second.isError && UnitOfWorkError.is(second.error));
  };
  try {
    await attempt();
    await new Promise((resolve) => setTimeout(resolve, 60));
    await collect();
    assert.equal(kept.length, 4);
    assert.deepEqual(
      kept.map((value) => value.deref() === undefined),
      [true, true, true, true],
    );
  } finally {
    for (const timer of timers) {
      clearTimeout(timer);
    }
  }
});

test("the signal work after the transaction runs under ends with the Unit of Work, not with its caller's signal", async () => {
  const uow = createUnitOfWorkExecutor();
  const root = new AbortController();
  const signals: AbortSignal[] = [];
  const states: boolean[] = [];
  const result = await start(uow, async () => success(), {
    signal: root.signal,
    hooks: {
      afterCommit: hook(() => {
        signals.push(uow.executionSignal!);
        root.abort(new Error("caller left"));
        states.push(uow.executionSignal!.aborted);
      }),
      afterCompletion: hook(() => {
        signals.push(uow.executionSignal!);
        states.push(uow.executionSignal!.aborted);
      }),
    },
  });
  assert.equal(result.isError, false);
  assert.equal(signals[0], signals[1]);
  assert.deepEqual(states, [false, false]);
  assert.equal(signals[0]!.aborted, true, "completion ends it");
});

test("a write records its receipts for listeners: recorded at once, committed after commit, settled at the end", async () => {
  const uow = createUnitOfWorkExecutor();
  const log: string[] = [];
  const stop = uow.subscribe(listening(log));
  const implementation: UnitOfWorkImplementation = {
    async transaction(work) {
      const value = await work();
      log.push("native commit");
      return value;
    },
  };
  const result = await start(
    uow,
    async (context) => {
      await uow.write(async () => upserted(role("a")), [], writer);
      await uow.write(async () => upserted(role("a")), [], writer);
      await uow.write(async () => upserted(role("b")), [], writer);
      context.afterCommit(() => {
        log.push("effect");
      });
      return success();
    },
    {
      implementation,
      hooks: {
        beforeCommit: hook(() => log.push("beforeCommit")),
        afterCommit: hook(() => log.push("afterCommit")),
        afterCompletion: hook(() => log.push("afterCompletion")),
      },
    },
  );
  assert.equal(result.isError, false);
  assert.deepEqual(log, [
    "listener.recorded role:a",
    "listener.recorded role:b",
    "beforeCommit",
    "native commit",
    "afterCommit",
    "listener.committed set:a,set:b",
    "effect",
    "listener.settled a,b",
    "afterCompletion",
  ]);
  stop();
});

test("a rolled-back Unit of Work settles its listeners without committing anything", async () => {
  const uow = createUnitOfWorkExecutor();
  const log: string[] = [];
  uow.subscribe(listening(log));
  const result = await start(uow, async () => {
    await uow.write(async () => upserted(role("a")), [], writer);
    return failure(new Error("no"));
  });
  assert.ok(result.isError);
  assert.deepEqual(log, ["listener.recorded role:a", "listener.settled a"]);
});

test("a Unit of Work that wrote nothing tells no listener anything, even once it has a journal", async () => {
  const uow = createUnitOfWorkExecutor();
  const log: string[] = [];
  uow.subscribe(listening(log));
  const hooks: Hooks = {
    afterCommit: hook(() => log.push("afterCommit")),
    afterRollback: hook(() => log.push("afterRollback")),
  };
  const read = await start(
    uow,
    async (context) => {
      assert.equal(typeof uow.commitContext, "object");
      await uow.write(async () => "not a receipt", [], writer);
      context.afterCommit(() => {
        log.push("effect");
      });
      return success();
    },
    { hooks },
  );
  assert.equal(read.isError, false);
  const rolled = await start(
    uow,
    async () => {
      assert.equal(typeof uow.commitContext, "object");
      return failure(new Error("no"));
    },
    { hooks },
  );
  assert.ok(rolled.isError);
  assert.deepEqual(log, ["afterCommit", "effect", "afterRollback"]);
  assert.equal(uow.commitContext, undefined);
});

test("a listener that unsubscribes is no longer told anything, and the others still are", async () => {
  const uow = createUnitOfWorkExecutor();
  const log: string[] = [];
  const stopped = uow.subscribe(listening(log, "stopped"));
  uow.subscribe(listening(log, "kept"));
  stopped();
  stopped();
  await start(uow, async () => {
    await uow.write(async () => upserted(role("a")), [], writer);
    return success();
  });
  await uow.write(async () => upserted(role("b")), [], writer);
  assert.deepEqual(log, [
    "kept.recorded role:a",
    "kept.committed set:a",
    "kept.settled a",
    "kept.recorded role:b",
    "kept.committed set:b",
    "kept.settled b",
  ]);
});

test("every listener is told even when an earlier one fails, and the failures reach the committed work together", async () => {
  for (const phase of ["committed", "settled"] as const) {
    const uow = createUnitOfWorkExecutor();
    const log: string[] = [];
    const first = new Error(`first ${phase}`);
    const second = new Error(`second ${phase}`);
    uow.subscribe(listening(log, "a", { [phase]: first }));
    uow.subscribe(listening(log, "b"));
    uow.subscribe(listening(log, "c", { [phase]: second }));
    const result = await start(uow, async () => {
      await uow.write(async () => upserted(role("a")), [], writer);
      return success();
    });
    assert.ok(result.isError && PostCommitError.is(result.error), phase);
    assert.equal(result.error.phase, "changes", phase);
    const cause = result.error.cause as AggregateError;
    assert.ok(cause instanceof AggregateError, phase);
    assert.deepEqual(cause.errors, [first, second], phase);
    assert.deepEqual(
      log.filter((line) => line.includes(`.${phase}`)),
      [
        `a.${phase} ${phase === "committed" ? "set:a" : "a"}`,
        `b.${phase} ${phase === "committed" ? "set:a" : "a"}`,
        `c.${phase} ${phase === "committed" ? "set:a" : "a"}`,
      ],
      phase,
    );
    assert.equal(log.filter((line) => line.includes(".settled")).length, 3, phase);
  }
});

test("a single failing listener fails committed work as itself, and rolled-back work as the Unit of Work's own failure", async () => {
  const cause = new Error("settled failed");
  const uow = createUnitOfWorkExecutor();
  uow.subscribe(listening([], "x", { settled: cause }));
  const committed = await start(uow, async () => {
    await uow.write(async () => upserted(role("a")), [], writer);
    return success();
  });
  assert.ok(committed.isError && PostCommitError.is(committed.error));
  assert.equal(committed.error.phase, "changes");
  assert.ok(committed.error.cause instanceof AggregateError);
  assert.deepEqual((committed.error.cause as AggregateError).errors, [cause]);

  const reason = new Error("work failed");
  const rolled = await start(uow, async () => {
    await uow.write(async () => upserted(role("a")), [], writer);
    return failure(reason);
  });
  assert.ok(rolled.isError && UnitOfWorkError.is(rolled.error));
  assert.equal(rolled.error.transactionStatus, "rolled-back");
  assert.deepEqual((rolled.error.cause as AggregateError).errors, [reason, cause]);
});

test("a recorded listener's failure is kept for the end of the Unit of Work and does not fail the write", async () => {
  const uow = createUnitOfWorkExecutor();
  const log: string[] = [];
  const refusal = new Error("recorded failed");
  uow.subscribe(listening(log, "a", { recorded: refusal }));
  uow.subscribe(listening(log, "b"));
  let written: unknown;
  const result = await start(uow, async () => {
    written = await uow.write(async () => upserted(role("a")), [], writer);
    return success();
  });
  assert.ok(typeof written === "object" && written !== null);
  assert.ok(result.isError && PostCommitError.is(result.error));
  assert.equal(result.error.phase, "changes");
  assert.deepEqual((result.error.cause as AggregateError).errors.slice(0, 1), [refusal]);
  assert.ok(!log.includes("b.recorded role:a"), "a failing listener stops the rest of that entity's record");
});

test("afterCompletion runs after the listeners were told and before the effects, with the commit's outcome", async () => {
  const uow = createUnitOfWorkExecutor();
  const log: string[] = [];
  uow.subscribe(listening(log));
  const result = await start(uow, async (context) => {
    await uow.write(async () => upserted(role("a")), [], writer);
    uow.afterCompletion((committed) => {
      log.push(`completion ${String(committed)}`);
    });
    uow.afterCompletion((committed) => {
      log.push(`completion2 ${String(committed)}`);
    });
    context.afterCommit(() => {
      log.push("effect");
    });
    await uow.publish(() => {
      log.push("publication");
    });
    return success();
  });
  assert.equal(result.isError, false);
  assert.deepEqual(log, [
    "listener.recorded role:a",
    "listener.committed set:a",
    "completion true",
    "completion2 true",
    "effect",
    "publication",
    "listener.settled a",
  ]);

  const rolled: string[] = [];
  await start(uow, async () => {
    uow.afterCompletion((committed) => {
      rolled.push(`completion ${String(committed)}`);
    });
    return failure(new Error("no"));
  });
  assert.deepEqual(rolled, ["completion false"]);
});

test("afterCompletion without a Unit of Work running work, or once its transaction ended, runs at once as committed", async () => {
  const uow = createUnitOfWorkExecutor();
  const log: string[] = [];
  uow.afterCompletion((committed) => log.push(`alone ${String(committed)}`));
  await start(
    uow,
    async (context) => {
      context.afterCommit(() => {
        uow.afterCompletion((committed) => log.push(`from effect ${String(committed)}`));
        log.push("effect ends");
      });
      return success();
    },
    {
      hooks: {
        afterCommit: hook(() => uow.afterCompletion((committed) => log.push(`from hook ${String(committed)}`))),
      },
    },
  );
  assert.deepEqual(log, ["alone true", "from hook true", "from effect true", "effect ends"]);
});

test("a completion that fails fails committed work after its commit, and rolled-back work as its own failure", async () => {
  const uow = createUnitOfWorkExecutor();
  const refused = new Error("completion refused");
  const committed = await start(uow, async () => {
    uow.afterCompletion(() => {
      throw refused;
    });
    return success();
  });
  assert.ok(committed.isError && PostCommitError.is(committed.error));
  assert.equal(committed.error.phase, "changes");
  assert.equal(committed.error.cause, refused, "a single failure stays itself");

  const reason = new Error("work failed");
  const rolled = await start(uow, async () => {
    uow.afterCompletion(() => {
      throw refused;
    });
    return failure(reason);
  });
  assert.ok(rolled.isError && UnitOfWorkError.is(rolled.error));
  assert.equal(rolled.error.transactionStatus, "rolled-back");
  assert.deepEqual((rolled.error.cause as AggregateError).errors, [reason, refused]);

  const several = await start(uow, async () => {
    for (const cause of [refused, new Error("second")]) {
      uow.afterCompletion(() => {
        throw cause;
      });
    }
    return success();
  });
  assert.ok(several.isError && PostCommitError.is(several.error));
  assert.equal((several.error.cause as AggregateError).errors.length, 2);
  assert.equal((several.error.cause as AggregateError).errors[0], refused);
});

test("what follows a commit runs in order, and its failures name the first phase that failed", async () => {
  const stage = (failing: readonly ("hook" | "listener" | "effect" | "publication")[]) => {
    const log: string[] = [];
    const errors = {
      hook: new Error("hook"),
      listener: new Error("listener"),
      effect: new Error("effect"),
      publication: new Error("publication"),
    };
    const subject = createUnitOfWorkExecutor();
    subject.subscribe(listening(log, "l", failing.includes("listener") ? { committed: errors.listener } : {}));
    return {
      log,
      errors,
      run: () =>
        start(
          subject,
          async (context) => {
            await subject.write(async () => upserted(role("a")), [], writer);
            context.afterCommit(() => {
              log.push("effect");
              if (failing.includes("effect")) {
                throw errors.effect;
              }
            });
            context.afterCommit(() => {
              log.push("effect2");
            });
            await subject.publish(() => {
              log.push("publication");
              if (failing.includes("publication")) {
                throw errors.publication;
              }
            });
            await subject.publish(() => {
              log.push("publication2");
            });
            return success();
          },
          {
            hooks: {
              afterCommit: [
                async () => {
                  log.push("hook");
                  return failing.includes("hook") ? failure(errors.hook) : success();
                },
              ] as never,
            },
          },
        ),
    };
  };

  const clean = stage([]);
  assert.equal((await clean.run()).isError, false);
  assert.deepEqual(clean.log, [
    "l.recorded role:a",
    "hook",
    "l.committed set:a",
    "effect",
    "effect2",
    "publication",
    "publication2",
    "l.settled a",
  ]);

  const expected: readonly [readonly ("hook" | "listener" | "effect" | "publication")[], string, readonly string[]][] =
    [
      [["publication"], "publications", ["publication"]],
      [["effect"], "effects", ["effect"]],
      [["effect", "publication"], "effects", ["effect", "publication"]],
      [["listener"], "changes", ["listener"]],
      [["listener", "effect"], "changes", ["listener", "effect"]],
      [["listener", "publication"], "changes", ["listener", "publication"]],
      [["hook"], "effects", ["hook"]],
      [["hook", "listener", "effect", "publication"], "effects", ["hook", "listener", "effect", "publication"]],
    ];
  for (const [failing, phase, causes] of expected) {
    const subject = stage(failing);
    const result = await subject.run();
    const label = failing.join("+");
    assert.ok(result.isError && PostCommitError.is(result.error), label);
    assert.equal(result.error.phase, phase, label);
    if (causes.length === 1) {
      assert.equal(result.error.cause, subject.errors[causes[0] as keyof typeof subject.errors], label);
    } else {
      assert.deepEqual(
        (result.error.cause as AggregateError).errors,
        causes.map((name) => subject.errors[name as keyof typeof subject.errors]),
        label,
      );
    }
    // A failing effect or hook does not stop the others; the first failing publication stops the rest.
    assert.ok(subject.log.includes("effect2"), label);
    assert.equal(subject.log.includes("publication2"), !failing.includes("publication"), label);
  }
});

test("a write fails under the classification of the execution that called it, and fails the Unit of Work under its own", async () => {
  const uow = createUnitOfWorkExecutor();
  const root = new AbortController();
  const nested = new AbortController();
  const refusal = Refused();
  let caught: unknown;
  let defectInNested: boolean | undefined;
  let defectInRoot: boolean | undefined;
  const result = await start(
    uow,
    async () => {
      await uow
        .withExecution(
          { signal: nested.signal, actor: undefined, propagation: undefined },
          () => uow.write(async () => Promise.reject(refusal), [], writer) as Promise<unknown>,
        )
        .catch((error: unknown) => {
          caught = error;
        });
      defectInNested = isDefect(refusal, nested.signal);
      defectInRoot = isDefect(refusal, root.signal);
      return success();
    },
    { signal: root.signal },
  );
  assert.equal(caught, refusal);
  assert.equal(defectInNested, true, "the caller's execution declares the plug's failure");
  assert.equal(defectInRoot, false, "the Unit of Work only declares it when it settles the writes");
  assert.ok(result.isError);
  assert.equal(result.error, refusal);
  assert.equal(isDefect(refusal, root.signal), true);
});

test("a receipt the Unit of Work refuses fails it under its own signal, whatever execution made the write", async () => {
  const uow = createUnitOfWorkExecutor();
  const root = new AbortController();
  const nested = new AbortController();
  let release: () => void = () => undefined;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const outdated = { entity: "role", id: "a", name: "a", version: 1 };
  let rejected: unknown;
  const result = await start(
    uow,
    async () => {
      const write = uow.withExecution(
        { signal: nested.signal, actor: undefined, propagation: undefined },
        () =>
          uow.write(
            async () => {
              await gate;
              return upserted({ ...outdated, version: 5 });
            },
            [outdated],
            writer,
          ) as Promise<unknown>,
      );
      nested.abort(new Error("nested left"));
      release();
      rejected = await write.catch((error: unknown) => error);
      return success();
    },
    { signal: root.signal },
  );
  assert.equal(rejected, nested.signal.reason);
  assert.ok(result.isError);
  assert.ok(InternalFlowError.is(result.error), "the Unit of Work's signal was not cancelled");
  assert.ok(!InputCancelledError.is(result.error));
});

test("a write outside a Unit of Work returns what it was given, as it was given it, unless a listener has to be told", async () => {
  const uow = createUnitOfWorkExecutor();
  const receipt = upserted(role("a"));
  assert.equal(
    uow.write(() => receipt, [], writer),
    receipt,
  );
  const plain = { value: 1 };
  assert.equal(
    uow.write(() => plain),
    plain,
  );
  const log: string[] = [];
  uow.subscribe(listening(log));
  assert.equal(
    uow.write(() => plain),
    plain,
    "an unmanaged result has nothing to tell",
  );
  assert.deepEqual(log, []);
  assert.equal(
    uow.write(() => 5),
    5,
  );
  const told = uow.write(() => receipt, [], writer);
  assert.ok(told instanceof Promise);
  assert.equal(await told, receipt);
  assert.deepEqual(log, ["listener.recorded role:a", "listener.committed set:a", "listener.settled a"]);
});

test("a read-only Unit of Work refuses the receipts of managed entities and no other write", async () => {
  const uow = createUnitOfWorkExecutor();
  let unmanaged: unknown;
  let managed: unknown;
  const result = await start(
    uow,
    async () => {
      unmanaged = await uow.write(async () => ({ saved: true }), [], writer);
      managed = await (uow.write(async () => upserted(role("a")), [], writer) as Promise<unknown>).catch(
        (error: unknown) => error,
      );
      return success();
    },
    { mode: "read-only" },
  );
  assert.deepEqual(unmanaged, { saved: true });
  assert.ok(UnitOfWorkError.is(managed));
  assert.ok(result.isError && UnitOfWorkError.is(result.error));
});

test("a publication is sent at once outside work, after the commit in order inside it, and never after rollback or completion", async () => {
  const uow = createUnitOfWorkExecutor();
  const log: string[] = [];
  const send =
    (name: string): UnitOfWorkEffect =>
    (committed) => {
      log.push(`${name} ${typeof committed.latest}`);
    };
  await uow.publish(send("outside"));
  assert.deepEqual(log.splice(0), ["outside function"]);

  let late: Promise<unknown> | undefined;
  const result = await start(
    uow,
    async (context) => {
      await uow.publish(send("staged"));
      await uow.publish(send("immediate"), true);
      await uow.publish(send("second"));
      context.afterCommit(() => {
        log.push("effect");
      });
      log.push("run ends");
      // Native work the Unit of Work started publishes after its completion.
      const timer = setTimeout(() => {
        late = uow.publish(send("late")).catch((error: unknown) => error);
      }, 10);
      timer.unref();
      return success();
    },
    { hooks: { afterCompletion: hook(() => uow.publish(send("completion"))) } },
  );
  assert.equal(result.isError, false);
  assert.deepEqual(log, [
    "immediate function",
    "run ends",
    "effect",
    "staged function",
    "second function",
    "completion function",
  ]);
  await new Promise((resolve) => setTimeout(resolve, 30));
  const refused = await late;
  assert.ok(UnitOfWorkError.is(refused) && /complete/.test(refused.message));
  assert.ok(!log.includes("late function"));

  const rolled: string[] = [];
  const failed = await start(
    uow,
    async () => {
      await uow.publish(() => {
        rolled.push("staged");
      });
      return failure(new Error("no"));
    },
    {
      hooks: {
        afterRollback: hook(() =>
          uow.publish(() => {
            rolled.push("rollback hook");
          }),
        ),
      },
    },
  );
  assert.ok(failed.isError);
  assert.deepEqual(rolled, []);
});

test("work that did not commit publishes nothing, from its rollback hooks or its completion hooks", async () => {
  const uow = createUnitOfWorkExecutor();
  const refused: unknown[] = [];
  const sent: string[] = [];
  const attempt = async (stage: "afterRollback" | "afterCompletion") => {
    const result = await start(uow, async () => failure(new Error("no")), {
      hooks: {
        [stage]: hook(async () => {
          try {
            await uow.publish(() => {
              sent.push(stage);
            });
          } catch (error) {
            refused.push(error);
            throw error;
          }
        }),
      },
    });
    assert.ok(result.isError);
  };
  await attempt("afterRollback");
  await attempt("afterCompletion");
  assert.deepEqual(sent, []);
  assert.equal(refused.length, 2);
  assert.ok(refused.every((error) => UnitOfWorkError.is(error) && /did not commit/.test(error.message)));
});

test("a publication sent after the commit may publish at once, and may stage no effect", async () => {
  const uow = createUnitOfWorkExecutor();
  const log: string[] = [];
  let staging: unknown;
  const result = await start(uow, async (context) => {
    context.afterCommit(async () => {
      await uow.publish(() => {
        log.push("from effect");
      });
      log.push("effect ends");
    });
    await uow.publish(async () => {
      log.push("first");
      await uow.publish(() => {
        log.push("nested");
      });
      try {
        context.afterCommit(() => {
          log.push("too late");
        });
      } catch (error) {
        staging = error;
      }
      log.push("first ends");
    });
    await uow.publish(() => {
      log.push("second");
    });
    return success();
  });
  assert.equal(result.isError, false);
  // An effect stages like the handler did; a publication being sent publishes at once.
  assert.deepEqual(log, ["effect ends", "first", "nested", "first ends", "second", "from effect"]);
  assert.ok(UnitOfWorkError.is(staging));
});

test("a transactional publication is sent last in the transaction, unless it is immediate or staged after it", async () => {
  const uow = createUnitOfWorkExecutor();
  const log: string[] = [];
  const send =
    (name: string): UnitOfWorkEffect =>
    () => {
      log.push(name);
    };
  const implementation: UnitOfWorkImplementation = {
    async transaction(work) {
      const value = await work();
      log.push("commit");
      return value;
    },
  };
  const result = await start(
    uow,
    async (context) => {
      await uow.publish(send("transactional"), false, true);
      await uow.publish(send("staged"));
      await uow.publish(send("transactional now"), true, true);
      await uow.publish(send("transactional 2"), false, true);
      context.afterCommit(async () => {
        await uow.publish(send("transactional from effect"), false, true);
        log.push("effect");
      });
      return success();
    },
    {
      implementation,
      hooks: {
        beforeCommit: hook(() => uow.publish(send("transactional from hook"), false, true)),
        afterCommit: hook(() => uow.publish(send("transactional from afterCommit"), false, true)),
      },
    },
  );
  assert.equal(result.isError, false);
  assert.deepEqual(log, [
    "transactional now",
    "transactional",
    "transactional 2",
    "transactional from hook",
    "commit",
    "effect",
    "staged",
    "transactional from afterCommit",
    "transactional from effect",
  ]);
});

test("a failing transactional publication fails the Unit of Work before it commits", async () => {
  const uow = createUnitOfWorkExecutor();
  const log: string[] = [];
  const refusal = new Error("outbox full");
  const result = await start(
    uow,
    async () => {
      await uow.publish(
        () => {
          throw refusal;
        },
        false,
        true,
      );
      await uow.publish(
        () => {
          log.push("never");
        },
        false,
        true,
      );
      return success();
    },
    { implementation: { transaction: async (work) => (log.push("begin"), work()) } },
  );
  assert.ok(result.isError && InternalFlowError.is(result.error));
  assert.equal(result.error.cause, refusal);
  assert.deepEqual(log, ["begin"]);
});

test("a publication receives the receipts of its Unit of Work and a context without receipts outside one", async () => {
  const uow = createUnitOfWorkExecutor();
  const first = upserted(role("a"));
  const second = upserted({ ...role("a"), name: "renamed" });
  let seen: unknown;
  let outside: unknown;
  let nothing: unknown;
  await uow.publish((committed) => {
    try {
      committed.latest(first);
    } catch (error) {
      outside = error;
    }
  });
  const result = await start(uow, async () => {
    await uow.publish((committed) => {
      seen = committed.latest(first);
    });
    await uow.write(async () => first, [], writer);
    await uow.write(async () => second, [], writer);
    return success();
  });
  assert.equal(result.isError, false);
  assert.equal(seen, second, "the final receipt of the entity");
  assert.ok(UnitOfWorkError.is(outside));

  await start(uow, async () => {
    await uow.publish((committed) => {
      try {
        committed.latest(first);
      } catch (error) {
        nothing = error;
      }
    });
    return success();
  });
  assert.ok(UnitOfWorkError.is(nothing), "a Unit of Work that wrote nothing has no receipts");
});

test("the commit context a Unit of Work hands out before it wrote anything is the one its later receipts reach", async () => {
  const uow = createUnitOfWorkExecutor();
  const first = upserted(role("a"));
  const second = upserted({ ...role("a"), name: "renamed" });
  const found: unknown[] = [];
  const result = await start(uow, async (context) => {
    const before = uow.commitContext!;
    assert.equal(uow.commitContext, before, "one context for the Unit of Work");
    await uow.write(async () => first, [], writer);
    await uow.write(async () => second, [], writer);
    assert.equal(uow.commitContext, before);
    context.afterCommit((committed) => {
      found.push(committed.latest(first), before.latest(first));
    });
    await uow.publish((committed) => {
      found.push(committed.latest(first));
    }, true);
    return success();
  });
  assert.equal(result.isError, false);
  assert.deepEqual(found, [second, second, second]);
});

test("work after a Unit of Work's transaction that starts a Unit of Work of its own gets a transaction of its own", async () => {
  const uow = createUnitOfWorkExecutor();
  const transactions: string[] = [];
  const counting: UnitOfWorkImplementation = {
    async transaction(work) {
      transactions.push("begin");
      return work();
    },
  };
  const inside: (object | undefined)[] = [];
  const result = await start(uow, async () => success(), {
    implementation: counting,
    hooks: {
      afterCommit: hook(async () => {
        const nested = await start(
          uow,
          async () => {
            inside.push(uow.transaction());
            return success();
          },
          { implementation: counting },
        );
        assert.equal(nested.isError, false);
      }),
    },
  });
  assert.equal(result.isError, false);
  assert.deepEqual(transactions, ["begin", "begin"]);
  assert.equal(typeof inside[0], "object");
});

test("what a Unit of Work reads from it is bound to the work that is running", async () => {
  const uow = createUnitOfWorkExecutor();
  const kept = upserted(role("a"));
  const seen: boolean[] = [];
  await start(
    uow,
    async () => {
      await uow.write(async () => kept, [], writer);
      seen.push(uow.touched(role("a")), uow.wrote("role"), uow.wrote("other"), uow.transaction() !== undefined);
      return success();
    },
    {
      hooks: {
        afterCommit: hook(() => {
          seen.push(uow.touched(role("a")), uow.wrote("role"), uow.transaction() !== undefined);
        }),
      },
    },
  );
  assert.deepEqual(seen, [true, true, false, true, false, false, false]);
  assert.equal(uow.touched(role("a")), false);
});

test("a write that is not awaited settles before the Unit of Work moves on, and its failure fails it", async () => {
  const uow = createUnitOfWorkExecutor();
  const log: string[] = [];
  const refusal = new Error("late write refused");
  const ignored = await start(
    uow,
    async () => {
      void (
        uow.write(
          async () => {
            await new Promise((resolve) => setImmediate(resolve));
            log.push("write ends");
            throw refusal;
          },
          [],
          writer,
        ) as Promise<unknown>
      ).catch(() => undefined);
      return success();
    },
    { hooks: { beforeCommit: hook(() => log.push("beforeCommit")) } },
  );
  assert.ok(ignored.isError && InternalFlowError.is(ignored.error));
  assert.equal(ignored.error.cause, refusal);
  assert.deepEqual(log, ["write ends"]);
});
