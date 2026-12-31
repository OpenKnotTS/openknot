import { commonJsReference, declaredApi, indexCallSymbols, openKnotApi, symbolAt } from "../src/api-symbols.ts";
import { analysisSnapshot, commonjsModule } from "../src/commonjs-snapshot.ts";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import type { TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { isCallExpression, isExpressionStatement, isVoidExpression } from "typescript/unstable/ast";
import type { CallExpression, Node } from "typescript/unstable/ast";

async function installWire(root: string, types = "export declare function runApplication(value: unknown): void;") {
  const pkg = join(root, "node_modules/@openknot-ts/wire");
  await mkdir(pkg, { recursive: true });
  await writeFile(join(pkg, "package.json"), JSON.stringify({ name: "@openknot-ts/wire", types: "index.d.ts" }));
  await writeFile(join(pkg, "index.d.ts"), types);
  await writeFile(join(pkg, "index.js"), "exports.runApplication = function runApplication() {};");
}

test("call lookups share one batch and retain missing symbols and shadowed bindings", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "studio-api-calls-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const file = join(root, "main.ts");
  await writeFile(
    file,
    `const run = () => 1;
const api = { run };
run(); missing(); api.run(); api["run"]();
{ const run = () => 2; run(); }`,
  );
  const { close, projectForFile } = analysisSnapshot([file]);
  try {
    const project = projectForFile(file)!;
    const calls: CallExpression[] = [];
    const visit = (node: Node): void => {
      if (isCallExpression(node)) {
        calls.push(node);
      }
      node.forEachChild(visit);
    };
    visit(project.program.getSourceFile(file)!);
    const expected = calls.map((call) => project.checker.getSymbolAtLocation(call.expression));
    const lookup = t.mock.method(project.checker, "getSymbolAtLocation");
    indexCallSymbols(project, calls);
    indexCallSymbols(project, calls);
    const symbols = calls.map((call) => symbolAt(project, call.expression));
    assert.deepEqual(symbols, expected);
    assert.equal(symbols[1], undefined);
    assert.notEqual(symbols[0], symbols[4]);
    assert.equal(lookup.mock.callCount(), 1);
  } finally {
    close();
  }
});

test("only potential definition factories require call inference, including overloads and generic returns", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "studio-api-signatures-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await installWire(root, 'export interface Unit { readonly kind: "unit" }');
  await writeFile(
    join(root, "factory.d.ts"),
    `import type { Unit } from "@openknot-ts/wire";
interface Box<T> { value: T }
export declare function box<T>(value: T): Box<T>;
export declare function select(value: false): Box<number>;
export declare function select(value: true): Unit;
export declare function choose<T extends boolean>(value: T): T extends true ? Unit : Box<number>;
export declare function identity<T>(value: T): T;
export declare const unit: Unit;`,
  );
  const file = join(root, "main.ts");
  await writeFile(
    file,
    `import { box, select, choose, identity, unit } from "./factory";
function local() { return unit; }
local(); box(1); box(unit); select(false); select(true); choose(false); choose(true); identity(1); identity(unit);`,
  );
  const { close, projectForFile } = analysisSnapshot([file]);
  try {
    const project = projectForFile(file)!;
    const inference = t.mock.method(project.checker, "getResolvedSignature");
    const units: string[] = [];
    const visit = (node: Node): void => {
      if (isCallExpression(node) && declaredApi(project, node)?.name === "unit") {
        units.push(node.getText());
      }
      node.forEachChild(visit);
    };
    visit(project.program.getSourceFile(file)!);
    assert.deepEqual(units, ["select(true)", "choose(true)", "identity(unit)"]);
    assert.deepEqual(
      inference.mock.calls.map(({ arguments: [call] }) => call.getText()),
      ["select(false)", "select(true)", "choose(false)", "choose(true)", "identity(1)", "identity(unit)"],
    );
  } finally {
    close();
  }
});

