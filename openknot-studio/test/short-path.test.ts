import { shortPath } from "../src/short-path.ts";
import assert from "node:assert/strict";
import { test } from "node:test";

test("a path is shown with every directory but the last as its first character", () => {
  assert.equal(shortPath("apps/services/test/index.ts"), "a/s/test/index.ts");
  assert.equal(shortPath("a/b/test/index.ts"), "a/b/test/index.ts");
  assert.equal(shortPath("packages/core/deep/er/src/index.ts"), "p/c/d/e/src/index.ts");
  assert.equal(shortPath("src/index.ts"), "src/index.ts");
  assert.equal(shortPath("index.ts"), "index.ts");
  assert.equal(shortPath(""), "");
});

test("a place, which is a path and a line, is shown the same way", () => {
  assert.equal(shortPath("apps/services/src/main.ts:12"), "a/s/src/main.ts:12");
  assert.equal(shortPath("src/main.ts:12"), "src/main.ts:12");
});
