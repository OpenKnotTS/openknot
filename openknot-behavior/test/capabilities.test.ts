import { capability, model, success } from "../src/index.ts";
import { ValidateModel } from "../src/internal/model-validation.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import { z } from "zod";

const stamp = capability<{ revision: number }>()({ name: "stamp", fields: ["revision"] });
test("capability fields survive strict schema validation and normalization", () => {
  const Item = model({
    invariants: z.strictObject({ name: z.string().trim() }).readonly(),
    capabilities: [stamp],
    mutations: {
      change: (state: { name: string; revision?: number }) => success(state),
    },
  });
  const result = Item.change({ name: " item ", revision: 2 });
  assert.ok(!result.isError);
  assert.deepEqual(result.value, { name: "item", revision: 2 });
  assert.ok(Object.isFrozen(result.value));
  assert.ok(Object.isFrozen(Item.capabilities));
  assert.throws(() => model({ invariants: z.object({}), capabilities: [stamp, stamp] }), /Duplicate capability/);
});
test("models without capabilities retain schema behavior", () => {
  const Item = model({
    invariants: z.object({ name: z.string() }),
    mutations: { create: () => success({ name: "x", extra: 1 }) },
  });
  assert.deepEqual(Item.create(), success({ name: "x" }));
  assert.deepEqual(Item.capabilities, []);
});

test("shared model validation strips capability fields and preserves returned errors", () => {
  const Item = model({ invariants: z.strictObject({ name: z.string().min(1) }), capabilities: [stamp] });
  const valid = Item[ValidateModel]({ name: "item", revision: 2 });
  assert.deepEqual(valid, success({ name: "item", revision: 2 }));
  const invalid = Item[ValidateModel]({ name: "", revision: 2 });
  assert.ok(invalid.isError);
  assert.equal(invalid.error.name, "ModelValidationError");
});
test("a mutation or query named capabilities or name names the member it conflicts with", () => {
  for (const kind of ["mutations", "queries"] as const) {
    const single = kind === "mutations" ? "mutation" : "query";
    const definition = (name: string) => ({ [name]: () => (kind === "mutations" ? success({}) : 1) });
    assert.throws(
      () => model({ invariants: z.object({}), [kind]: definition("capabilities") } as never),
      new TypeError(`Model ${single} 'capabilities' conflicts with the model's capabilities.`),
    );
    assert.throws(
      () => model({ invariants: z.object({}), [kind]: definition("name") } as never),
      new TypeError(`Model ${single} 'name' conflicts with the model's diagnostic name.`),
    );
  }
});