test("resolves API symbols through aliases and re-exports, excluding shadows", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "studio-api-symbols-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await installWire(root);
  await writeFile(join(root, "barrel.ts"), 'export { runApplication as start } from "@openknot-ts/wire";');
  const file = join(root, "main.ts");
  await writeFile(
    file,
    'import { start as launch } from "./barrel";\nimport * as wire from "@openknot-ts/wire";\nconst alias = launch; let mutable = launch;\nconst { runApplication: boot } = wire; const { runApplication } = wire; const api = { start: launch }; const changed = { start: launch }; changed.start = () => {};\nlaunch({}); (alias as typeof alias)({}); boot({}); runApplication({}); api.start({}); changed.start({}); mutable({});\nfunction f(launch: () => void) { launch(); }',
  );
  await writeFile(
    join(root, "tsconfig.json"),
    JSON.stringify({ compilerOptions: { moduleResolution: "bundler", module: "esnext" }, include: ["*.ts"] }),
  );
  const { close, snapshot } = analysisSnapshot([file]);
  try {
    const project = snapshot.getDefaultProjectForFile(file)!;
    const source = project.program.getSourceFile(file)!;
    const found: ({ package: string; name: string } | undefined)[] = [];
    const visit = (node: Node): void => {
      if (isCallExpression(node)) {
        found.push(openKnotApi(project, node.expression));
      }
      node.forEachChild(visit);
    };
    visit(source);
    assert.deepEqual(found, [
      { package: "@openknot-ts/wire", name: "runApplication" },
      { package: "@openknot-ts/wire", name: "runApplication" },
      { package: "@openknot-ts/wire", name: "runApplication" },
      { package: "@openknot-ts/wire", name: "runApplication" },
      { package: "@openknot-ts/wire", name: "runApplication" },
      undefined,
      { package: "@openknot-ts/wire", name: "runApplication" },
      undefined,
    ]);
  } finally {
    close();
  }
});

test("typed object aliases resolve their initializer but reject a mutated property", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "studio-api-typed-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await installWire(root);
  const file = join(root, "main.ts");
  await writeFile(
    file,
    `import * as wire from "@openknot-ts/wire";
const good: { start: typeof wire.runApplication } = { start: wire.runApplication };
const bad: { start: typeof wire.runApplication } = { start: wire.runApplication }; const alias = bad; alias["start"] = () => {};
good.start({}); bad.start({});`,
  );
  const { close, snapshot } = analysisSnapshot([file]);
  try {
    const project = snapshot.getDefaultProjectForFile(file)!;
    const calls: boolean[] = [];
    const visit = (node: Node): void => {
      if (isCallExpression(node) && node.expression.getText().endsWith(".start")) {
        calls.push(!!openKnotApi(project, node.expression));
      }
      node.forEachChild(visit);
    };
    visit(project.program.getSourceFile(file)!);
    assert.deepEqual(calls, [true, false]);
  } finally {
    close();
  }
});

test("property mutations are evaluated before the call without executing nested functions", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "studio-api-order-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await installWire(root);
  const file = join(root, "main.ts");
  await writeFile(
    file,
    `import { runApplication } from "@openknot-ts/wire";
const replaced = { launch: runApplication }; Object.assign(replaced, { launch: () => undefined }); replaced.launch({});
const later = { launch: runApplication }; later.launch({}); Object.assign(later, { launch: () => undefined });
const untouched = { launch: runApplication }; function unused() { Object.assign(untouched, { launch: () => undefined }); } untouched.launch({});
const read = { launch: runApplication }; Object.keys(read); read.launch({});
const swapped = { launch: runApplication }; function swap() { swapped.launch = () => {}; } swap(); swapped.launch({});
const swappedLate = { launch: runApplication }; swapLate(); swappedLate.launch({}); function swapLate() { swappedLate["launch"] = () => {}; }
const captured = { launch: runApplication }; const { launch: saved } = captured; captured.launch = () => {}; saved({});
const escaped = { launch: runApplication }; declare function change(x: unknown): void; change(escaped); escaped.launch({});`,
  );
  const { close, snapshot } = analysisSnapshot([file]);
  try {
    const project = snapshot.getDefaultProjectForFile(file)!;
    const source = project.program.getSourceFile(file)!;
    const calls: (boolean | undefined)[] = [];
    const visit = (node: Node): void => {
      if (
        isCallExpression(node) &&
        (node.expression.getText().endsWith(".launch") || node.expression.getText() === "saved")
      ) {
        calls.push(!!openKnotApi(project, node.expression));
      }
      node.forEachChild(visit);
    };
    visit(source);
    assert.deepEqual(calls, [false, true, true, true, false, false, true, false]);
  } finally {
    close();
  }
});

