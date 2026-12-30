import { command, InternalFlowError, persist, unitOfWork, upserted, writer } from "../src/index.ts";
import { unitOfWorkChanges } from "../src/wire.ts";
import { application, recording } from "./fixtures/unit-of-work.ts";
import type { DraftOf } from "@openknot-ts/behavior";
import { capability, created, deleted, model, ModelValidationError, operation, success } from "@openknot-ts/behavior";
import { composeModule, defineApplication, override, plug, runApplication, unit } from "@openknot-ts/wire";
import assert from "node:assert/strict";
import { test } from "node:test";

const stamp = capability<{ revision: number }>()({ name: "stamp", fields: ["revision"] });
const schema = {
  "~standard": {
    version: 1 as const,
    vendor: "test",
    types: undefined as unknown as { input: { id: string; entity: "item" }; output: { id: string; entity: "item" } },
    validate(value: unknown) {
      if (
        typeof value === "object" &&
        value !== null &&
        "id" in value &&
        typeof value.id === "string" &&
        value.id.length > 0 &&
        Object.keys(value).every((key) => key === "id" || key === "entity")
      ) {
        return { value: value as { id: string; entity: "item" } };
      }
      return { issues: [{ message: "invalid" }] };
    },
  },
};
const Item = model({ invariants: schema, capabilities: [stamp] });
const items = writer(Item);
const stampImplementation = unit({ provides: stamp, factory: () => ({ value: 1 }) });
const data = { id: "a", entity: "item" as const, revision: 1 };

test("model writer methods reach the plug and journal", async () => {
  class Storage {
    calls: string[] = [];
    async upsert(state: DraftOf<typeof Item>) {
      this.calls.push("upsert");
      return upserted({ ...state, revision: 1 });
    }
    async upsertAll(states: readonly DraftOf<typeof Item>[]) {
      this.calls.push("upsertAll");
      return states.map((state) => upserted({ ...state, revision: 1 }));
    }
    async delete(state: typeof data) {
      this.calls.push("delete");
      return deleted(state);
    }
    async deleteAll(states: readonly (typeof data)[]) {
      this.calls.push("deleteAll");
      return states.map(deleted);
    }
  }
  const implementation = new Storage();
  const storage = plug({ port: items, bind: () => implementation });
  const change = command({
    requirements: { items },
    run: async (_, ctx) => {
      assert.deepEqual((await ctx.items.upsert(data)).next, data);
      assert.equal((await ctx.items.upsertAll([{ ...data, id: "b" }])).length, 1);
      assert.deepEqual((await ctx.items.delete(data)).previous, data);
      assert.equal((await ctx.items.deleteAll([{ ...data, id: "b" }])).length, 1);
      return success();
    },
  });
  const app = await application([storage, change, stampImplementation]);
  try {
    const changes: string[] = [];
    const result = await app.withScope((scope) => {
      scope.resolve(unitOfWorkChanges).subscribe({
        recorded() {},
        settled() {},
        committed: (entries) => {
          changes.push(...entries.map((entry) => `${entry.id}:${entry.type}`));
        },
      });
      return scope.resolve(change)();
    });
    assert.ok(!result.isError);
    assert.deepEqual(implementation.calls, ["upsert", "upsertAll", "delete", "deleteAll"]);
    assert.deepEqual(changes, ["a:delete", "b:delete"]);
  } finally {
    await app.stop();
  }
});

test("invalid model states fail before the plug and roll back", async () => {
  let calls = 0;
  const outcomes: string[] = [];
  const storage = plug({
    port: items,
    bind: () => ({
      upsert: async (s) => {
        calls++;
        return upserted({ ...s, revision: 1 });
      },
      upsertAll: async (ss) => {
        calls++;
        return ss.map((s) => upserted({ ...s, revision: 1 }));
      },
      delete: async (s) => deleted(s),
      deleteAll: async (ss) => ss.map(deleted),
    }),
  });
  const change = command<boolean>()({
    requirements: { items },
    run: async (batch, ctx) => {
      if (batch) {
        await ctx.items.upsertAll([data, { ...data, id: "" }]);
      } else {
        await ctx.items.upsert({ ...data, id: "" });
      }
      return success();
    },
  });
  const uow = unitOfWork();
  const app = await application(
    [storage, change, stampImplementation, plug({ port: uow, bind: () => recording(outcomes) })],
    uow,
  );
  try {
    for (const batch of [false, true]) {
      const result = await app.withScope((scope) => scope.resolve(change)(batch));
      assert.ok(result.isError && InternalFlowError.is(result.error));
      assert.ok(ModelValidationError.is(result.error.cause));
    }
    assert.equal(calls, 0);
    assert.deepEqual(outcomes, ["rollback", "rollback"]);
  } finally {
    await app.stop();
  }
});

