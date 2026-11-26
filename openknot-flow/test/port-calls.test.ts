import { command, writer } from "../src/index.ts";
import type {} from "../src/wire.ts";
import { InternalBehaviorError, operation, reader, success } from "@openknot-ts/behavior";
import { composeModule, defineApplication, override, plug, runApplication } from "@openknot-ts/wire";
import assert from "node:assert/strict";
import { test } from "node:test";

test("a non-function override remains unchanged at a reader, operation or writer checkpoint", async () => {
  const read = reader<() => unknown>();
  const save = writer<() => unknown>();
  const act = operation({ run: () => success({ output: { changeType: "updated" as const, next: 1 } }) });
  for (const value of [{ answer: 1 }, 17, { upsert() {}, upsertAll() {}, delete() {}, deleteAll() {} }]) {
    const change = command({
      requirements: { read, save, act },
      run: (_, ctx) => {
        assert.equal(ctx.read, value);
        assert.equal(ctx.save, value);
        assert.equal(ctx.act, value);
        return success();
      },
    });
    const app = await runApplication(defineApplication({ modules: [composeModule({ providers: { change } })] }), {
      overrides: [override(read, value as never), override(save, value as never), override(act, value as never)],
      stopOn: [],
    });
    try {
      const result = await app.withScope((scope) => scope.resolve(change)());
      assert.equal(result.isError, false);
    } finally {
      await app.stop();
    }
  }
});

test("an InternalBehaviorError from a reader after caller cancellation is mapped to the caller's cancellation", async () => {
  const controller = new AbortController();
  const fault = InternalBehaviorError(new Error("failed"), "other");
  const read = reader<() => Promise<void>>();
  let caught: unknown;
  const change = command({
    requirements: { read },
    run: async (_, ctx) => {
      try {
        await ctx.read();
      } catch (error) {
        caught = error;
      }
      return success();
    },
  });
  const source = plug({
    port: read,
    bind: () => async () => {
      controller.abort();
      throw fault;
    },
  });
  const app = await runApplication(defineApplication({ modules: [composeModule({ providers: { change, source } })] }), {
    stopOn: [],
  });
  try {
    await app.withScope((scope) => scope.resolve(change)(undefined, { signal: controller.signal }));
    assert.equal(caught, controller.signal.reason);
  } finally {
    await app.stop();
  }
});

test("an InternalBehaviorError from an operation after caller cancellation is mapped to cancellation", async () => {
  const controller = new AbortController();
  const fault = InternalBehaviorError(new Error("failed"), "other");
  const act = operation({ run: () => success({ output: { changeType: "updated" as const, next: 1 } }) });
  let caught: unknown;
  const change = command({
    requirements: { act },
    run: async (_, ctx) => {
      try {
        await ctx.act();
      } catch (error) {
        caught = error;
      }
      return success();
    },
  });
  const app = await runApplication(defineApplication({ modules: [composeModule({ providers: { change } })] }), {
    overrides: [
      override(act, async () => {
        controller.abort();
        throw fault;
      }),
    ],
    stopOn: [],
  });
  try {
    await app.withScope((scope) => scope.resolve(change)(undefined, { signal: controller.signal }));
    assert.equal(caught, controller.signal.reason);
  } finally {
    await app.stop();
  }
});

test("a reader's foreign InternalBehaviorError is a plug failure, not the caller's operation failure", async () => {
  const fault = InternalBehaviorError(new Error("failed"), "foreign");
  const read = reader<() => Promise<void>>();
  let caught: unknown;
  const change = command({
    requirements: { read },
    run: async (_, ctx) => {
      try {
        await ctx.read();
      } catch (error) {
        caught = error;
      }
      return success();
    },
  });
  const source = plug({
    port: read,
    bind: () => async () => {
      throw fault;
    },
  });
  const app = await runApplication(defineApplication({ modules: [composeModule({ providers: { change, source } })] }), {
    stopOn: [],
  });
  try {
    await app.withScope((scope) => scope.resolve(change)());
    assert.notEqual(caught, fault);
    assert.equal((caught as Error).cause, fault);
  } finally {
    await app.stop();
  }
});