test("a write from another file of the program replaces an exported API property", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "studio-api-cross-file-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await installWire(root);
  await writeFile(
    join(root, "api.ts"),
    `import { runApplication } from "@openknot-ts/wire";
export const replaced = { launch: runApplication }; export const assigned = { launch: runApplication };
export const untouched = { launch: runApplication }; export const passed = { launch: runApplication };`,
  );
  await writeFile(
    join(root, "other.ts"),
    `import { replaced, assigned, passed } from "./api.ts"; declare function change(x: unknown): void;
replaced.launch = () => {}; Object.assign(assigned, { launch: () => undefined }); change(passed);`,
  );
  await writeFile(join(root, "unrelated.ts"), `import { untouched } from "./api.ts"; untouched.launch = () => {};`);
  await writeFile(join(root, "tsconfig.json"), JSON.stringify({ include: ["*.ts"] }));
  const file = join(root, "main.ts");
  await writeFile(
    file,
    `import { replaced, assigned, untouched, passed } from "./api.ts"; import "./other.ts";
replaced.launch({}); assigned.launch({}); untouched.launch({}); passed.launch({});`,
  );
  await writeFile(
    join(root, "tsconfig.json"),
    JSON.stringify({
      compilerOptions: {
        moduleResolution: "bundler",
        module: "esnext",
        allowImportingTsExtensions: true,
        noEmit: true,
      },
      include: ["*.ts"],
    }),
  );
  const { close, snapshot } = analysisSnapshot([file]);
  try {
    const project = snapshot.getDefaultProjectForFile(file)!;
    const found: boolean[] = [];
    const visit = (node: Node): void => {
      if (isCallExpression(node) && node.expression.getText().endsWith(".launch")) {
        found.push(!!openKnotApi(project, node.expression));
      }
      node.forEachChild(visit);
    };
    visit(project.program.getSourceFile(file)!);
    assert.deepEqual(found, [false, false, true, false]);
  } finally {
    close();
  }
});

test("runtime module loading respects TypeScript emit and executable require", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "studio-runtime-imports-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await installWire(root);
  await writeFile(
    join(root, "api.ts"),
    `import { runApplication } from "@openknot-ts/wire"; export const api = { launch: runApplication };`,
  );
  await writeFile(
    join(root, "mutate.cts"),
    `import { api } from "./api.js"; api.launch = () => {}; export type T = number; export const marker = 1;`,
  );
  const file = join(root, "main.ts");
  const cases = [
    { load: `import { type T } from "./mutate.cjs";`, verbatim: false, expected: true },
    { load: `import { type T } from "./mutate.cjs";`, verbatim: true, expected: false },
    { load: `import "./mutate.cjs";`, verbatim: false, expected: false },
    { load: `import { marker } from "./mutate.cjs"; void marker;`, verbatim: false, expected: false },
    { load: `function unused() { require("./mutate.cjs"); }`, verbatim: false, expected: true },
    { load: `if (false) require("./mutate.cjs");`, verbatim: false, expected: true },
    { load: `function load() { require("./mutate.cjs"); } load();`, verbatim: false, expected: false },
    { load: `import x = require("./mutate.cjs"); void x.marker;`, verbatim: false, expected: false },
  ];
  for (const entry of cases) {
    await writeFile(
      join(root, "tsconfig.json"),
      JSON.stringify({
        compilerOptions: { module: "nodenext", moduleResolution: "nodenext", verbatimModuleSyntax: entry.verbatim },
        include: ["*.ts", "*.cts"],
      }),
    );
    await writeFile(file, `import { api } from "./api.js"; ${entry.load} api.launch({});`);
    const { close, snapshot } = analysisSnapshot([file, join(root, "api.ts"), join(root, "mutate.cts")]);
    try {
      const project = snapshot.getDefaultProjectForFile(file)!;
      let found: boolean | undefined;
      const visit = (node: Node): void => {
        if (isCallExpression(node) && node.expression.getText() === "api.launch") {
          found = !!openKnotApi(project, node.expression);
        }
        node.forEachChild(visit);
      };
      visit(project.program.getSourceFile(file)!);
      assert.equal(found, entry.expected, entry.load + ` verbatim=${entry.verbatim}`);
    } finally {
      close();
    }
  }
});

