import { graphSchema } from "../src/application-graph.ts";
import type { Graph } from "../src/graph.ts";
import { mappedSourceFile } from "../src/source-map.ts";
import { files, pick, run, tsc, workspace } from "./fixtures/discovery.ts";
import { assertUnconnected } from "./fixtures/graph.ts";
import { connectStudio, serverPath } from "./fixtures/studio.ts";
import { declarationOf, packageManifest, staticTargets } from "./fixtures/workspace.ts";
import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

test("CommonJS named barrel exports use the runtime value in composeModule providers", async (t) => {
  const root = await workspace(t, "studio-commonjs-barrel-providers-");
  const flow = fileURLToPath(new URL("../../openknot-flow/dist/index.js", import.meta.url));
  await files(root, {
    "ports.cts": `import { expose } from ${JSON.stringify(flow)};
export const endpoint = expose({ run() {} }); export const kept = expose({ run() {} });
const alias = exports; delete alias.endpoint;`,
    "barrel.mts": 'export { endpoint as lost, kept } from "./ports.cjs";',
    "app.mts": `import { defineApplication, composeModule } from "@openknot-ts/wire"; import * as ports from "./barrel.mjs";
export const app = defineApplication({ modules: [composeModule({ providers: ports })] });`,
    "main.mts":
      'import { runApplication } from "@openknot-ts/wire"; import { app } from "./app.mjs"; runApplication(app);',
    // The barrel's runtime namespace once ports.cts has run its deletion.
    "exports.mjs": `import * as ports from "./dist/barrel.mjs";
console.log(JSON.stringify(Object.entries(ports).filter(([, value]) => value?.kind === "expose").map(([key]) => key)));`,
  });
  await run(
    process.execPath,
    [
      tsc,
      "--ignoreConfig",
      "--module",
      "NodeNext",
      "--noCheck",
      "--outDir",
      "dist",
      "ports.cts",
      "barrel.mts",
      "app.mts",
    ],
    { cwd: root },
  );
  const { stdout } = await run(process.execPath, ["exports.mjs"], { cwd: root });
  assert.deepEqual(JSON.parse(stdout), ["kept"]);
  const { graph } = await pick(root, "static:app:", "main.mts");
  assert.deepEqual(
    graph.definitions.filter(({ id }) => graph.inputs?.includes(id)).flatMap(({ names }) => names),
    ["kept"],
  );
});

for (const [form, barrel] of [
  ["star", 'export * from "./ports.cjs";'],
  ["local binding", 'import { endpoint, kept } from "./ports.cjs"; export const lost = endpoint; export { kept };'],
  ["stable let", 'import { endpoint, kept } from "./ports.cjs"; export let lost = endpoint; export let active = kept;'],
] as const) {
  test(`CommonJS ${form} barrel providers do not revive a deleted binding`, async (t) => {
    const root = await workspace(t, "studio-commonjs-runtime-barrel-");
    const flow = fileURLToPath(new URL("../../openknot-flow/dist/index.js", import.meta.url));
    await files(root, {
      "ports.cts": `import { expose } from ${JSON.stringify(flow)};
export const endpoint = expose({ run() {} }); export const kept = expose({ run() {} });
const alias = exports; delete alias.endpoint;`,
      "barrel.mts": barrel,
      "app.mts": `import { defineApplication, composeModule } from "@openknot-ts/wire";
import * as ports from "./barrel.mjs";
export const app = defineApplication({ modules: [composeModule({ providers: ports })] });`,
      "main.mts":
        'import { runApplication } from "@openknot-ts/wire"; import { app } from "./app.mjs"; runApplication(app);',
      // The barrel's runtime namespace once ports.cts has run its deletion.
      "exports.mjs": `import * as ports from "./dist/barrel.mjs";
console.log(JSON.stringify(Object.entries(ports).filter(([, value]) => value?.kind === "expose").map(([key]) => key)));`,
    });
    await run(
      process.execPath,
      [
        tsc,
        "--ignoreConfig",
        "--module",
        "NodeNext",
        "--noCheck",
        "--outDir",
        "dist",
        "ports.cts",
        "barrel.mts",
        "app.mts",
      ],
      { cwd: root },
    );
    const { stdout } = await run(process.execPath, ["exports.mjs"], { cwd: root });
    const expected = form === "stable let" ? ["active"] : ["kept"];
    assert.deepEqual(JSON.parse(stdout), expected);
    const { graph } = await pick(root, "static:app:", "main.mts");
    assert.deepEqual(
      graph.definitions.filter(({ id }) => graph.inputs?.includes(id)).flatMap(({ names }) => names),
      expected,
    );
  });
}

