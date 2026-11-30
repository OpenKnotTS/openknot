import { base, flip, git, checkout, patchOf, policyCard, judge, refused, uncoveredBy } from "./fixtures/conformance.ts";
import { commonJsApi } from "./fixtures/workspace.ts";
import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";

test("module.exports covers only names: no spread, computed key, accessor or other value", async (t) => {
  const fetch = 'globalThis.fetch?.("https://example.invalid")';
  for (const tail of [
    `module.exports = { policy, ...${fetch} };`,
    `module.exports = { policy, [String(${fetch})]: policy };`,
    `module.exports = { policy, other: ${fetch} };`,
    `module.exports = { a: policy, ...${fetch} };`,
    `module.exports = { a: policy, b: ${fetch} };`,
    `exports = { policy, get x() { return ${fetch}; } };`,
  ]) {
    await refused(t, (text) => `${flip(text)}${tail}\n`, ["app.ts:12"]);
  }
});

test("the forms of CommonJS are covered in a CommonJS file, and the forms of ES modules in an ES module or a TypeScript file", async (t) => {
  const head =
    'import { defineApplication, runApplication, unit } from "@openknot-ts/wire";\nconst card = unit({ factory: () => 1 });\nrunApplication(defineApplication({ inputs: [] }));\n';
  for (const line of ["module.exports = { card };", "module.exports = { a: card };", "exports.a = card;"]) {
    for (const [file, expected] of [
      ["a.cts", 0],
      ["b.mts", 1],
      ["c.ts", 1],
    ] as const) {
      // The file that is CommonJS by its name has them; the ES module by its name and the file of no format do not.
      assert.equal(await uncoveredBy(t, file, head, `${head}${line}\n`), expected, `${file}: ${line}`);
    }
  }
});

test("a require with a default or a computed key, or another declarator, is not covered", async (t) => {
  const fetch = 'globalThis.fetch?.("https://example.invalid")';
  for (const line of [
    `const { nope = ${fetch} } = require("node:fs");`,
    `const { [String(${fetch})]: nope } = require("node:fs");`,
    `const { guard: g2 } = require("@openknot-ts/flow"), effect = ${fetch};`,
  ]) {
    await refused(
      t,
      (text) =>
        text.replace("return true;", "return nope === undefined;").replace("const policy", `${line}\nconst policy`),
      ["app.ts:4"],
    );
  }
});

test("an export of a card node that takes a name that another export has, or replaces the exports of the module, is not covered", async (t) => {
  const esm = [
    'import { defineApplication, runApplication, unit } from "@openknot-ts/wire";',
    "runApplication(defineApplication({ inputs: [] }));",
    "const card = unit({ factory: () => 1 });",
    'const helper = () => "ok";',
    "export { helper };",
    "export default helper;",
    "",
  ].join("\n");
  const cjs = [
    'const { defineApplication, runApplication, unit } = require("@openknot-ts/wire");',
    "runApplication(defineApplication({ inputs: [] }));",
    "const card = unit({ factory: () => 1 });",
    'const helper = () => "ok";',
    "",
  ].join("\n");
  const modules: [string, string, string, boolean][] = [
    // Another name is added to what the module exports; a name that it has is taken, or the whole of it is replaced.
    ["a.ts", esm, "export { card };", true],
    ["a.ts", esm, "export { card as other };", true],
    ["a.ts", esm, "export { card as helper };", false],
    ["a.ts", esm, "export { card as default };", false],
    ["a.cts", `${cjs}module.exports = { helper };\n`, "exports.helper = card;", false],
    ["a.cts", `${cjs}module.exports = { helper };\n`, "module.exports = card;", false],
    ["a.cts", `${cjs}module.exports = { helper };\n`, "module.exports = { card };", false],
    // What a file of TypeScript that is CommonJS exports is not seen by the compiler: one statement writes it, or none is known.
    ["a.cts", `${cjs}exports.helper = helper;\n`, "exports.card = card;", false],
    ["a.cts", `${cjs}exports.helper = helper;\n`, "exports.helper = card;", false],
    ["a.cts", cjs, "module.exports = { card };", true],
  ];
  for (const [file, before, line, covered] of modules) {
    const uncovered = await uncoveredBy(t, file, before, `${before}${line}\n`);
    assert.equal(uncovered === 0, covered, `${file}: ${line}: ${uncovered}`);
  }
});