test("only the module system's require loads an OpenKnot package", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "studio-api-require-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await installWire(root);
  await writeFile(join(root, "local.cjs"), "exports.runApplication = () => {};\n");
  await writeFile(
    join(root, "tsconfig.json"),
    JSON.stringify({ compilerOptions: { moduleResolution: "bundler", module: "esnext" }, include: ["*.ts"] }),
  );
  const outcomes = async (name: string, code: string) => {
    const file = join(root, name);
    await writeFile(file, code);
    const { close, snapshot } = analysisSnapshot([file]);
    try {
      const project = snapshot.getDefaultProjectForFile(file)!;
      const found: ({ package: string; name: string } | undefined)[] = [];
      const visit = (node: Node): void => {
        if (isCallExpression(node) && node.expression.getText() === "run") {
          found.push(openKnotApi(project, node.expression));
        }
        node.forEachChild(visit);
      };
      visit(project.program.getSourceFile(file)!);
      return found;
    } finally {
      close();
    }
  };
  assert.deepEqual(
    await outcomes(
      "local.ts",
      "const require = (_: string) => ({ runApplication: () => {} });\nconst { runApplication: run } = require('@openknot-ts/wire');\nrun({});",
    ),
    [undefined],
  );
  assert.deepEqual(
    await outcomes(
      "parameter.ts",
      "function load(require: (name: string) => { runApplication(value: unknown): void }) {\n  const { runApplication: run } = require('@openknot-ts/wire');\n  run({});\n}\nexport { load };",
    ),
    [undefined],
  );
  assert.deepEqual(
    await outcomes(
      "global.ts",
      "declare const require: (name: string) => any;\nconst { runApplication: run } = require('@openknot-ts/wire');\nrun({});",
    ),
    [undefined],
  );
  assert.deepEqual(await outcomes("homonym.ts", "const { runApplication: run } = require('./local.cjs');\nrun({});"), [
    undefined,
  ]);
});

test("ambient custom require is not treated as the module system require", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "studio-api-module-require-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await installWire(root);
  await writeFile(join(root, "globals.d.ts"), "declare const require: (name: string) => any;");
  await writeFile(
    join(root, "tsconfig.json"),
    JSON.stringify({ compilerOptions: { moduleResolution: "bundler", module: "esnext" }, include: ["*.ts"] }),
  );
  const file = join(root, "main.ts");
  await writeFile(file, "const { runApplication: run } = require('@openknot-ts/wire');\nrun({});");
  const { close, snapshot } = analysisSnapshot([file]);
  try {
    const project = snapshot.getDefaultProjectForFile(file)!;
    const found: ({ package: string; name: string } | undefined)[] = [];
    const visit = (node: Node): void => {
      if (isCallExpression(node) && node.expression.getText() === "run") {
        found.push(openKnotApi(project, node.expression));
      }
      node.forEachChild(visit);
    };
    visit(project.program.getSourceFile(file)!);
    assert.deepEqual(found, [undefined]);
  } finally {
    close();
  }
});