test("model writer composes with a function writer", async () => {
  const metric = writer<(n: number) => Promise<number>>();
  const group = writer.compose({ items, metric });
  let composedCapabilities: unknown;
  const storage = plug({
    port: group,
    bind: ({ capabilities }) => {
      composedCapabilities = capabilities;
      return {
        items: {
          upsert: async (s) => upserted({ ...s, revision: 1 }),
          upsertAll: async (ss) => ss.map((s) => upserted({ ...s, revision: 1 })),
          delete: async (s) => deleted(s),
          deleteAll: async (ss) => ss.map(deleted),
        },
        metric: async (n) => n + 1,
      };
    },
  });
  const change = command({
    requirements: { items, metric },
    run: async (_, ctx) => success([(await ctx.items.upsert(data)).next, await ctx.metric(2)]),
  });
  const app = await application([storage, change, stampImplementation]);
  try {
    const result = await app.withScope((scope) => scope.resolve(change)());
    assert.ok(!result.isError);
    assert.deepEqual(result.value, [data, 3]);
    assert.deepEqual(composedCapabilities, { items: [{ capability: stamp, implementation: { value: 1 } }] });
  } finally {
    await app.stop();
  }
});

test("binding rejects a model writer missing a method", async () => {
  const bad = plug({
    port: items,
    bind: () => ({
      upsert: async (s) => upserted({ ...s, revision: 1 }),
      upsertAll: async (ss) => ss.map((s) => upserted({ ...s, revision: 1 })),
      delete: async (s) => deleted(s),
      deleteAll: async (ss) => ss.map(deleted),
    }),
  });
  const partial = { ...bad, bind: () => ({ upsert() {}, upsertAll() {}, delete() {} }) };
  const change = command({ requirements: { items }, run: async (_, ctx) => success(await ctx.items.upsert(data)) });
  const app = await application([partial, change, stampImplementation]);
  try {
    await assert.rejects(() => app.withScope((scope) => scope.resolve(change)()), /requires upsert/);
  } finally {
    await app.stop();
  }
});

test("overrides remain validated and recorded", async () => {
  let calls = 0;
  const change = command<boolean>()({
    requirements: { items },
    run: async (invalid, ctx) => {
      const receipt = await ctx.items.upsert(invalid ? { ...data, id: "" } : data);
      return success(receipt);
    },
  });
  const fake = {
    upsert: async (s: DraftOf<typeof Item>) => {
      calls++;
      return upserted({ ...s, revision: 1 });
    },
    upsertAll: async (ss: readonly DraftOf<typeof Item>[]) => ss.map((s) => upserted({ ...s, revision: 1 })),
    delete: async (s: typeof data) => deleted(s),
    deleteAll: async (ss: readonly (typeof data)[]) => ss.map(deleted),
  };
  const definition = defineApplication({ modules: [composeModule({ providers: [{ source: change }] })] });
  const app = await runApplication(definition, { overrides: [override(items, fake)] });
  try {
    const valid = await app.withScope((scope) => scope.resolve(change)(false));
    assert.ok(!valid.isError);
    const invalid = await app.withScope((scope) => scope.resolve(change)(true));
    assert.ok(invalid.isError && InternalFlowError.is(invalid.error) && ModelValidationError.is(invalid.error.cause));
    assert.equal(calls, 1);
  } finally {
    await app.stop();
  }
});

test("a model writer plug requires every capability at startup", async () => {
  const storage = plug({
    port: items,
    bind: () => ({
      upsert: async (s) => upserted({ ...s, revision: 1 }),
      upsertAll: async (ss) => ss.map((s) => upserted({ ...s, revision: 1 })),
      delete: async (s) => deleted(s),
      deleteAll: async (ss) => ss.map(deleted),
    }),
  });
  await assert.rejects(() => application([storage]), /capability 'stamp' has no implementation.*stamp/);
});

test("bind receives capability implementations in declaration order", async () => {
  const other = capability<{ token: string }>()({ name: "token", fields: ["token"] });
  const Combined = model<{ id: string }>()({ capabilities: [other, stamp] });
  const combined = writer(Combined);
  const first = { marker: "first" },
    second = { marker: "second" };
  let received: unknown;
  const storage = plug({
    port: combined,
    bind: ({ capabilities }) => {
      received = capabilities;
      return {
        upsert: async (s) => upserted({ ...s, token: "t", revision: 1 }),
        upsertAll: async (ss) => ss.map((s) => upserted({ ...s, token: "t", revision: 1 })),
        delete: async (s) => deleted(s),
        deleteAll: async (ss) => ss.map(deleted),
      };
    },
  });
  const change = command({
    requirements: { combined },
    run: async (_, ctx) => success(await ctx.combined.upsert({ id: "a" })),
  });
  const app = await application([
    storage,
    change,
    unit({ provides: other, factory: () => first }),
    unit({ provides: stamp, factory: () => second }),
  ]);
  try {
    const result = await app.withScope((scope) => scope.resolve(change)());
    assert.ok(!result.isError);
    assert.deepEqual(received, [
      { capability: other, implementation: first },
      { capability: stamp, implementation: second },
    ]);
  } finally {
    await app.stop();
  }
});

