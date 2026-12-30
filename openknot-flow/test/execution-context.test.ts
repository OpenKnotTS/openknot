import type { ExecutionState } from "../src/internal/execution-context.ts";
import { createExecutionContext } from "../src/internal/execution-context.ts";
import type { ExecutionFrame } from "../src/internal/execution-runtime.ts";
import { entering, frameOf } from "./fixtures/uow-executor.ts";
import assert from "node:assert/strict";
import { test } from "node:test";

/** The carrier alone, over a Unit of Work it knows nothing of beyond the execution state it started under. */
interface Work {
  readonly context: ExecutionState;
}

const signal = () => new AbortController().signal;
const workOf = (propagation?: Record<string, string>): Work => ({
  context: { signal: signal(), actor: undefined, propagation },
});

test("outside any context there is nothing to read", () => {
  const carrier = createExecutionContext<Work>();
  assert.equal(carrier.work(), undefined);
  assert.equal(carrier.execution(), undefined);
  assert.equal(carrier.frame(), undefined);
  assert.equal(carrier.propagation(), undefined);
  assert.equal(carrier.executionSignal(), undefined);
});

test("enter starts an execution of its own, without the work that was running", () => {
  const carrier = createExecutionContext<Work>();
  const frame = frameOf();
  const state: ExecutionState = { signal: signal(), actor: "alice", propagation: { traceparent: "one" } };
  const running = workOf();
  carrier.withWork(running, () => {
    assert.equal(carrier.work(), running);
    carrier.enter(frame, state, () => {
      assert.equal(carrier.work(), undefined);
      assert.equal(carrier.frame(), frame);
      assert.equal(carrier.execution(), state);
      assert.equal(carrier.executionSignal(), state.signal);
      assert.equal(carrier.propagation(), state.propagation);
    });
    carrier.enter(frame, undefined, () => {
      assert.equal(carrier.execution(), undefined);
      assert.equal(carrier.executionSignal(), undefined);
    });
    assert.equal(carrier.work(), running);
  });
});

test("withExecution hands the caller's own state back unless frame, signal, actor or propagation differ", () => {
  const carrier = createExecutionContext<Work>();
  const frame = frameOf();
  const state: ExecutionState = { signal: signal(), actor: "alice", propagation: { traceparent: "one" } };
  carrier.enter(frame, state, () => {
    const same = entering(() => carrier.withExecution({ ...state }, () => carrier.execution()));
    assert.equal(same.value, state, "the context is kept: the caller's state, not the copy");
    assert.equal(same.entered, 0);

    const elsewhere: ExecutionFrame = frameOf();
    for (const [name, changed, entered] of [
      ["signal", { ...state, signal: signal() }, undefined],
      ["actor", { ...state, actor: "bob" }, undefined],
      ["propagation", { ...state, propagation: { traceparent: "two" } }, undefined],
      ["frame", { ...state }, elsewhere],
    ] as const) {
      const run = entering(() =>
        carrier.withExecution(changed, () => ({ execution: carrier.execution(), frame: carrier.frame() }), entered),
      );
      assert.equal(run.entered, 1, name);
      assert.equal(run.value.execution, changed, name);
      assert.equal(run.value.frame, entered ?? frame, name);
    }
    assert.equal(carrier.execution(), state);
  });
});

test("withWork and withSettling change what they name and keep the rest of the context", () => {
  const carrier = createExecutionContext<Work>();
  const frame = frameOf();
  const state: ExecutionState = { signal: signal(), actor: undefined, propagation: { traceparent: "state" } };
  const after: ExecutionState = { signal: signal(), actor: undefined, propagation: { traceparent: "after" } };
  const work = workOf({ traceparent: "work" });
  carrier.enter(frame, state, () =>
    carrier.withWork(work, () => {
      assert.deepEqual([carrier.work(), carrier.frame(), carrier.execution()], [work, frame, state]);
      assert.equal(carrier.snapshot()!.settles, undefined);
      carrier.withSettling(after, () => {
        assert.equal(carrier.snapshot()!.settles, work);
        assert.deepEqual([carrier.work(), carrier.frame(), carrier.execution()], [work, frame, after]);
        assert.equal(carrier.executionSignal(), after.signal);
      });
      assert.equal(carrier.execution(), state);
    }),
  );
});

test("a Unit of Work's propagation comes before its execution's", () => {
  const carrier = createExecutionContext<Work>();
  const state: ExecutionState = { signal: signal(), actor: undefined, propagation: { traceparent: "execution" } };
  const work = workOf({ traceparent: "work" });
  carrier.enter(frameOf(), state, () => {
    assert.equal(carrier.propagation(), state.propagation);
    carrier.withWork(work, () => assert.equal(carrier.propagation(), work.context.propagation));
    carrier.withWork(workOf(), () => assert.equal(carrier.propagation(), state.propagation));
  });
});

test("two carriers never read each other's context", () => {
  const first = createExecutionContext<Work>();
  const second = createExecutionContext<Work>();
  const frame = frameOf();
  first.enter(frame, undefined, () => {
    assert.equal(first.frame(), frame);
    assert.equal(second.frame(), undefined);
  });
});

test("a new work or execution clears an enclosing write even when execution state is unchanged", () => {
  const carrier = createExecutionContext<Work, object>();
  const state: ExecutionState = { signal: signal(), actor: undefined };
  const write = {};
  carrier.enter(frameOf(), state, () =>
    carrier.withWrite(write, () => {
      carrier.withWork(workOf(), () => assert.equal(carrier.snapshot()?.write, undefined));
      carrier.withExecution(state, () => assert.equal(carrier.snapshot()?.write, undefined));
      assert.equal(carrier.snapshot()?.write, write);
    }),
  );
});