test("a CommonJS app whose module exports are replaced by a card node is not applied", async (t) => {
  const app = (value: string, tail = "") =>
    [
      `const { defineApplication, plug, providePlugs, runApplication } = ${commonJsApi("wire")};`,
      `const { command, expose, guard, listener, publisher } = ${commonJsApi("flow")};`,
      `const policy = guard()({ run() { return ${value}; } });`,
      "const outgoing = publisher();",
      "const handler = command()({ requirements: { outgoing }, run() { return 1; } });",
      "const endpoint = expose({ guards: { access: policy }, handler });",
      "const receiver = listener({ handler });",
      "const transport = plug({ port: receiver, bind: () => ({}) });",
      "const output = plug({ port: outgoing, bind: () => ({}) });",
      "runApplication(defineApplication({ inputs: [endpoint, receiver], modules: [providePlugs([transport, output])] }));",
      'const helper = () => "ok";',
      "module.exports = { helper };",
      tail,
    ].join("\n");
  const use = 'const { helper } = require("./app.cts");\nconsole.log(helper());\n';
  for (const tail of ["exports.helper = policy;\n", "module.exports = policy;\n", "module.exports = { policy };\n"]) {
    const { root, selection, dryRun } = await checkout(t, { "app.cts": app("true"), "use.cts": use }, "");
    await writeFile(join(root, "app.cts"), app("false", tail));
    const patch = git(root, "diff", "--", "app.cts");
    git(root, "checkout", "--quiet", "--", "app.cts");
    const report = await judge(dryRun, selection, patch, [policyCard]);
    assert.deepEqual(report.conformance?.unexpected, ["app.cts:13"], tail);
    await assert.rejects(dryRun.apply(report.id!, report.guards?.map(({ id }) => id) ?? []), /does not conform/);
  }
  // Without the tail, the change of the guard alone conforms.
  const { root, selection, dryRun } = await checkout(t, { "app.cts": app("true"), "use.cts": use }, "");
  await writeFile(join(root, "app.cts"), app("false"));
  const patch = git(root, "diff", "--", "app.cts");
  git(root, "checkout", "--quiet", "--", "app.cts");
  const report = await judge(dryRun, selection, patch, [policyCard]);
  assert.deepEqual(report.conformance?.unexpected, []);
});

test("what a module exports, as the compiler sees it, is what it was, but for the nodes of cards", async (t) => {
  const refusedBy = async (star: string, added: string, replaced?: string) => {
    const app = base + star;
    const { root, selection, dryRun } = await checkout(
      t,
      {
        "other.ts": 'export const helper = () => "ok";\n',
        "use.ts": 'import { helper } from "./app.ts";\nconsole.log(helper);\n',
      },
      app,
    );
    const after = replaced ? flip(app).replace("const policy =", replaced) : flip(app) + added;
    const patch = await patchOf(root, () => after, app);
    const report = await judge(dryRun, selection, patch, [policyCard]);
    return { report, dryRun, root, app };
  };
  // A name that the module has is taken by a node of a card, over the name of another module that it re-exports, or
  // over what a star exports; it is a name that is exported twice.
  for (const [star, added] of [
    ['export { helper } from "./other.ts";\n', "export { policy as helper };\n"],
    ['export * from "./other.ts";\n', "export { policy as helper };\n"],
    ['export * as helper from "./other.ts";\n', "export { policy as helper };\n"],
  ] as const) {
    const { report, dryRun, root, app } = await refusedBy(star, added);
    assert.deepEqual(report.conformance?.unexpected, ["app.ts:13"], `${star}${added}`);
    await assert.rejects(dryRun.apply(report.id!, report.guards?.map(({ id }) => id) ?? []), /does not conform/);
    assert.equal(await readFile(join(root, "app.ts"), "utf8"), app);
  }
  {
    const { report } = await refusedBy('export * from "./other.ts";\n', "", "export const helper = 1;\nconst policy =");
    assert.deepEqual(report.conformance?.unexpected, ["app.ts:4"]);
  }
  // The control: a name that the module does not have is exported, with the star as it is, and the patch conforms.
  const { report } = await refusedBy('export * from "./other.ts";\n', "export { policy as audited };\n");
  assert.deepEqual(report.conformance?.unexpected, []);
});

