import { versioned, versioning } from "../src/index.ts";
import { isCapability, model, success } from "@openknot-ts/behavior";
import assert from "node:assert/strict";
import { test } from "node:test";

test("versioning declares a stable capability and keeps its field out of invariants", () => {
  assert.equal(versioned(), versioning);
  assert.ok(isCapability(versioning));
  assert.equal(versioning.name, "versioning");
  assert.deepEqual(versioning.fields, ["version"]);
  let inspected: unknown;
  const Item = model<{ id: string }>()({
    capabilities: [versioned()],
    invariants: (state) => {
      inspected = state;
      return success();
    },
    mutations: { change: (state: { id: string; version?: number }) => success(state) },
  });
  assert.deepEqual(Item.change({ id: "a", version: 3 }), success({ id: "a", version: 3 }));
  assert.deepEqual(inspected, { id: "a" });
});