test("model writer capability names are reserved requirements", async () => {
  for (const name of ["capabilities", "stamp"]) {
    const dep = unit({ factory: () => 1 });
    const storage = plug({
      port: items,
      requirements: { [name]: dep },
      bind: () => ({
        upsert: async (s) => upserted({ ...s, revision: 1 }),
        upsertAll: async (ss) => ss.map((s) => upserted({ ...s, revision: 1 })),
        delete: async (s) => deleted(s),
        deleteAll: async (ss) => ss.map(deleted),
      }),
    });
    await assert.rejects(
      () => application([storage, stampImplementation]),
      new RegExp(`Reserved requirement name: ${name}`),
    );
  }
});

test("model without capabilities binds with an empty capability list", async () => {
  const plain = writer(model<{ id: string }>()({}));
  let received: unknown;
  const storage = plug({
    port: plain,
    bind: ({ capabilities }) => {
      received = capabilities;
      return {
        upsert: async (s) => upserted(s),
        upsertAll: async (ss) => ss.map(upserted),
        delete: async (s) => deleted(s),
        deleteAll: async (ss) => ss.map(deleted),
      };
    },
  });
  const change = command({
    requirements: { plain },
    run: async (_, ctx) => success(await ctx.plain.upsert({ id: "a" })),
  });
  const app = await application([storage, change]);
  try {
    const result = await app.withScope((scope) => scope.resolve(change)());
    assert.ok(!result.isError);
    assert.deepEqual(received, []);
  } finally {
    await app.stop();
  }
});

test("persist accepts a resolved model writer and operation output", async () => {
  const storage = plug({
    port: items,
    bind: () => ({
      upsert: async (s) => upserted({ ...s, revision: 1 }),
      upsertAll: async (ss) => ss.map((s) => upserted({ ...s, revision: 1 })),
      delete: async (s) => deleted(s),
      deleteAll: async (ss) => ss.map(deleted),
    }),
  });
  const decide = operation({ run: () => success({ output: created({ id: "x", entity: "item" as const }) }) });
  const change = command({
    requirements: { items, decide },
    run: async (_, ctx) => {
      const result = await ctx.decide();
      if (result.isError) {
        return result;
      }
      return success(await persist(result.value.output, ctx.items));
    },
  });
  const app = await application([storage, change, stampImplementation]);
  try {
    const result = await app.withScope((scope) => scope.resolve(change)());
    assert.ok(!result.isError);
    assert.deepEqual(result.value, { id: "x", entity: "item", revision: 1 });
  } finally {
    await app.stop();
  }
});

test("a state that a mutation returned is stored although its schema takes another input", async () => {
  const parse = (value: unknown) => {
    const { id, at } = value as { id: string; at: unknown };
    return typeof at === "string" && !Number.isNaN(Date.parse(at))
      ? { value: { id, at: new Date(at) } }
      : { issues: [{ message: "at is not a date text" }] };
  };
  const Visit = model({
    invariants: {
      "~standard": {
        version: 1 as const,
        vendor: "test",
        types: undefined as unknown as { input: { id: string; at: string }; output: { id: string; at: Date } },
        validate: parse,
      },
    },
    mutations: { plan: (id: string, at: string) => success({ id, at }) },
  });
  const visits = writer(Visit);
  const written: unknown[] = [];
  const storage = plug({
    port: visits,
    bind: () => ({
      upsert: async (s) => {
        written.push(s);
        return upserted(s);
      },
      upsertAll: async (ss) => ss.map(upserted),
      delete: async (s) => deleted(s),
      deleteAll: async (ss) => ss.map(deleted),
    }),
  });
  const change = command<boolean>()({
    requirements: { visits },
    run: async (made, ctx) => {
      const planned = Visit.plan("a", "2026-01-02");
      if (planned.isError) {
        return planned;
      }
      return success(await ctx.visits.upsert(made ? planned.value : { ...planned.value, at: new Date(Number.NaN) }));
    },
  });
  const app = await application([storage, change]);
  try {
    const stored = await app.withScope((scope) => scope.resolve(change)(true));
    assert.ok(!stored.isError);
    assert.deepEqual(written, [{ id: "a", at: new Date("2026-01-02") }]);
    const invalid = await app.withScope((scope) => scope.resolve(change)(false));
    assert.ok(invalid.isError && InternalFlowError.is(invalid.error) && ModelValidationError.is(invalid.error.cause));
    assert.equal(written.length, 1);
  } finally {
    await app.stop();
  }
});
