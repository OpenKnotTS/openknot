import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { test } from "node:test";

test("plugs keep guard declarations inside Flow", () => {
  const plugs = new URL("../../plugs/", import.meta.url);
  const packages = readdirSync(plugs);
  assert.ok(packages.length);
  for (const plug of packages) {
    const sources = new URL(`${plug}/src/`, plugs);
    for (const name of readdirSync(sources, { recursive: true, encoding: "utf8" }).filter((file) =>
      file.endsWith(".ts"),
    )) {
      const source = readFileSync(new URL(name, sources), "utf8");
      assert.doesNotMatch(source, /\bguards\s*:|\bguardInputs\s*:|\/guards(?:\.ts)?["']/, `${plug}/src/${name}`);
    }
  }
});