test("CommonJS default interop uses the marker at the emitted helper call", async (t) => {
  for (const [form, marker, expected] of [
    ["emitted marker", "", ["kept"]],
    [
      "default object mutated in its defining module",
      "const [alias] = [exports.default]; delete alias.endpoint;",
      ["kept"],
    ],
    ["side-effect import changes marker", 'import "./change.cjs";', ["default", "kept"]],
    [
      "local require alias changes marker",
      'const alias = require("./ports.cjs"); alias.__esModule = false;',
      ["default", "kept"],
    ],
    ["previous require changes marker", 'require("./change.cjs");', ["default", "kept"]],
    [
      "previous import equals changes marker",
      'import change = require("./change.cjs"); Object.keys(change);',
      ["default", "kept"],
    ],
  ] as const) {
    await t.test(form, async (subtest) => {
      const root = await workspace(subtest, "studio-commonjs-marker-observation-");
      const flow = fileURLToPath(new URL("../../openknot-flow/dist/index.js", import.meta.url));
      const sideEffect = expected.length > 1;
      await files(root, {
        "ports.cts": `import { expose } from ${JSON.stringify(flow)};
${
  sideEffect
    ? 'module.exports = exports = {}; Object.defineProperty(exports, "__esModule", { value: true, writable: true }); exports.default = expose({ run() {} }); exports.kept = expose({ run() {} });'
    : `exports.default = { ${marker ? "endpoint: expose({ run() {} }), " : ""}kept: expose({ run() {} }) };
exports.outside = expose({ run() {} }); ${marker}`
}`,
        "change.cts": 'import ports = require("./ports.cjs"); ports.__esModule = false;',
        "bridge.cts": `${sideEffect ? marker : ""} import ports from "./ports.cjs"; export { ports };`,
        "app.mts": `import { defineApplication } from "@openknot-ts/wire";
import { provideFlow } from "@openknot-ts/flow/wire"; import { ports } from "./bridge.cjs";
export const app = defineApplication({ modules: [provideFlow([ports])] });`,
        "main.mts":
          'import { runApplication } from "@openknot-ts/wire"; import { app } from "./app.mjs"; runApplication(app);',
        // The exports the runtime hands to provideFlow once the bridge has run.
        "exports.mjs": `import { ports } from "./dist/bridge.cjs";
console.log(JSON.stringify(Object.entries(ports).filter(([, value]) => value?.kind === "expose").map(([key]) => key).sort()));`,
      });
      await run(
        process.execPath,
        [
          tsc,
          "--ignoreConfig",
          "--module",
          "NodeNext",
          "--esModuleInterop",
          "--noCheck",
          "--outDir",
          "dist",
          "ports.cts",
          "change.cts",
          "bridge.cts",
          "app.mts",
        ],
        { cwd: root },
      );
      const bridge = await readFile(join(root, "dist/bridge.cjs"), "utf8");
      assert.match(bridge, /__importDefault\(require/);
      if (sideEffect) {
        const prior = marker.includes("./change.cjs") ? 'require("./change.cjs")' : "alias.__esModule = false";
        assert.ok(
          bridge.indexOf(prior) >= 0 &&
            bridge.indexOf(prior) < bridge.indexOf('__importDefault(require("./ports.cjs"))'),
        );
      }
      assert.match(
        await readFile(join(root, "dist/ports.cjs"), "utf8"),
        /defineProperty\(exports, "__esModule", \{ value: true \}\)/,
      );
      const { stdout } = await run(process.execPath, ["exports.mjs"], { cwd: root });
      assert.deepEqual(JSON.parse(stdout), expected);
      const { graph } = await pick(root, "static:app:", "main.mts");
      assert.deepEqual(
        graph.definitions
          .filter(({ id }) => graph.inputs?.includes(id))
          .flatMap(({ names }) => names)
          .sort(),
        expected,
        JSON.stringify(graph),
      );
    });
  }
});

test("Flow rejects the whole namespace when a CommonJS export is invalid", async (t) => {
  const root = await workspace(t, "studio-flow-invalid-commonjs-namespace-");
  const flow = fileURLToPath(new URL("../../openknot-flow/dist/index.js", import.meta.url));
  await files(root, {
    "ports.cts": `import { expose } from ${JSON.stringify(flow)}; exports.kept = expose({ run() {} }); exports.bad = 42;`,
    "app.mts": `import { defineApplication } from "@openknot-ts/wire";
import { expose } from "@openknot-ts/flow"; import { provideFlow } from "@openknot-ts/flow/wire";
import ports from "./ports.cjs";
const independent = expose({ run() {} });
export const app = defineApplication({ modules: [provideFlow([independent, ports])] });`,
    "main.mts":
      'import { runApplication } from "@openknot-ts/wire"; import { app } from "./app.mjs"; runApplication(app);',
    "describe.mjs":
      'import { describeApplication } from "@openknot-ts/wire"; import { app } from "./dist/app.mjs"; await describeApplication(app);',
  });
  const ports = join(root, "ports.cts");
  const app = join(root, "app.mts");
  const source = await readFile(ports, "utf8");
  const definition = await readFile(app, "utf8");
  for (const [description, bad, known, namespace = false] of [
    ["known invalid member", "42", true],
    ["signed number", "-1", true],
    ["named import in shorthand", "42", true, true],
    ["unresolved member", 'JSON.parse("42")', false],
  ] as const) {
    await t.test(description, async () => {
      await writeFile(ports, source.replace("exports.bad = 42", `exports.bad = ${bad}`));
      await writeFile(
        app,
        namespace
          ? definition.replace(
              'import ports from "./ports.cjs";',
              'import { bad, kept } from "./ports.cjs"; const ports = { kept, bad };',
            )
          : definition,
      );
      await run(
        process.execPath,
        [tsc, "--ignoreConfig", "--module", "NodeNext", "--noCheck", "--outDir", "dist", "ports.cts", "app.mts"],
        { cwd: root },
      );
      await assert.rejects(run(process.execPath, ["describe.mjs"], { cwd: root }), /invalid export 'bad'/);
      const { graph } = await pick(root, "static:app:", "main.mts");
      assert.deepEqual(
        graph.definitions
          .filter(({ id }) => graph.inputs?.includes(id))
          .flatMap(({ names }) => names)
          .sort(),
        known ? [] : ["independent", "kept"],
      );
      assert.ok(
        graph.problems.some(({ message }) => message.includes(known ? "invalid export 'bad'" : "cannot be resolved")),
      );
      if (namespace) {
        await writeFile(
          app,
          definition
            .replace("import { defineApplication }", "import { defineApplication, composeModule }")
            .replace(
              'import ports from "./ports.cjs";',
              'import { bad, kept } from "./ports.cjs"; const ports = { kept, bad };',
            )
            .replace("provideFlow([independent, ports])", "composeModule({ providers: ports })"),
        );
        await run(
          process.execPath,
          [tsc, "--ignoreConfig", "--module", "NodeNext", "--noCheck", "--outDir", "dist", "ports.cts", "app.mts"],
          { cwd: root },
        );
        const { stdout } = await run(process.execPath, ["-p", 'require("./dist/ports.cjs").kept.kind'], { cwd: root });
        assert.equal(stdout.trim(), "expose");
        const { graph } = await pick(root, "static:app:", "main.mts");
        assert.deepEqual(
          graph.definitions.filter(({ id }) => graph.inputs?.includes(id)).flatMap(({ names }) => names),
          ["kept"],
        );
      }
    });
  }
});

test("Flow validates the keys Node enumerates through a CommonJS export star", async (t) => {
  const root = await workspace(t, "studio-flow-namespace-star-");
  await files(root, {
    "ports.cjs": "exports.gone = 1; delete exports.gone; const alias = exports; alias.local = 1;",
    "barrel.mts": 'export * from "./ports.cjs";',
    "app.mts": `import { defineApplication } from "@openknot-ts/wire";
import { expose } from "@openknot-ts/flow"; import { provideFlow } from "@openknot-ts/flow/wire";
import * as ports from "./barrel.mjs";
const independent = expose({ run() {} });
export const app = defineApplication({ modules: [provideFlow([independent, ports])] });`,
    "main.mts":
      'import { runApplication } from "@openknot-ts/wire"; import { app } from "./app.mjs"; runApplication(app);',
    "describe.mjs":
      'import { describeApplication } from "@openknot-ts/wire"; import { app } from "./dist/app.mjs"; await describeApplication(app);',
  });
  for (const marker of [false, true]) {
    await t.test(marker ? "with __esModule" : "with a deleted export", async () => {
      const ports = await readFile(join(root, "ports.cjs"), "utf8");
      if (marker) {
        await writeFile(
          join(root, "ports.cjs"),
          'Object.defineProperty(exports, "__esModule", { value: true }); ' + ports,
        );
      }
      await run(
        process.execPath,
        [
          tsc,
          "--ignoreConfig",
          "--module",
          "NodeNext",
          "--noCheck",
          "--allowJs",
          "--outDir",
          "dist",
          "ports.cjs",
          "barrel.mts",
          "app.mts",
        ],
        { cwd: root },
      );
      const { stdout } = await run(
        process.execPath,
        [
          "--input-type=module",
          "-e",
          'import * as ports from "./dist/barrel.mjs"; console.log(JSON.stringify([Object.keys(ports), ports.gone === undefined]));',
        ],
        { cwd: root },
      );
      assert.deepEqual(JSON.parse(stdout), [
        marker ? ["__esModule", "gone", "module.exports"] : ["gone", "module.exports"],
        true,
      ]);
      const problem = `invalid export '${marker ? "__esModule" : "gone"}'`;
      await assert.rejects(run(process.execPath, ["describe.mjs"], { cwd: root }), { stderr: new RegExp(problem) });
      const { graph } = await pick(root, "static:app:", "main.mts");
      assert.deepEqual(graph.inputs, []);
      assert.ok(
        graph.problems.some(({ message }) => message.includes(problem)),
        JSON.stringify(graph.problems),
      );
    });
  }
});

// Each fixture is a test of its own: the limit of a test is then for one fixture, and not for all of them together.
{
  const imports = `import { composeModule, defineApplication, runApplication } from "@openknot-ts/wire";
import { expose, guard } from "@openknot-ts/flow";
import { provideFlow } from "@openknot-ts/flow/wire";`;
  const startup = "if (process.env.START_TEST_APP) runApplication(app);";
  const compiledFlow = fileURLToPath(new URL("../../openknot-flow/dist/index.js", import.meta.url));
  const port = "expose({ run() {} })";
  const commonJs = `import { expose } from "@openknot-ts/flow"; exports.kept = ${port};`;
  const fixtures: {
    name: string;
    files: Record<string, string>;
    setup: string;
    options: string;
    active: number;
    rejects?: RegExp;
    keys?: string[];
    namespaceKeys?: string[];
    inputLines?: number[];
  }[] = [
    {
      name: "array spread observes an earlier index write and keeps the copied value",
      files: {},
      setup: `const original = ${port};
const reached = ${port};
const after = ${port};
const values = [original]; values[0] = reached;
const copy = [...values]; values[0] = after;
const [active] = copy;`,
      options: "{ inputs: [active] }",
      active: 1,
      inputLines: [5],
    },
    {
      name: "array and object literals capture a binding before reassignment",
      files: {},
      setup: `const captured = ${port};
const after = ${port};
let value = captured;
const tuple = [value]; const record = { port: value }; const copy = { ...record };
value = after;
const [first] = tuple; const { port: second } = record;
const { port: third } = copy;`,
      options: "{ inputs: [first, second, third] }",
      active: 1,
      inputLines: [4],
    },
    {
      name: "CommonJS exports capture a binding before reassignment",
      files: {
        "ports.cts": `import { expose } from "@openknot-ts/flow";
const original = ${port}; let value = original; exports.kept = value;
value = ${port};`,
      },
      setup: 'import ports from "./ports.cjs";',
      options: "{ modules: [provideFlow([ports])] }",
      active: 1,
      inputLines: [2],
    },
    {
      name: "nonempty string spread supplies invalid Flow source elements",
      files: {},
      setup: `const active = ${port}; const invalid = "xy";`,
      options: "{ modules: [provideFlow([active, ...invalid])] }",
      active: 0,
      rejects: /invalid source/,
    },
    {
      name: "operation.compose inside an object source rejects all Flow inputs",
      files: {},
      setup: `import { operation } from "@openknot-ts/behavior";
const active = ${port}; const invalid = operation.compose({ job: operation({ run() {} }) });`,
      options: "{ modules: [provideFlow([active, { invalid }])] }",
      active: 0,
      rejects: /invalid export 'invalid'/,
    },
    {
      name: "bare CommonJS namespace uses Node's import condition",
      files: {
        "node_modules/test-mode/package.json": '{"exports":{"import":"./import.cjs","require":"./require.cjs"}}',
        "node_modules/test-mode/import.cjs": `module.exports = require(${JSON.stringify(compiledFlow)}).expose({ run() {} });`,
        "node_modules/test-mode/require.cjs": "exports.wrong = 42;",
      },
      setup: 'import * as ports from "test-mode";',
      options: "{ modules: [provideFlow([ports])] }",
      active: 1,
    },
    {
      name: "an ESM namespace re-export retains the CommonJS default and module.exports values",
      files: {
        "direct.cjs": `module.exports = require(${JSON.stringify(compiledFlow)}).expose({ run() {} });`,
        "barrel.mts": 'export * as ports from "./direct.cjs";',
      },
      setup: 'import { ports } from "./barrel.mjs";',
      options: "{ modules: [provideFlow([ports])] }",
      active: 1,
    },
    ...[false, true].map((deleted) => ({
      name: deleted
        ? "a replaced CommonJS module retains the named undefined key"
        : "CommonJS require forwarding preserves the replacement port",
      files: {
        "actual.cjs": `module.exports = require(${JSON.stringify(compiledFlow)}).expose({ run() {} });`,
        "direct.cjs": `${deleted ? "exports.gone = 42;" : ""} module.exports = require("./actual.cjs");`,
      },
      setup: 'const ports = () => import("./direct.cjs");',
      options: "{ modules: [provideFlow([ports])] }",
      active: deleted ? 0 : 1,
      namespaceKeys: deleted ? ["default", "gone", "module.exports"] : ["default", "module.exports"],
      ...(deleted && { rejects: /invalid export 'gone'/ }),
    })),
    {
      name: "destructuring and spread capture own and inherited properties at the read",
      files: {},
      setup: `const old = ${port}; const first = ${port}; const second = ${port}; const stale = ${port};
const bag = { port: old }; const alias = bag;
const prototype = { port: old }; const record = { __proto__: prototype };
alias.port = first; prototype.port = second;
const { port: direct } = bag; const { port: inherited } = record;
const own = { ...bag }; const inheritedOnly = { ...record };
bag.port = stale; prototype.port = stale;`,
      options: "{ inputs: [direct, inherited], modules: [composeModule({ providers: [own, inheritedOnly] })] }",
      active: 2,
      inputLines: [4],
    },
    {
      name: "spread through an as-const array and undefined alias use exact positions and defaults",
      files: {},
      setup: `const missing = undefined; const alias = missing;
const [first, second = ${port}] = [...([${port}, alias] as const)];`,
      options: "{ inputs: [first, second] }",
      active: 2,
    },
    {
      name: "factory destructuring parameter defaults are bound when the argument is omitted",
      files: {},
      setup: `const make = ({ port } = { port: ${port} }) => port; const value = make();`,
      options: "{ inputs: [value] }",
      active: 1,
    },
    {
      name: "primitive prototype setters leave ordinary absent properties eligible for defaults",
      files: {},
      setup: `const primitive = 42; const { port: selected = ${port} } = { __proto__: primitive };`,
      options: "{ inputs: [selected] }",
      active: 1,
    },
    ...["namespace", "loader"].map((form) => ({
      name: `Node CommonJS ${form} exposes the same port under both synthetic keys`,
      files: { "direct.cjs": `module.exports = require(${JSON.stringify(compiledFlow)}).expose({ run() {} });` },
      setup:
        form === "namespace" ? 'import * as ports from "./direct.cjs";' : 'const ports = () => import("./direct.cjs");',
      options: "{ modules: [provideFlow([ports])] }",
      active: 1,
      namespaceKeys: ["default", "module.exports"],
    })),
    {
      name: "the emitted helper reads an inherited marker after the prototype is written",
      files: {
        "ports.cts": `import { expose } from "@openknot-ts/flow";
const prototype = { __esModule: false };
module.exports = { __proto__: prototype, default: { inside: ${port} }, outside: ${port} };
prototype.__esModule = true;`,
        "bridge.cts": 'import ports from "./ports.cjs"; export { ports };',
      },
      setup: 'import { ports } from "./bridge.cjs";',
      options: "{ modules: [provideFlow([ports])] }",
      active: 1,
    },
    {
      name: "a factory-returned operation composition rejects the whole Flow",
      files: {},
      setup: `import { operation } from "@openknot-ts/behavior";
const active = ${port}; const make = () => operation.compose({ job: operation({ run() {} }) });`,
      options: "{ modules: [provideFlow([active, make()])] }",
      active: 0,
      rejects: /does not accept.*operation/,
    },
    {
      name: "non-iterable source spread rejects the whole Flow",
      files: {},
      setup: `const active = ${port}; const invalid = {};`,
      options: "{ modules: [provideFlow([active, ...invalid])] }",
      active: 0,
      rejects: /not iterable/,
    },
    ...["deleted re-export", "explicit undefined", "deleted own key"].map((form) => ({
      name: `provider spread with ${form}`,
      files: {
        "ports.cts": `${commonJs} exports.gone = ${form === "explicit undefined" ? "undefined" : "1; delete exports.gone"};`,
        "barrel.mts": 'export { gone, kept } from "./ports.cjs";',
      },
      setup: `${form === "deleted re-export" ? 'import * as ports from "./barrel.mjs";' : 'import ports from "./ports.cjs";'} const gone = ${port};`,
      options: "{ modules: [composeModule({ providers: { gone, ...ports } })] }",
      active: form === "deleted own key" ? 2 : 1,
    })),
    {
      name: "ESM dependency changes the marker before the bridge is evaluated",
      files: {
        "ports.cts": `import { expose } from "@openknot-ts/flow";
module.exports = exports = {};
Object.defineProperty(exports, "__esModule", { value: true, writable: true });
exports.default = ${port}; exports.kept = ${port};`,
        "effect.mts": 'import ports from "./ports.cjs"; ports.__esModule = false;',
        "bridge.cts": 'import ports from "./ports.cjs"; export { ports };',
      },
      setup: 'import "./effect.mjs"; import { ports } from "./bridge.cjs";',
      options: "{ modules: [provideFlow([ports])] }",
      active: 2,
    },
    ...[
      ["hole", "const sources = [active,,];", /expects a module namespace/],
      ["spread hole", "const sparse = [,]; const sources = [active, ...sparse];", /invalid source/],
      [
        "guard binding",
        "const policy = guard()({ run() {} }); const sources = [active, policy];",
        /does not accept a guard/,
      ],
    ].map(([name, sources, rejects]) => ({
      name: `invalid Flow source ${name}`,
      files: {},
      setup: `const active = ${port}; ${sources}`,
      options: "{ modules: [provideFlow(sources)] }",
      active: 0,
      rejects: rejects as RegExp,
    })),
    {
      name: "distinct star bindings cancel while an explicit re-export wins",
      keys: ["kept"],
      files: {
        "a.cts": `${commonJs} exports.conflict = 1;`,
        "b.cts": `${commonJs} exports.conflict = 2;`,
        "barrel.mts": 'export * from "./a.cjs"; export * from "./b.cjs"; export { kept } from "./a.cjs";',
      },
      setup: 'import * as ports from "./barrel.mjs";',
      options: "{ modules: [provideFlow([ports])] }",
      active: 1,
    },
    {
      name: "two star paths from the same original binding are one export",
      keys: ["__esModule", "kept", "module.exports"],
      files: {
        "a.cts": commonJs,
        "left.mts": 'export * from "./a.cjs";',
        "right.mts": 'export * from "./a.cjs";',
        "barrel.mts": 'export * from "./left.mjs"; export * from "./right.mjs";',
      },
      setup: 'import * as ports from "./barrel.mjs";',
      options: "{ modules: [provideFlow([ports])] }",
      active: 0,
      rejects: /invalid export '__esModule'/,
    },
    {
      name: "CommonJS array prefix and inherited object bindings keep the exports identity",
      files: {
        "ports.cts": `${commonJs} exports.gone = ${port}; exports.lost = ${port};
const unknown = JSON.parse("[]");
const [alias] = [exports, ...unknown]; delete alias.gone;
const prototype = { alias: exports, inherited: ${port} };
const value = { __proto__: prototype };
const { alias: inherited } = value; delete inherited.lost;
Object.assign(exports, { ...value });`,
      },
      setup: 'import ports from "./ports.cjs";',
      options: "{ modules: [provideFlow([ports])] }",
      active: 1,
    },
    {
      name: "App destructuring reads computed keys and defaults for known holes",
      files: {},
      setup: `const unknown = JSON.parse("[]");
const { ["port"]: computed } = { ["port"]: ${port} };
const [defaulted = ${port}] = [, ...unknown];
const prototype = { port: ${port} };
const { port: inherited } = { __proto__: prototype };`,
      options: "{ inputs: [computed, defaulted, inherited] }",
      active: 3,
    },
  ];
  for (const fixture of fixtures) {
    test(`MCP composition follows evaluated module inputs: ${fixture.name}`, async (subtest) => {
      const root = await workspace(subtest, "studio-mcp-evaluated-inputs-");
      await files(root, {
        ...Object.fromEntries(
          Object.entries(fixture.files).map(([name, code]) => [
            name,
            name.endsWith(".cts") ? code.replace('"@openknot-ts/flow"', JSON.stringify(compiledFlow)) : code,
          ]),
        ),
        "main.mts": `${imports}\n${fixture.setup}\nexport const app = defineApplication(${fixture.options});\n${startup}`,
        "describe.mjs": `import { describeApplication } from "@openknot-ts/wire";
import { app } from "./dist/main.mjs";
const graph = await describeApplication(app);
console.log(graph.definitions.filter(node => node.kind === "expose" && node.roles.includes("root")).length);`,
      });
      await run(
        process.execPath,
        [
          tsc,
          "--ignoreConfig",
          "--target",
          "esnext",
          "--module",
          "NodeNext",
          "--noCheck",
          ...(Object.keys(fixture.files).some((file) => file.endsWith(".cjs")) ? ["--allowJs"] : []),
          "--outDir",
          "dist",
          "main.mts",
          ...Object.keys(fixture.files).filter((file) => !file.startsWith("node_modules/")),
        ],
        { cwd: root },
      );
      if (fixture.files["bridge.cts"]) {
        assert.match(await readFile(join(root, "dist/bridge.cjs"), "utf8"), /__importDefault\(require/);
      }
      if (fixture.namespaceKeys) {
        const { stdout } = await run(
          process.execPath,
          [
            "--input-type=module",
            "-e",
            'const ports = await import("./dist/direct.cjs"); console.log(JSON.stringify([Object.keys(ports), ports.default === ports["module.exports"]]));',
          ],
          { cwd: root },
        );
        assert.deepEqual(JSON.parse(stdout), [fixture.namespaceKeys, true]);
      }
      if (fixture.keys) {
        const { stdout } = await run(
          process.execPath,
          ["--input-type=module", "-e", 'console.log(JSON.stringify(Object.keys(await import("./dist/barrel.mjs"))));'],
          { cwd: root },
        );
        assert.deepEqual(JSON.parse(stdout), fixture.keys);
      }
      if (fixture.rejects) {
        await assert.rejects(run(process.execPath, ["describe.mjs"], { cwd: root }), fixture.rejects);
      } else {
        const { stdout } = await run(process.execPath, ["describe.mjs"], { cwd: root });
        assert.equal(Number(stdout.trim()), fixture.active);
      }
      // What the launch wires is the graph of the launch itself: a launch that wires nothing of a Flow is no container of one.
      const { graph } = await pick(root, "static:app:", "main.mts");
      const { client, errors } = await connectStudio({ command: process.execPath, args: [serverPath], cwd: root });
      try {
        assert.notEqual((await client.callTool({ name: "studio_graph" })).isError, true);
        assert.equal(graph.inputs?.length, fixture.active, JSON.stringify(graph));
        if (fixture.inputLines) {
          assert.deepEqual(
            [
              ...new Set(
                graph.definitions.filter(({ id }) => graph.inputs?.includes(id)).map(({ location }) => location?.line),
              ),
            ],
            fixture.inputLines,
          );
        }
        if (fixture.rejects) {
          assert.match(
            graph.problems
              .map(({ message }) => message)
              .join("\n")
              .replace("does not accept guard", "does not accept a guard"),
            fixture.rejects,
          );
        }
        if (fixture.keys?.length === 1) {
          const kept = graph.definitions.find(({ id }) => graph.inputs?.includes(id));
          assert.equal(kept?.location?.file, join(root, "a.cts"));
        }
        assert.deepEqual(errors, []);
      } finally {
        await client.close();
      }
    });
  }
}

test("MCP lists local Flow and Behavior compositions in a module with unrelated exports", async (t) => {
  const root = await workspace(t, "studio-mcp-local-compositions-");
  await files(root, {
    "main.mts": `import { expose } from "@openknot-ts/flow";
import { provideFlow } from "@openknot-ts/flow/wire";
import { operation } from "@openknot-ts/behavior";
import { provideBehavior } from "@openknot-ts/behavior/wire";
const privatePort = expose({});
const identity = (value) => value;
const factories = {
  behavior() { const action = operation()({ run() {} }); return provideBehavior([action]); },
};
const localFlow = identity(provideFlow([expose({})]));
const localBehavior = factories.behavior();
export const version = 1;`,
  });
  const { client } = await connectStudio({ command: process.execPath, args: [serverPath], cwd: root });
  try {
    const result = graphSchema.parse((await client.callTool({ name: "studio_graph" })).structuredContent);
    assert.deepEqual(result.applications.map(declarationOf), ["localFlow", "localBehavior"]);
    assert.match(result.selectedApplicationId ?? "", /^static:flow:/);
    const behavior = result.applications[1]!;
    const selected = graphSchema.parse(
      (await client.callTool({ name: "studio_graph", arguments: { applicationId: behavior.id } })).structuredContent,
    );
    const graph = selected.descriptionGraph as Graph | undefined;
    assert.ok(graph?.definitions.some(({ kind }) => kind === "operation"));
  } finally {
    await client.close();
  }
});

test("review: App providers honor Node CommonJS namespace exports", async (t) => {
  const flow = fileURLToPath(new URL("../../openknot-flow/dist/index.js", import.meta.url));
  for (const [form, statement, keys, count] of [
    ["computed key", 'const key = "hidden"; exports[key] = expose({ run() {} });', ["default", "module.exports"], 0],
    ["replacement", "module.exports = expose({ run() {} });", ["default", "module.exports"], 1],
  ] as const) {
    await t.test(form, async (subtest) => {
      const root = await workspace(subtest, "studio-provider-cjs-namespace-");
      await files(root, {
        "ports.cjs": `const { expose } = require(${JSON.stringify(flow)});\n${statement}`,
        "app.mts": `import { composeModule, defineApplication } from "@openknot-ts/wire";
import * as ports from "./ports.cjs";
export const app = defineApplication({ modules: [composeModule({ providers: ports })] });`,
        "main.mts": `import { runApplication } from "@openknot-ts/wire";
import { app } from "./app.mts";
runApplication(app);`,
        "describe.mjs": `import { describeApplication } from "@openknot-ts/wire";
import * as ports from "./ports.cjs";
import { app } from "./app.mts";
const graph = await describeApplication(app);
console.log(JSON.stringify([Object.keys(ports), graph.definitions.filter(node => node.kind === "expose" && node.roles.includes("root")).length]));`,
      });
      const { stdout } = await run(process.execPath, ["describe.mjs"], { cwd: root });
      const [runtimeKeys, runtimeCount] = JSON.parse(stdout);
      assert.deepEqual(runtimeKeys, keys);
      assert.equal(runtimeCount, count);
      const { graph } = await pick(root, "static:app:", "main.mts");
      assert.equal(graph.inputs?.length, runtimeCount, JSON.stringify(graph));
      assert.equal(graph.definitions.filter(({ kind }) => kind === "expose").length, runtimeCount);
    });
  }
});

test("review: callback and destructuring factories discover public Flow and Behavior exports", async (t) => {
  const root = await workspace(t, "studio-factory-exports-");
  await files(root, {
    "callback.mts": `import { expose } from "@openknot-ts/flow";
import { operation } from "@openknot-ts/behavior";
const make = (build) => build();
const build = () => operation()({ run() {} });
export const input = make(() => expose({ run() {} }));
export const action = make(build);`,
    "destructured.mts": `import { expose } from "@openknot-ts/flow";
import { operation } from "@openknot-ts/behavior";
const make = () => ({ input: expose({ run() {} }), action: operation()({ run() {} }) });
export const { input, action } = make();`,
  });
  // The package is the Flow, and has what each of the two modules makes: an exposure and an operation, by a callback and by a binding.
  const { graph } = await pick(root, "static:package:", "package.json");
  const located = (kind: string) =>
    graph.definitions
      .filter((node) => node.kind === kind)
      .map((node) => node.location?.file.slice(root.length + 1))
      .sort();
  assert.deepEqual(located("expose"), ["callback.mts", "destructured.mts"]);
  assert.deepEqual(located("operation"), ["callback.mts", "destructured.mts"]);
});

test("review: tsc source maps distinguish a literal percent path from a space", async (t) => {
  const root = await workspace(t, "studio-source-map-percent-");
  const originals = ["a%20b/ports.mts", "a b/ports.mts"];
  await files(root, {
    [originals[0]!]: `// Port\nexport const input = 1;`,
    [originals[1]!]: `// Port\nexport const input = 1;`,
  });
  await run(
    process.execPath,
    [tsc, "--ignoreConfig", "--module", "NodeNext", "--sourceMap", "--declaration", "--outDir", "dist", ...originals],
    { cwd: root },
  );
  for (const original of originals) {
    const mapFile = join(root, "dist", original.replace(".mts", ".mjs.map"));
    const map = JSON.parse(await readFile(mapFile, "utf8"));
    assert.deepEqual(map.sources, [`../../${original}`]);
    assert.equal(mappedSourceFile(mapFile, map), join(root, original));
  }
});

test("review: the discovery follows Wire through an installed package re-export", async (t) => {
  const root = await workspace(t, "studio-installed-barrel-");
  await files(root, {
    "node_modules/@vendor/api/package.json":
      '{"type":"module","exports":{".":{"types":"./index.d.mts","import":"./index.mjs"}}}',
    "node_modules/@vendor/api/index.mjs":
      'export { runApplication as start, defineApplication as make } from "@openknot-ts/wire";',
    "node_modules/@vendor/api/index.d.mts":
      'export { runApplication as start, defineApplication as make } from "@openknot-ts/wire";',
    "main.mts": 'import { start, make } from "@vendor/api"; start(make({}));',
    "node_modules/@vendor/mismatch/package.json":
      '{"type":"module","exports":{"types":"./index.d.mts","import":"./index.mjs"}}',
    "node_modules/@vendor/mismatch/index.mjs":
      'export { defineApplication as make } from "@openknot-ts/wire"; export const start = () => {};',
    "node_modules/@vendor/mismatch/index.d.mts":
      'export { runApplication as start, defineApplication as make } from "@openknot-ts/wire";',
    "mismatch.mts": 'import { start, make } from "@vendor/mismatch"; start(make({}));',
    "namespace.mts": 'import * as api from "@vendor/mismatch"; api.start(api.make({}));',
    "other.mts": 'import { start, make } from "@vendor/other"; start(make({}));',
    "node_modules/@vendor/other/package.json": '{"type":"module","exports":"./index.mjs"}',
    "node_modules/@vendor/other/index.mjs": "export const start = () => {}; export const make = () => ({});",
  });
  const { client, errors } = await connectStudio({ command: process.execPath, args: [serverPath], cwd: root });
  try {
    // The launches that are found are what the discovery follows; none of them is an entry of the picker.
    const launches = (await staticTargets(root)).filter(({ application }) => application.id.startsWith("static:app:"));
    assert.deepEqual(
      launches.map(({ application }) => application.file),
      ["main.mts"],
    );
    assert.deepEqual(launches[0]!.graph.inputs, []);
    const result = graphSchema.parse((await client.callTool({ name: "studio_graph" })).structuredContent);
    assert.deepEqual(result.applications, []);
    assert.deepEqual(errors, []);
  } finally {
    await client.close();
  }
});

test("the discovery follows an installed CommonJS export through import equals", async (t) => {
  const root = await workspace(t, "studio-installed-commonjs-barrel-");
  const entry = fileURLToPath(new URL("../../openknot-wire/dist/index.js", import.meta.url));
  await files(root, {
    "tsconfig.json": '{"compilerOptions":{"module":"NodeNext"},"files":["main.cts","untyped.cts"]}',
    "node_modules/@vendor/api/package.json":
      '{"exports":{"import":{"types":"./index.d.mts","default":"./index.mjs"},"require":{"types":"./index.d.cts","default":"./index.cjs"}}}',
    "node_modules/@vendor/api/index.d.mts": "export declare function runApplication(): void;",
    "node_modules/@vendor/api/index.mjs": "export function runApplication() {}",
    "node_modules/@vendor/api/index.d.cts": `export { defineApplication, runApplication } from ${JSON.stringify(entry)};`,
    "node_modules/@vendor/api/index.cjs": `module.exports = require(${JSON.stringify(entry)});`,
    "node_modules/@vendor/untyped/package.json": '{"exports":{"require":"./index.cjs"}}',
    "node_modules/@vendor/untyped/index.cjs": `module.exports = require(${JSON.stringify(entry)});`,
    "untyped.cts": 'import wire = require("@vendor/untyped"); wire.runApplication(wire.defineApplication({}));',
    "main.cts": 'import wire = require("@vendor/api"); wire.runApplication(wire.defineApplication({}));',
    "probe.cjs": `const assert = require("node:assert/strict"); const wire = require("@vendor/api");
assert.equal(wire.runApplication, require(${JSON.stringify(entry)}).runApplication);`,
  });
  await run(process.execPath, ["probe.cjs"], { cwd: root });
  await run(process.execPath, [tsc, "--noCheck", "--outDir", "dist"], { cwd: root });
  assert.match(await readFile(join(root, "dist/main.cjs"), "utf8"), /require\("@vendor\/api"\)/);
  const launches = (await staticTargets(root)).filter(({ application }) => application.id.startsWith("static:app:"));
  assert.deepEqual(
    launches.map(({ application }) => application.file),
    ["main.cts", "untyped.cts"],
  );
  assert.ok(launches.every(({ graph }) => graph.inputs?.length === 0));
  const { client } = await connectStudio({ command: process.execPath, args: [serverPath], cwd: root });
  try {
    // A launch is no entry of the picker, which lists the Flow and Behavior targets.
    const result = graphSchema.parse((await client.callTool({ name: "studio_graph" })).structuredContent);
    assert.deepEqual(result.applications, []);
  } finally {
    await client.close();
  }
});

test("startup discovery follows a function returning a factory", async (t) => {
  const root = await workspace(t, "studio-returned-startup-factory-");
  await files(root, {
    "main.mts": `import { defineApplication, runApplication } from "@openknot-ts/wire";
import { expose } from "@openknot-ts/flow";
const launch = (app) => () => runApplication(app);
const endpoint = expose({});
const factory = launch(defineApplication({ inputs: [endpoint] }));
factory();
launch(defineApplication({}))();
const bind = (factory) => () => factory;
bind(launch(defineApplication({})))()();
const asyncFactory = async () => () => runApplication(defineApplication({}));
asyncFactory()();`,
  });
  const apps = (await staticTargets(root)).filter(({ application }) => application.id.startsWith("static:app:"));
  assert.deepEqual(
    apps.map(({ application, graph }) => [application.line, graph.inputs?.length]),
    [
      [6, 1],
      [7, 0],
      [9, 0],
    ],
  );
});

test("final requirements getters replace earlier spread properties", async (t) => {
  const root = await workspace(t, "studio-final-requirements-");
  await files(root, {
    "main.mts": `import { command, expose } from "@openknot-ts/flow";
import { unit } from "@openknot-ts/wire";
const old = unit({ factory: () => 1 });
const current = unit({ factory: () => 2 });
const defaults = { requirements: { old } };
const known = command()({ ...defaults, get requirements() { return { current }; }, run() {} });
const unknown = command()({ ...defaults, get requirements() { return JSON.parse("{}"); }, run() {} });
export const one = expose({ handler: known });
export const two = expose({ handler: unknown });`,
  });
  const { graph } = await pick(root, "static:package:", "package.json");
  const known = graph.definitions.find((node) => node.names.includes("known"));
  const unknown = graph.definitions.find((node) => node.names.includes("unknown"));
  assert.ok(known);
  assert.ok(unknown);
  assert.deepEqual(
    known.sections?.find(({ name }) => name === "requirements")?.entries.map(({ name }) => name),
    ["current"],
  );
  assert.equal(
    unknown.sections?.find(({ name }) => name === "requirements"),
    undefined,
  );
  // The getter replaced `old`, which is a unit that the code declares, and so a node that nothing requires.
  assertUnconnected(graph, "old");
  assert.match(graph.problems.map(({ message }) => message).join("\n"), /cannot be resolved statically.*JSON\.parse/);
});

test("installed ESM namespace exports follow the runtime Wire namespace", async (t) => {
  const root = await workspace(t, "studio-installed-namespace-");
  await files(root, {
    "node_modules/vendor/package.json": '{"type":"module","exports":{"types":"./index.d.mts","import":"./index.mjs"}}',
    "node_modules/vendor/index.mjs":
      'export * as wire from "@openknot-ts/wire"; export const erased = {}; export const replaced = {};',
    "node_modules/vendor/index.d.mts":
      'export * as wire from "@openknot-ts/wire"; export type * as erased from "@openknot-ts/wire"; export * as replaced from "@openknot-ts/wire";',
    "main.mts": 'import { wire } from "vendor"; wire.runApplication(wire.defineApplication({}));',
    "erased.mts": 'import { erased } from "vendor"; erased.runApplication(erased.defineApplication({}));',
    "replaced.mts": 'import { replaced } from "vendor"; replaced.runApplication(replaced.defineApplication({}));',
  });
  await run(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      'import assert from "node:assert/strict"; import { wire } from "vendor"; import * as actual from "@openknot-ts/wire"; assert.equal(wire, actual);',
    ],
    { cwd: root },
  );
  const targets = await staticTargets(root);
  assert.deepEqual(
    targets.map(({ application }) => application.file),
    ["main.mts"],
  );
  assert.deepEqual(targets[0]?.graph.inputs, []);
  assert.ok(!targets[0]?.graph.problems.some(({ message }) => message.includes("cannot be resolved")));
});

test("exposure getters resolve the handler, view and guards without splitting the Flow", async (t) => {
  const root = await workspace(t, "studio-exposure-getters-");
  await files(root, {
    "handlers.mts": 'import { command } from "@openknot-ts/flow"; export const handler = command()({ run() {} });',
    "main.mts": `import { expose, guard, query } from "@openknot-ts/flow";
import { handler } from "./handlers.mjs";
const view = query()({ run() {} });
const policy = guard()({ run() {} });
export const endpoint = expose({ get handler() { return handler; }, get view() { return view; }, get guards() {
  return { get access() { return policy; } };
} });
export const uncertain = expose({ ...{ handler }, get handler() { return JSON.parse("null"); } });`,
  });
  const targets = await staticTargets(root);
  assert.deepEqual(
    targets
      .filter(({ application }) => application.id.startsWith("static:package:"))
      .map(({ application }) => application.file),
    ["package.json"],
  );
  const { graph } = targets.find(({ application }) => application.file === "package.json")!;
  const endpoint = graph.definitions.find((node) => node.names.includes("endpoint"));
  assert.ok(endpoint);
  for (const [section, kind, name] of [
    ["handler", "command", "handler"],
    ["view", "query", "view"],
    ["guards", "guard", "access"],
  ]) {
    const entry: { name: string; id?: number } | undefined = endpoint.sections?.find((item) => item.name === section)
      ?.entries[0];
    assert.equal(entry?.name, name);
    assert.equal(graph.definitions.find((node) => node.id === entry?.id)?.kind, kind);
  }
  assert.ok(
    !graph.definitions
      .find((node) => node.names.includes("uncertain"))
      ?.dependencies.some((edge) => edge.name === "handler" && edge.id),
  );
  assert.match(graph.problems.map(({ message }) => message).join("\n"), /cannot be resolved statically.*JSON\.parse/);
});

test("a workspace that a bundler loads is read, whatever its package says and whether a barrel is named by its file or its folder", async (t) => {
  for (const manifest of [{}, { type: "module" }, { type: "commonjs" }]) {
    for (const module of [undefined, "ESNext", "Preserve"]) {
      for (const specifier of ["@openknot-ts/flow", "./barrel", "./barrel/index", "./barrel/index.ts"]) {
        const root = await workspace(t, "studio-bundled-");
        await files(root, {
          "package.json": packageManifest(manifest),
          "tsconfig.json": JSON.stringify({
            compilerOptions: { module, moduleResolution: "Bundler", noEmit: true, allowImportingTsExtensions: true },
            include: ["**/*.ts"],
          }),
          "barrel/index.ts": 'export { command, expose, provideFlow } from "@openknot-ts/flow";',
          "flow.ts": `import { command, expose, provideFlow } from "${specifier}";
const handler = command()({ run() {} }); export const endpoint = expose({ handler }); export const flow = provideFlow({ endpoint });`,
        });
        assert.deepEqual(
          (await staticTargets(root)).map(({ application }) => application.kind),
          ["flow"],
          `${manifest.type}, ${module}, ${specifier}`,
        );
      }
    }
  }
});