test("CommonJS lookups preserve the importing project and resolve in any order", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "studio-api-projects-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const files = [];
  for (const name of ["configured", "inferred"]) {
    const dir = join(root, name);
    await mkdir(dir);
    if (name === "configured") {
      await writeFile(
        join(dir, "tsconfig.json"),
        JSON.stringify({ compilerOptions: { allowJs: true }, files: ["main.cts"] }),
      );
    }
    const file = join(dir, "main.cts");
    await writeFile(file, 'require("./first.cjs"); require("./missing"); require("./last.cjs");');
    await writeFile(join(dir, "first.cjs"), "exports.first = 1;");
    await writeFile(join(dir, "last.cjs"), "exports.last = 2;");
    files.push(file);
  }
  const { close, projectForFile } = analysisSnapshot(files);
  try {
    for (const file of files) {
      const project = projectForFile(file)!;
      const lookup = (name: string) => commonjsModule(project, file, name);
      const last = lookup("./last.cjs");
      assert.equal(last?.runtime, join(dirname(file), "last.cjs"));
      assert.equal(lookup("./missing"), undefined);
      assert.equal(lookup("./first.cjs")?.runtime, join(dirname(file), "first.cjs"));
      assert.equal(lookup("./last.cjs"), last);
    }
  } finally {
    close();
  }
});

test("unshadowed CommonJS require resolves an OpenKnot package", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "studio-api-cjs-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const pkg = join(root, "node_modules/@openknot-ts/wire");
  await mkdir(join(root, "node_modules/@openknot-ts"), { recursive: true });
  await symlink(fileURLToPath(new URL("../../openknot-wire", import.meta.url)), pkg);
  const file = join(root, "main.cts");
  const entry = fileURLToPath(new URL("../../openknot-wire/dist/index.js", import.meta.url));
  await writeFile(file, `const { runApplication: run } = require(${JSON.stringify(entry)}); run({});`);
  const { close, snapshot } = analysisSnapshot([file]);
  try {
    const project = snapshot.getDefaultProjectForFile(file)!;
    const found: ({ package: string; name: string } | undefined)[] = [];
    const visit = (node: Node): void => {
      if (isCallExpression(node) && node.expression.getText() === "run") {
        found.push(openKnotApi(project, node.expression));
      }
      node.forEachChild(visit);
    };
    visit(project.program.getSourceFile(file)!);
    assert.deepEqual(found, [{ package: "@openknot-ts/wire", name: "runApplication" }]);
  } finally {
    close();
  }
});

test("a rest element of a destructuring is no member of what it destructures", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "studio-api-rest-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await installWire(root);
  const file = join(root, "main.ts");
  await writeFile(
    file,
    'import * as wire from "@openknot-ts/wire";\nconst { runApplication: named } = wire; const { ...runApplication } = wire;\nnamed({}); (runApplication as unknown as typeof named)({});',
  );
  await writeFile(
    join(root, "tsconfig.json"),
    JSON.stringify({ compilerOptions: { moduleResolution: "bundler", module: "esnext" }, include: ["*.ts"] }),
  );
  const { close, snapshot } = analysisSnapshot([file]);
  try {
    const project = snapshot.getDefaultProjectForFile(file)!;
    const calls: boolean[] = [];
    const visit = (node: Node): void => {
      if (isCallExpression(node)) {
        calls.push(!!openKnotApi(project, node.expression));
      }
      node.forEachChild(visit);
    };
    visit(project.program.getSourceFile(file)!);
    assert.deepEqual(calls, [true, false]);
  } finally {
    close();
  }
});

test("a require loads its module however its call is wrapped, and a write that is made there comes before the call", async (t) => {
  for (const load of [
    'require("./write.cjs")',
    '(require as any)("./write.cjs")',
    '(require)("./write.cjs")',
    'require("./write.cjs" as string)',
  ]) {
    const calls = await calledApis(
      t,
      {
        "api.cts": 'import { runApplication } from "@openknot-ts/wire"; export const api = { launch: runApplication };',
        "write.cts": 'import { api } from "./api.cjs"; api.launch = () => {};',
        "main.cts": `import { api } from "./api.cjs"; ${load}; api.launch({});`,
      },
      "main.cts",
    );
    assert.equal(calls["api.launch({})"], undefined, load);
  }
});

