import { VersionConflict } from "../src/index.ts";
import { isExpectedError } from "@openknot-ts/behavior";
import assert from "node:assert/strict";
import { test } from "node:test";

test("a VersionConflict names the target, id and expected version", () => {
  const conflict = VersionConflict("roles", "r1", 3);
  assert.ok(VersionConflict.is(conflict));
  assert.deepEqual([conflict.target, conflict.id, conflict.expectedVersion], ["roles", "r1", 3]);
  assert.equal(conflict.message, "Version conflict on roles r1: expected version 3");
  assert.ok(!VersionConflict.is(new Error("other")));
});

test("a composite identity names every key column", () => {
  const conflict = VersionConflict("roles", { tenant: "t1", id: 7n }, 2);
  assert.deepEqual(conflict.id, { tenant: "t1", id: 7n });
  assert.equal(conflict.message, "Version conflict on roles tenant=t1, id=7: expected version 2");
});

test("a scalar key, and the scalars of a composite one, are named by their own text", () => {
  const at = new Date(Date.UTC(2026, 10, 21, 12));
  assert.equal(
    VersionConflict("events", at, 1).message,
    `Version conflict on events ${String(at)}: expected version 1`,
  );
  assert.equal(VersionConflict("flags", true, 1).message, "Version conflict on flags true: expected version 1");
  const mixed = VersionConflict("roles", { tenant: "t1", at }, 1);
  assert.equal(mixed.message, `Version conflict on roles tenant=t1, at=${String(at)}: expected version 1`);
});

test("a VersionConflict is declared expected, as an anticipated outcome", () => {
  assert.ok(isExpectedError(VersionConflict("roles", "r1", 1)));
});