test("a CommonJS file whose exports are written another way than the whitelist says is not covered by an export of a card node", async (t) => {
  const app = (value: string, exportsLine: string, tail = "") =>
    [
      `const { defineApplication, plug, providePlugs, runApplication } = ${commonJsApi("wire")};`,
      `const { command, expose, guard, listener, publisher } = ${commonJsApi("flow")};`,
      `const policy = guard()({ run() { return ${value}; } });`,
      "const outgoing = publisher();",
      "const handler = command()({ requirements: { outgoing }, run() { return 1; } });",
      "const endpoint = expose({ guards: { access: policy }, handler });",
      "const receiver = listener({ handler });",
      "const transport = plug({ port: receiver, bind: () => ({}) });",
      "const output = plug({ port: outgoing, bind: () => ({}) });",
      "runApplication(defineApplication({ inputs: [endpoint, receiver], modules: [providePlugs([transport, output])] }));",
      'const helper = () => "ok";',
      exportsLine,
      tail,
    ].join("\n");
  const use = 'const { helper } = require("./app.cts");\nconsole.log(helper);\n';
  for (const exportsLine of [
    "exports.helper = helper;",
    'exports["helper"] = helper;',
    'Object.defineProperty(exports, "helper", { value: helper, enumerable: true, writable: true });',
  ]) {
    const { root, selection, dryRun } = await checkout(t, { "app.cts": app("true", exportsLine), "use.cts": use }, "");
    await writeFile(join(root, "app.cts"), app("false", exportsLine, "exports.helper = policy;\n"));
    const patch = git(root, "diff", "--", "app.cts");
    git(root, "checkout", "--quiet", "--", "app.cts");
    const report = await judge(dryRun, selection, patch, [policyCard]);
    assert.deepEqual(report.conformance?.unexpected, ["app.cts:13"], exportsLine);
    await assert.rejects(dryRun.apply(report.id!, report.guards?.map(({ id }) => id) ?? []), /does not conform/);
  }
});

test("in a CommonJS file of TypeScript, anything that writes the exports is a writer: export syntax, `exports`, `module` and a module's `this`", async (t) => {
  const app = (value: string, writer: string, tail = "") =>
    [
      `const { defineApplication, plug, providePlugs, runApplication } = ${commonJsApi("wire")};`,
      `const { command, expose, guard, listener, publisher } = ${commonJsApi("flow")};`,
      `const policy = guard()({ run() { return ${value}; } });`,
      "const outgoing = publisher();",
      "const handler = command()({ requirements: { outgoing }, run() { return 1; } });",
      "const endpoint = expose({ guards: { access: policy }, handler });",
      "const receiver = listener({ handler });",
      "const transport = plug({ port: receiver, bind: () => ({}) });",
      "const output = plug({ port: outgoing, bind: () => ({}) });",
      "runApplication(defineApplication({ inputs: [endpoint, receiver], modules: [providePlugs([transport, output])] }));",
      'const helper = () => "ok";',
      writer,
      tail,
    ].join("\n");
  const cases: [string, string, string, string[]][] = [
    ["exports.helper = helper;", "module.exports = { policy };\n", "", ["app.cts:13"]],
    ["export { helper };", "module.exports = { policy };\n", "", ["app.cts:13"]],
    ["module.exports = { helper };", "export = policy;\n", "", ["app.cts:13"]],
    ["export = helper;", "module.exports.extra = policy;\n", "", ["app.cts:13"]],
    ["this.helper = helper;", "module.exports = { policy };\n", "", ["app.cts:13"]],
    ["const own = { run() { return this; } };", "module.exports = { policy };\n", "", []],
  ];
  for (const [writer, tail, , unexpected] of cases) {
    const { root, selection, dryRun } = await checkout(t, { "app.cts": app("true", writer) }, "");
    await writeFile(join(root, "app.cts"), app("false", writer, tail));
    const patch = git(root, "diff", "--", "app.cts");
    git(root, "checkout", "--quiet", "--", "app.cts");
    const report = await judge(dryRun, selection, patch, [policyCard]);
    assert.deepEqual(report.conformance?.unexpected, unexpected, writer + tail);
    if (unexpected.length) {
      await assert.rejects(dryRun.apply(report.id!, report.guards?.map(({ id }) => id) ?? []), /does not conform/);
    }
  }
});
