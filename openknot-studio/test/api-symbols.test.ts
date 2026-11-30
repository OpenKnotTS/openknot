import { openKnotApi } from "../src/api-symbols.ts";
import { analysisSnapshot } from "../src/commonjs-snapshot.ts";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { isCallExpression } from "typescript/unstable/ast";
import type { Node } from "typescript/unstable/ast";

async function installWire(root: string) {
  const pkg = join(root, "node_modules/@openknot-ts/wire");
  await mkdir(pkg, { recursive: true });
  await writeFile(join(pkg, "package.json"), JSON.stringify({ name: "@openknot-ts/wire", types: "index.d.ts" }));
  await writeFile(join(pkg, "index.d.ts"), "export declare function runApplication(value: unknown): void;");
  await writeFile(join(pkg, "index.js"), "exports.runApplication = function runApplication() {};");
}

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
  const { api, snapshot } = analysisSnapshot([file]);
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
    snapshot.dispose();
    api.close();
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
  const { api, snapshot } = analysisSnapshot([file]);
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
    snapshot.dispose();
    api.close();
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
  const { api, snapshot } = analysisSnapshot([file]);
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
    snapshot.dispose();
    api.close();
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
  const { api, snapshot } = analysisSnapshot([file]);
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
    snapshot.dispose();
    api.close();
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
    const { api, snapshot } = analysisSnapshot([file, join(root, "api.ts"), join(root, "mutate.cts")]);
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
      snapshot.dispose();
      api.close();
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
    const { api, snapshot } = analysisSnapshot([file]);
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
      snapshot.dispose();
      api.close();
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
  const { api, snapshot } = analysisSnapshot([file]);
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
    snapshot.dispose();
    api.close();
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
  const { api, snapshot } = analysisSnapshot([file]);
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
    snapshot.dispose();
    api.close();
  }
});