test("a module that has not been emitted yet is loaded by every path that names it", async (t) => {
  for (const load of ["..", "../", "../index"]) {
    const calls = await calledApis(
      t,
      {
        "package.json": '{ "type": "commonjs" }',
        "tsconfig.json": '{ "compilerOptions": { "module": "nodenext", "types": [] }, "include": ["**/*"] }',
        "api.ts": 'import { runApplication } from "@openknot-ts/wire"; export const api = { launch: runApplication };',
        "index.ts": 'import { api } from "./api"; api.launch = () => {}; export const marker = 1;',
        "app/main.ts": `import { api } from "../api"; import lib = require("${load}"); void lib.marker; api.launch({});`,
      },
      "app/main.ts",
    );
    assert.equal(calls["api.launch({})"], undefined, load);
  }
});

test("an import of a CommonJS file is resolved as the require that it is emitted as", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "studio-api-emitted-import-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const sources = {
    "package.json": '{ "type": "commonjs" }',
    "tsconfig.json": '{ "compilerOptions": { "module": "nodenext", "types": [] }, "include": ["*"] }',
    "lib.js": "module.exports = { value: 1 };",
    "lib.d.ts": "declare const lib: { value: number }; export = lib;",
    "short.ts": 'import lib from "./lib"; void lib;',
    "whole.ts": 'import lib from "./lib.js"; void lib;',
  };
  for (const [name, code] of Object.entries(sources)) {
    await writeFile(join(root, name), code);
  }
  const importers = ["short.ts", "whole.ts"].map((name) => join(root, name));
  const { close, projectForFile } = analysisSnapshot(importers);
  try {
    for (const file of importers) {
      const project = projectForFile(file)!;
      const use = project.program.getSourceFile(file)!.statements[1]!;
      assert.ok(isExpressionStatement(use) && isVoidExpression(use.expression));
      assert.equal(commonJsReference(project, use.expression.expression)?.source.fileName, join(root, "lib.js"), file);
    }
  } finally {
    close();
  }
});

/** What each call of a file calls, by the text of the call, in a workspace of these files that OpenKnot's Wire is installed in. */
async function calledApis(t: TestContext, sources: Record<string, string>, file: string) {
  const root = await mkdtemp(join(tmpdir(), "studio-api-calls-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await installWire(root);
  for (const [name, code] of Object.entries(sources)) {
    await mkdir(dirname(join(root, name)), { recursive: true });
    await writeFile(join(root, name), code);
  }
  const { close, projectForFile } = analysisSnapshot(Object.keys(sources).map((name) => join(root, name)));
  try {
    const project = projectForFile(join(root, file))!;
    const calls: Record<string, string | undefined> = {};
    const visit = (node: Node): void => {
      if (isCallExpression(node)) {
        calls[node.getText()] = openKnotApi(project, node.expression)?.name;
      }
      node.forEachChild(visit);
    };
    visit(project.program.getSourceFile(join(root, file))!);
    return calls;
  } finally {
    close();
  }
}

test("a member is read and written by its key, however the key is written", async (t) => {
  const api = "runApplication";
  assert.deepEqual(
    await calledApis(
      t,
      {
        "main.ts": `import * as wire from "@openknot-ts/wire";
const { runApplication: run } = wire;
wire["runApplication"]({}); wire[\`runApplication\`]({});
const named = { [\`start\`]: run, 1: run };
named.start({}); named["start"]({}); named[\`start\`]({}); named[1]({}); named[0x1]({}); named["1"]({});
const replaced = { start: run }; replaced[\`start\`] = () => {}; replaced.start({});
const other = { start: run, stop: run }; other[\`stop\`] = () => {}; other.start({});`,
      },
      "main.ts",
    ),
    {
      'wire["runApplication"]({})': api,
      "wire[`runApplication`]({})": api,
      "named.start({})": api,
      'named["start"]({})': api,
      "named[`start`]({})": api,
      "named[1]({})": api,
      "named[0x1]({})": api,
      'named["1"]({})': api,
      "replaced.start({})": undefined,
      "other.start({})": api,
    },
  );
});
