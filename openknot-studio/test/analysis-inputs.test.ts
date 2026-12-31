import { Inputs } from "../src/analysis-inputs.ts";
import { withStaticTargets } from "../src/static-graph.ts";
import { targetIndex } from "../src/target-index.ts";
import { files } from "./fixtures/discovery.ts";
import { moduleManifest, temporaryWorkspace } from "./fixtures/workspace.ts";
import assert from "node:assert/strict";
import { chmod, mkdir, rm, symlink, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import type { TestContext } from "node:test";

/** A folder that is two below the folder of the test, so that there are folders above it that the test may write to. */
async function nested(t: TestContext) {
  const top = await temporaryWorkspace(t, "analysis-inputs-");
  const root = join(top, "a", "b");
  await mkdir(root, { recursive: true });
  return { top, middle: join(top, "a"), root };
}

test("a file that was edited, and one that was deleted, are changes", async (t) => {
  const { root } = await nested(t);
  const edited = join(root, "edited.ts");
  const deleted = join(root, "deleted.ts");
  await writeFile(edited, "export const one = 1;\n");
  await writeFile(deleted, "export const two = 2;\n");
  const inputs = new Inputs(root);
  inputs.add(edited);
  inputs.add(deleted);
  assert.equal(inputs.changed(), false);

  await writeFile(edited, "export const one = 100;\n");
  assert.equal(inputs.changed(), true);
  const again = new Inputs(root);
  again.add(deleted);
  assert.equal(again.changed(), false);
  await rm(deleted);
  assert.equal(again.changed(), true);
});

test("a path that was missing and appears is a change, a configuration above the folder included", async (t) => {
  const { middle, root } = await nested(t);
  const inputs = new Inputs(root);
  inputs.add(join(root, "later.ts"));
  assert.equal(inputs.changed(), false);
  await writeFile(join(middle, "tsconfig.json"), "{}");
  assert.equal(inputs.changed(), true);

  const second = new Inputs(root);
  assert.equal(second.changed(), false);
  await writeFile(join(root, "later.ts"), "export {};\n");
  assert.equal(second.changed(), false, "a file that nothing read is no input");
  second.add(join(root, "later.ts"));
  await writeFile(join(root, "later.ts"), "export const changed = 1;\n");
  assert.equal(second.changed(), true);
});

test("a lockfile and the record of what is installed are inputs when they are rewritten", async (t) => {
  const { middle, root } = await nested(t);
  await mkdir(join(middle, "node_modules"));
  await writeFile(join(middle, "pnpm-lock.yaml"), "lockfileVersion: '9.0'\n");
  await writeFile(join(middle, "node_modules", ".modules.yaml"), "layoutVersion: 5\n");
  const lock = new Inputs(root);
  assert.equal(lock.changed(), false);
  await writeFile(join(middle, "pnpm-lock.yaml"), "lockfileVersion: '9.0'\nimporters: {}\n");
  assert.equal(lock.changed(), true);

  // Each package manager writes another file when it installs: pnpm, npm, Yarn 2 and later, Yarn 1.
  for (const record of [".modules.yaml", ".package-lock.json", ".yarn-state.yml", ".yarn-integrity"]) {
    const installed = new Inputs(root);
    assert.equal(installed.changed(), false);
    await writeFile(join(middle, "node_modules", record), "layoutVersion: 5\nhoistPattern: []\n");
    assert.equal(installed.changed(), true, record);
  }
});

test("a generated module and its source map are inputs of the index, whether or not they are there", async (t) => {
  const { root } = await nested(t);
  const consumer = join(root, "consumer.ts");
  const source = join(root, "value.ts");
  await writeFile(consumer, 'import { value } from "./dist/value.js";\nexport { value };\n');
  await writeFile(source, "export const value = 1;\n");
  await mkdir(join(root, "dist"));
  const map = JSON.stringify({ version: 3, sources: ["../value.ts"], mappings: "" });
  for (const [name, text] of [
    ["value.js", "export const value = 1;\n//# sourceMappingURL=value.js.map\n"],
    ["value.js.map", map],
    ["value.js.map", map.replace("../value.ts", "../consumer.ts")],
  ] as const) {
    const inputs = new Inputs(root);
    targetIndex([consumer, source], inputs);
    assert.equal(inputs.changed(), false);
    await writeFile(join(root, "dist", name), text);
    assert.equal(inputs.changed(), true, `${name}: ${text}`);
  }
});

test("what an import would lead to is an input while it leads nowhere", async (t) => {
  const lib = { "node_modules/lib/package.json": '{ "name": "lib", "exports": { "./*": "./dist/*.js" } }' };
  for (const [specifier, before, appears] of [
    ["lib/x", {}, "node_modules/lib/package.json"],
    ["lib/x", {}, "../node_modules/lib/package.json"],
    ["@scope/lib", { "node_modules/@scope/other/package.json": "{}" }, "node_modules/@scope/lib/package.json"],
    ["@openknot-ts/flow", {}, "node_modules/@openknot-ts/flow/package.json"],
    ["lib/x", lib, "node_modules/lib/dist/x.js"],
    ["lib/x", { ...lib, "node_modules/lib/dist/y.js": "" }, "node_modules/lib/dist/x.js"],
    ["lib/x", { "node_modules/lib/package.json": '{ "name": "lib" }' }, "node_modules/lib/x.js"],
    ["lib", { "node_modules/lib/package.json": '{ "main": "./out/main" }' }, "node_modules/lib/out/main.js"],
    ["./dist/x.js", { "dist/y.js": "" }, "dist/x.js"],
    ["./dist/x", { "dist/x/y.js": "" }, "dist/x/index.js"],
    ["#x", { "package.json": '{ "imports": { "#x": "./dist/x.js" } }' }, "dist/x.js"],
  ] as [string, Record<string, string>, string][]) {
    const { root } = await nested(t);
    await files(root, {
      "app.cts": `import { command } from "${specifier}";\nexport const c = command({ run() {} });\n`,
      ...before,
    });
    await withStaticTargets(root, undefined, async (targets, describe, _importers, _inspect, _containersOf, inputs) => {
      targets.forEach(describe);
      assert.equal(inputs.changed(), false, `${specifier} is not there`);
      await files(root, { [appears]: "" });
      assert.equal(inputs.changed(), true, `${specifier}: ${appears}`);
    });
  }
});

test("a link that points to another folder is a change", async (t) => {
  const { top, root } = await nested(t);
  for (const name of ["one", "two"]) {
    await mkdir(join(top, name));
    await writeFile(join(top, name, "package.json"), `{"name":"${name}"}`);
  }
  const link = join(root, "linked");
  await symlink(join(top, "one"), link);
  const inputs = new Inputs(root);
  inputs.add(join(link, "package.json"));
  assert.equal(inputs.changed(), false);
  await unlink(link);
  await symlink(join(top, "two"), link);
  assert.equal(inputs.changed(), true);
});

test("a file that the compiler reads in a hidden folder is an input", async (t) => {
  const { root } = await nested(t);
  await writeFile(join(root, "package.json"), moduleManifest);
  await writeFile(
    join(root, "tsconfig.json"),
    JSON.stringify({ extends: join(import.meta.dirname, "../../tsconfig.base.json"), include: ["**/*.ts"] }),
  );
  await mkdir(join(root, ".hidden"));
  await writeFile(join(root, ".hidden", "dep.ts"), "export const dep = 1;\n");
  await writeFile(
    join(root, "app.ts"),
    `import { expose } from "@openknot-ts/flow";\nimport { dep } from "./.hidden/dep.js";\nexport const endpoint = expose({});\nvoid dep;\n`,
  );
  await mkdir(join(root, "node_modules", "@openknot-ts"), { recursive: true });
  for (const name of ["flow", "wire", "behavior"]) {
    await symlink(
      join(import.meta.dirname, "../..", `openknot-${name}`),
      join(root, "node_modules", "@openknot-ts", name),
    );
  }
  const inputs = await withStaticTargets(
    root,
    undefined,
    (_targets, _describe, _importers, _inspect, _containers, read) => read,
  );
  assert.equal(inputs.changed(), false);
  await writeFile(join(root, ".hidden", "dep.ts"), "export const dep = 100000;\n");
  assert.equal(inputs.changed(), true);
});

test("a folder that is deleted, and one that cannot be searched, do not make the check fail", async (t) => {
  const { top, root } = await nested(t);
  const gone = join(root, "gone");
  await mkdir(gone);
  await writeFile(join(gone, "file.ts"), "export {};\n");
  const target = join(top, "target");
  const locked = join(target, "locked");
  await mkdir(locked, { recursive: true });
  await writeFile(join(locked, "file.ts"), "export {};\n");
  await symlink(target, join(root, "linked"));
  const inputs = new Inputs(root);
  inputs.add(gone);
  inputs.add(join(gone, "file.ts"));
  inputs.add(join(root, "linked", "locked", "file.ts"));
  assert.equal(inputs.changed(), false);

  await chmod(locked, 0o000);
  try {
    await rm(gone, { recursive: true });
    // The folder that cannot be searched is a value of its own, and the folder that is gone is a change.
    assert.equal(inputs.changed(), true);
    const again = new Inputs(root);
    again.add(join(root, "linked", "locked", "file.ts"));
    assert.equal(again.changed(), false);
  } finally {
    await chmod(locked, 0o700);
  }
});
