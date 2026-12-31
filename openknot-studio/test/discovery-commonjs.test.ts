import { sourceMapPath } from "../src/source-map.ts";
import { files, pick, run, tsc, workspace } from "./fixtures/discovery.ts";
import { assertUnconnected, connected } from "./fixtures/graph.ts";
import {
  commonJsApi,
  commonJsExportTypes,
  declarationOf,
  moduleManifest,
  packageManifest,
  staticTargets,
} from "./fixtures/workspace.ts";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

test("a CommonJS file of JavaScript is read as one whatever its name and the module detection of the compiler are", async (t) => {
  for (const [module, moduleResolution] of [
    ["nodenext", "nodenext"],
    ["esnext", "bundler"],
  ]) {
    for (const moduleDetection of ["auto", "force"]) {
      for (const [manifest, lib] of [
        [packageManifest({ type: "commonjs" }), "lib.js"],
        [packageManifest(), "lib.js"],
        [packageManifest({ type: "commonjs" }), "lib.cjs"],
      ] as const) {
        const root = await workspace(t, "studio-commonjs-detection-");
        await files(root, {
          "package.json": manifest,
          "tsconfig.json": JSON.stringify({
            compilerOptions: { module, moduleResolution, moduleDetection, allowJs: true, types: [] },
            include: ["*"],
          }),
          [lib]: `const flow = ${commonJsApi("flow")};\nexports.cmd = flow.command;\n`,
          "main.ts": `import { cmd } from "./${lib}";\nexport const c = cmd({ run() {} });\n`,
        });
        const [target] = await staticTargets(root);
        assert.deepEqual(
          target?.graph.definitions.filter(({ kind }) => kind === "command").map(({ names }) => names[0]),
          ["c"],
          `${lib}, ${manifest}, ${module}, ${moduleDetection}`,
        );
      }
    }
  }
});

test("composeModule provider namespaces select the active input", async (t) => {
  const root = await workspace(t, "studio-provider-namespaces-");
  await files(root, {
    "ports.mts": 'import { expose } from "@openknot-ts/flow"; export const active = expose({ run() {} });',
    "main.mts":
      'import { runApplication } from "@openknot-ts/wire"; import { app } from "./app.mts"; runApplication(app);',
  });
  for (const [form, options] of [
    ["paired providers accessor", "{ get providers() { return { active }; }, set providers(value) {} }"],
    ["paired member accessor", "{ providers: { get active() { return active; }, set active(value) {} } }"],
    ["literal prototype", "{ providers: { active, __proto__: inactive } }"],
    ["string literal prototype", "{ providers: { active, '__proto__': inactive } }"],
    ["computed prototype", "{ providers: { ['__proto__']: active } }"],
    ["shorthand prototype", "{ providers: { __proto__ } }"],
    ["nested data", "{ providers: { active, misc: { inactive } } }"],
    ["namespace", "{ providers: ports }"],
    ["array of namespaces", "{ providers: [ports] }"],
    ["namespace spread", "{ providers: { ...ports } }"],
    ["getter after spread", "{ ...defaults, get providers() { return { active }; } }"],
    ["unresolved getter after spread", "{ ...defaults, get providers() { if (process.pid) return { active }; } }"],
  ] as const) {
    await t.test(form, async () => {
      await writeFile(
        join(root, "app.mts"),
        `import { composeModule, defineApplication } from "@openknot-ts/wire";
import { expose } from "@openknot-ts/flow";
import { active } from "./ports.mts";
import * as ports from "./ports.mts";
export const inactive = expose({ run() {} });
const defaults = { providers: { inactive } };
const __proto__ = active;
export const app = defineApplication({ modules: [composeModule(${options})] });`,
      );
      const { graph } = await pick(root, "static:app:", "main.mts");
      const unresolved = form.startsWith("unresolved");
      assert.deepEqual(
        graph.definitions
          .filter(({ id }) => graph.inputs?.includes(id))
          .map(({ names }) => (names[0] === "__proto__" ? "active" : names[0])),
        unresolved ? [] : ["active"],
      );
      assertUnconnected(graph, "inactive");
      if (unresolved) {
        assert.ok(graph.problems.some(({ message }) => message.includes("get providers")));
      }
    });
  }
});

test("CommonJS ESM namespaces are invalid Flow sources", async (t) => {
  const root = await workspace(t, "studio-commonjs-esm-namespace-");
  const flow = fileURLToPath(new URL("../../openknot-flow/dist/index.js", import.meta.url));
  await files(root, {
    "ports.cjs": `exports.endpoint = require(${JSON.stringify(flow)}).expose({ run() {} });`,
    "ports.cts": `import { expose } from ${JSON.stringify(flow)}; exports.endpoint = expose({ run() {} });`,
    "run.mts":
      'import { describeApplication } from "@openknot-ts/wire"; import { app } from "./app.mts"; await describeApplication(app);',
    "main.mts":
      'import { runApplication } from "@openknot-ts/wire"; import { app } from "./app.mts"; runApplication(app);',
  });
  for (const [form, source] of [
    ["namespace import", 'import * as ports from "./ports.cjs"; const source = ports;'],
    ["dynamic import", 'const source = () => import("./ports.cjs");'],
  ] as const) {
    await t.test(form, async () => {
      await writeFile(
        join(root, "app.mts"),
        `import { defineApplication } from "@openknot-ts/wire";
import { provideFlow } from "@openknot-ts/flow/wire";
${source}
export const app = defineApplication({ modules: [provideFlow([source])] });`,
      );
      await assert.rejects(run(process.execPath, ["run.mts"], { cwd: root }), /invalid export 'default'/);
      const { graph } = await pick(root, "static:app:", "main.mts");
      assert.deepEqual(graph.inputs, []);
      assert.ok(graph.problems.some(({ message }) => message.includes("invalid export 'default'")));
    });
  }
});

test("local file source roots accept colons inside relative URI paths", () => {
  const root = join(tmpdir(), "studio-file-source");
  assert.equal(
    sourceMapPath(join(root, "out.js.map"), pathToFileURL(root + "/").href, "./a:b.mts"),
    join(root, "a:b.mts"),
  );
  assert.equal(
    sourceMapPath(join(root, "out.js.map"), "./source:files", "./a:b.mts"),
    join(root, "source:files", "a:b.mts"),
  );
});

test("a CommonJS destructuring write leaves other exports discoverable", async (t) => {
  const root = await workspace(t, "studio-commonjs-destructuring-exports-");
  const flow = fileURLToPath(new URL("../../openknot-flow/dist/index.js", import.meta.url));
  await files(root, {
    "ports.cts": `import { expose } from ${JSON.stringify(flow)};
exports.changed = expose({ run() {} }); exports.kept = expose({ run() {} }); const alias = exports;
({ next: alias.changed } = JSON.parse("{}"));`,
  });
  await run(
    process.execPath,
    [tsc, "--ignoreConfig", "--module", "NodeNext", "--noCheck", "--outDir", "dist", "ports.cts"],
    { cwd: root },
  );
  const { stdout } = await run(
    process.execPath,
    [
      "-p",
      'JSON.stringify(Object.entries(require("./dist/ports.cjs")).filter(([, value]) => value?.kind === "expose").map(([key]) => key))',
    ],
    { cwd: root },
  );
  // The package is the target. The export that the destructuring write leaves is a root of it, and the one that it takes is none.
  const listed = await staticTargets(root, undefined, null);
  assert.deepEqual(
    listed.map(({ application }) => application.kind),
    ["flow"],
  );
  assert.deepEqual(
    listed[0]!.graph.definitions.filter((node) => node.kind === "expose").flatMap((node) => node.names),
    JSON.parse(stdout),
  );
});

test("a Flow using default-imported CommonJS exports owns its enumerable members", async (t) => {
  const root = await workspace(t, "studio-commonjs-flow-ownership-");
  const flow = fileURLToPath(new URL("../../openknot-flow/dist/index.js", import.meta.url));
  await files(root, {
    "ports.cts": `import { expose } from ${JSON.stringify(flow)}; export const endpoint = expose({ run() {} });`,
    "main.mts": `import ports from "./dist/ports.cjs";
import { provideFlow } from "@openknot-ts/flow/wire";
export const flow = provideFlow([ports]);`,
  });
  await run(
    process.execPath,
    [tsc, "--ignoreConfig", "--module", "NodeNext", "--noCheck", "--sourceMap", "--outDir", "dist", "ports.cts"],
    { cwd: root },
  );
  const { stdout } = await run(process.execPath, ["-p", 'JSON.stringify(Object.keys(require("./dist/ports.cjs")))'], {
    cwd: root,
  });
  assert.deepEqual(JSON.parse(stdout), ["endpoint"]);
  const listed = await staticTargets(root, undefined, null);
  assert.deepEqual(
    listed.map(({ application }) => declarationOf(application)),
    ["flow"],
  );
  const { graph } = await pick(root, "static:flow:", "main.mts");
  const endpoint = graph.definitions.find((node) => node.kind === "expose" && node.names.includes("endpoint"));
  assert.equal(endpoint?.location?.file, join(root, "ports.cts"));
});

test("CommonJS provider namespaces enumerate own exports while direct reads see hidden getters", async (t) => {
  const root = await workspace(t, "studio-own-commonjs-exports-");
  const flowEntry = fileURLToPath(new URL("../../openknot-flow/dist/index.js", import.meta.url));
  await files(root, {
    "ports.cts": `import { expose } from ${JSON.stringify(flowEntry)};
export const visible = expose({ run() {} });
const hidden = expose({ run() {} });
Object.defineProperty(exports, "hidden", { get: () => hidden });`,
    "main.mts":
      'import { runApplication } from "@openknot-ts/wire"; import { app } from "./app.mjs"; runApplication(app);',
  });
  await run(
    process.execPath,
    [
      tsc,
      "--ignoreConfig",
      "--module",
      "NodeNext",
      "--target",
      "ES2022",
      "--noCheck",
      "--outDir",
      join(root, "dist"),
      "ports.cts",
    ],
    { cwd: root },
  );
  // Enumeration sees the visible export only; a direct read still reaches the hidden getter.
  const { stdout } = await run(
    process.execPath,
    ["-p", 'JSON.stringify([Object.keys(require("./dist/ports.cjs")), typeof require("./dist/ports.cjs").hidden])'],
    { cwd: root },
  );
  assert.deepEqual(JSON.parse(stdout), [["visible"], "object"]);
  for (const [form, options, expected, importEquals] of [
    ["direct property", "{ inputs: [ports.hidden] }", ["hidden"]],
    ["direct import equals property", "{ inputs: [ports.hidden] }", ["hidden"], true],
    ["namespace", "{ modules: [composeModule({ providers: ports })] }", ["visible"]],
    ["namespace spread", "{ modules: [composeModule({ providers: { ...ports } })] }", ["visible"]],
  ] as const) {
    await t.test(form, async () => {
      await writeFile(
        join(root, "app.mts"),
        `import { composeModule, defineApplication } from "@openknot-ts/wire";
${importEquals ? 'import ports = require("./ports.cjs");' : 'import ports from "./ports.cjs";'}
export const app = defineApplication(${options});`,
      );
      await run(
        process.execPath,
        [
          tsc,
          "--ignoreConfig",
          "--module",
          "NodeNext",
          "--target",
          "ES2022",
          "--noCheck",
          "--outDir",
          join(root, "dist"),
          "app.mts",
          "ports.cts",
        ],
        { cwd: root },
      );
      const { graph } = await pick(root, "static:app:", "main.mts");
      assert.deepEqual(
        graph.definitions.filter(({ id }) => graph.inputs?.includes(id)).map(({ names }) => names[0]),
        expected,
      );
    });
  }
});

for (const [form, source] of [
  ["namespace import", 'import * as ports from "./ports.js"; const source = ports;'],
  ["import loader", 'const source = () => import("./ports.js");'],
] as const) {
  test(`a default exposure through a Flow ${form} belongs to the composed Flow`, async (t) => {
    const root = await workspace(t, "studio-default-namespace-input-");
    await files(root, {
      "ports.ts": `import { expose } from "@openknot-ts/flow"; export default expose({});`,
      "main.ts": `import { defineApplication, runApplication } from "@openknot-ts/wire";
import { provideFlow } from "@openknot-ts/flow/wire";
${source}
export const flow = provideFlow([source]);
runApplication(defineApplication({ modules: [flow] }));`,
    });
    const listed = await staticTargets(root, undefined, null);
    assert.deepEqual(
      listed
        .filter(({ application }) => application.id.startsWith("static:flow:"))
        .map(({ application }) => declarationOf(application)),
      ["flow"],
    );
    for (const prefix of ["static:flow:", "static:app:"]) {
      const { graph } = await pick(root, prefix, "main.ts");
      const inputs = graph.definitions.filter((node) => node.kind === "expose");
      assert.equal(inputs.length, 1);
      assert.equal(inputs[0]!.location?.file, join(root, "ports.ts"));
      if (prefix === "static:app:") {
        assert.deepEqual(graph.inputs, [inputs[0]!.id]);
      }
    }
  });
}

test("a JavaScript source map with a local file URI sourceRoot locates the active App input", async (t) => {
  const root = await workspace(t, "studio-file-source-root-");
  const sourceDir = "source files";
  await files(root, {
    "package.json": moduleManifest,
    [`${sourceDir}/factory file.ts`]: `import { expose } from "@openknot-ts/flow";\n\nexport const endpoint = expose({});`,
    "tsconfig.build.json": JSON.stringify({
      compilerOptions: {
        module: "NodeNext",
        declaration: true,
        sourceMap: true,
        noCheck: true,
        rootDir: sourceDir,
        outDir: "dist",
        sourceRoot: pathToFileURL(`${join(root, sourceDir)}/`).href,
      },
      include: [sourceDir],
    }),
    "main.ts": `import { defineApplication, runApplication } from "@openknot-ts/wire";
import { endpoint } from "./dist/factory file.js";
runApplication(defineApplication({ inputs: [endpoint] }));`,
  });
  await run(process.execPath, [tsc, "-p", join(root, "tsconfig.build.json")]);
  const generated = join(root, "dist/factory file.js");
  const mapPath = `${generated}.map`;
  const [code, mapText] = await Promise.all([readFile(generated, "utf8"), readFile(mapPath, "utf8")]);
  for (const form of ["sourceRoot", "relative URI in sources", "sources", "sourceMappingURL"] as const) {
    await t.test(form, async () => {
      const map = JSON.parse(mapText);
      if (form === "relative URI in sources") {
        map.sources = ["factory%20file.ts"];
      }
      if (form === "sources") {
        map.sourceRoot = "";
        map.sources = [pathToFileURL(join(root, sourceDir, "factory file.ts")).href];
      }
      await writeFile(mapPath, JSON.stringify(map));
      await writeFile(
        generated,
        form === "sourceMappingURL"
          ? code.replace("sourceMappingURL=factory file.js.map", `sourceMappingURL=${pathToFileURL(mapPath).href}`)
          : code,
      );
      const { graph } = await pick(root, "static:app:", "main.ts");
      assert.equal(graph.inputs?.length, 1);
      const node = graph.definitions.find(({ id }) => id === graph.inputs![0]);
      assert.equal(node?.kind, "expose");
      assert.equal(node.location?.file, join(root, sourceDir, "factory file.ts"));
      assert.equal(node.location?.line, 3);
    });
  }
});

for (const [form, deletion] of [
  ["let alias", "let alias = exports; delete alias.endpoint;"],
  ["parenthesized delete", "(delete exports.endpoint);"],
] as const) {
  test(`a CommonJS ${form} removes the endpoint from the App`, async (t) => {
    const root = await workspace(t, "studio-commonjs-delete-input-");
    const source = `const { expose } = ${commonJsApi("flow")}; exports.endpoint = expose({ run() {} });`;
    await files(root, {
      "ports.cts": source,
      "main.ts": `import { defineApplication, runApplication } from "@openknot-ts/wire";
import { provideFlow } from "@openknot-ts/flow/wire";
import ports from "./ports.cts";
runApplication(defineApplication({ modules: [provideFlow([ports])] }));`,
    });
    assert.equal(commonJsExportTypes(join(root, "ports.cts")).endpoint, "object");
    const before = (await pick(root, "static:app:", "main.ts")).graph;
    assert.ok(before.definitions.some((node) => before.inputs?.includes(node.id) && node.names.includes("endpoint")));

    await writeFile(join(root, "ports.cts"), `${source} ${deletion}`);
    assert.equal(commonJsExportTypes(join(root, "ports.cts")).endpoint, undefined);
    const { graph } = await pick(root, "static:app:", "main.ts");
    assert.deepEqual(
      {
        app: graph.definitions.filter((node) => node.names.includes("endpoint")).map((node) => node.names[0]),
        inputs: graph.inputs,
      },
      { app: [], inputs: [] },
    );
  });
}

test("TypeScript emitted JSX, decorator, and re-export edges determine App mutations", async (t) => {
  const root = await workspace(t, "studio-emit-edges-");
  await files(root, {
    "package.json": moduleManifest,
    "tsconfig.json": JSON.stringify({
      compilerOptions: {
        module: "NodeNext",
        target: "ES2022",
        jsx: "react",
        jsxFactory: "h",
        experimentalDecorators: true,
        emitDecoratorMetadata: true,
        verbatimModuleSyntax: false,
        outDir: "dist",
        noCheck: true,
      },
      include: ["*.ts", "*.tsx"],
    }),
    "ports.ts": `import { expose } from "@openknot-ts/flow"; export const ports = { endpoint: expose({}) };`,
    "mutate.ts": `import { ports } from "./ports.js"; ports.endpoint = null as never;
export function h() {} export function custom() {} export class Marker {} export interface Options {}`,
  });
  for (const [source, emitted] of [
    ['import { h } from "./mutate.js"; const view = <div />;', true],
    ['/** @jsx custom */\nimport { custom } from "./mutate.js"; const view = <div />;', true],
    ['import { Marker } from "./mutate.js"; function decorate() {} class Test { @decorate field!: Marker; }', true],
    ['import { Marker } from "./mutate.js"; class Test { field!: Marker; }', false],
    ['export { Options } from "./mutate.js";', false],
    ['export { Marker } from "./mutate.js";', true],
    ['import "./mutate.js";', true],
    ['import { h } from "./mutate.js";', false],
    ['import unused = require("./mutate.js");', false],
    ['import mutator = require("./mutate.js"); void mutator.h;', true],
  ] as const) {
    await writeFile(
      join(root, "main.tsx"),
      `${source}
import { ports } from "./ports.js";
import { defineApplication, runApplication } from "@openknot-ts/wire";
runApplication(defineApplication({ inputs: [ports.endpoint] }));`,
    );
    await run(process.execPath, [tsc, "-p", root]);
    const output = await readFile(join(root, "dist/main.js"), "utf8");
    assert.equal(output.includes("./mutate.js"), emitted, source);
    const { graph } = await pick(root, "static:app:", "main.tsx");
    assert.equal(graph.inputs?.length, emitted ? 0 : 1, source);
  }
});

test("Wire require startup uses the runtime value and scope", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "studio-require-runtime-export-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await files(root, {
    "package.json": moduleManifest,
    "tsconfig.json": '{"compilerOptions":{"module":"NodeNext"}}',
    "node_modules/@openknot-ts/wire/package.json": JSON.stringify({
      name: "@openknot-ts/wire",
      exports: { ".": { require: { types: "./index.d.cts", default: "./index.cjs" } } },
    }),
    "node_modules/@openknot-ts/wire/index.d.cts": "export declare function runApplication(value: unknown): void;",
  });
  for (const [value, entry, working] of [
    ["undefined", "main.cts", false],
    ["() => {}", "main.cts", true],
    ["() => {}", "main.mts", false],
    ["() => {}", "main.ts", false],
  ] as const) {
    await files(root, {
      "node_modules/@openknot-ts/wire/index.cjs": `exports.runApplication = ${value};`,
      [entry]: 'const { runApplication } = require("@openknot-ts/wire"); runApplication({});',
    });
    const path = join(root, entry);
    if (working) {
      await run(process.execPath, [path]);
    } else {
      await assert.rejects(run(process.execPath, [path]), /TypeError|ReferenceError/);
    }
    const targets = await staticTargets(root, [path], null);
    assert.equal(
      targets.some((target) => target.application.id.startsWith("static:app:")),
      working,
      value + entry,
    );
    await writeFile(path, 'import wire = require("@openknot-ts/wire"); wire.runApplication({});');
    await run(process.execPath, [
      tsc,
      "--ignoreConfig",
      "--module",
      "NodeNext",
      "--noCheck",
      "--outDir",
      join(root, "dist"),
      path,
    ]);
    const output = join(root, "dist", entry.replace(/ts$/, "js"));
    const callable = value !== "undefined";
    if (callable) {
      await run(process.execPath, [output]);
    } else {
      await assert.rejects(run(process.execPath, [output]), /TypeError/);
    }
    assert.equal(
      (await staticTargets(root, [path], null)).some((target) => target.application.id.startsWith("static:app:")),
      callable,
      value + entry,
    );
  }
});

test("an elided named interface import does not remove an App endpoint", async (t) => {
  const root = await workspace(t, "studio-elided-interface-import-");
  await files(root, {
    "tsconfig.json": JSON.stringify({
      compilerOptions: { module: "NodeNext", moduleResolution: "NodeNext", verbatimModuleSyntax: false },
    }),
    "ports.ts": `import { expose } from "@openknot-ts/flow"; export const ports = { endpoint: expose({}) };`,
    "mutate.ts": `import { ports } from "./ports.js"; ports.endpoint = null as never; export interface Options {}`,
    "main.ts": `import { Options } from "./mutate.js";
import { ports } from "./ports.js";
import { defineApplication, runApplication } from "@openknot-ts/wire";
export type Config = Options;
runApplication(defineApplication({ inputs: [ports.endpoint] }));`,
  });
  const { graph } = await pick(root, "static:app:", "main.ts");
  assert.ok(graph.definitions.some((node) => graph.inputs?.includes(node.id) && node.names.includes("endpoint")));
});

test("a named import and re-export through a type-only star do not feed a runtime Flow", async (t) => {
  const root = await workspace(t, "studio-type-star-flow-");
  await files(root, {
    "ports.ts": `import { expose } from "@openknot-ts/flow"; export const endpoint = expose({});`,
    "types.ts": `export type * from "./ports.js";`,
    "barrel.ts": `import { endpoint } from "./types.js"; export { endpoint };`,
    "main.ts": `import { expose } from "@openknot-ts/flow";
import { provideFlow } from "@openknot-ts/flow/wire";
import * as ports from "./barrel.js";
const active = expose({});
export const flow = provideFlow([ports, active]);`,
  });
  const { graph } = await pick(root, "static:flow:", "main.ts");
  // The type-only star leaves the exposure that `ports` declares out of the Flow, and it is a node beside the others.
  assert.deepEqual(
    graph.definitions.filter((node) => node.kind === "expose").flatMap((node) => node.names),
    ["active", "endpoint"],
  );
  assertUnconnected(graph, "endpoint");
});

test("CommonJS default aliases and barrels match Node and TypeScript interop", async (t) => {
  for (const [form, extension, marker] of [
    ["named default", "mts", false],
    ["barrel", "mts", false],
    ["named default", "cts", true],
    ["barrel", "cts", true],
  ] as const) {
    await t.test(`${extension} ${form}`, async (subtest) => {
      const root = await workspace(subtest, "studio-commonjs-default-interop-");
      const flow = fileURLToPath(new URL("../../openknot-flow/dist/index.js", import.meta.url));
      const suffix = extension === "mts" ? "mjs" : "cjs";
      const binding = 'import { default as ports } from "./ports.cjs";';
      const bridge =
        form === "barrel" ? 'export { default as ports } from "./ports.cjs";' : `${binding} export { ports };`;
      await files(root, {
        "ports.cts": `import { expose } from ${JSON.stringify(flow)};
${
  marker
    ? 'Object.defineProperty(exports, "__esModule", { value: true }); exports.default = { inner: expose({ run() {} }) }; exports.outer = expose({ run() {} });'
    : "module.exports = { outer: expose({ run() {} }) };"
}`,
        [`bridge.${extension}`]: bridge,
        "app.mts": `import { defineApplication } from "@openknot-ts/wire";
import { provideFlow } from "@openknot-ts/flow/wire";
${
  extension === "cts" && form === "barrel"
    ? `import bridge from "./bridge.${suffix}";`
    : extension === "cts" || form === "barrel"
      ? `import { ports } from "./bridge.${suffix}";`
      : binding
}
export const app = defineApplication({ modules: [provideFlow([${extension === "cts" && form === "barrel" ? "bridge.ports" : "ports"}])] });`,
        "main.mts":
          'import { runApplication } from "@openknot-ts/wire"; import { app } from "./app.mjs"; runApplication(app);',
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
          "app.mts",
          `bridge.${extension}`,
        ],
        { cwd: root },
      );
      if (marker) {
        assert.match(await readFile(join(root, "dist/bridge.cjs"), "utf8"), /__importDefault/);
      }
      const expected = marker ? ["inner"] : ["outer"];
      const { stdout } = await run(
        process.execPath,
        ["-p", `JSON.stringify(Object.keys(require("./dist/ports.cjs")${marker ? ".default" : ""}))`],
        { cwd: root },
      );
      assert.deepEqual(JSON.parse(stdout), expected);
      const { graph } = await pick(root, "static:app:", "main.mts");
      assert.deepEqual(
        graph.definitions.filter(({ id }) => graph.inputs?.includes(id)).flatMap(({ names }) => names),
        expected,
      );
    });
  }
});

test("CommonJS destructuring aliases control the final exports in the App", async (t) => {
  for (const [form, mutation] of [
    ["array", "const [alias] = [exports]; delete alias.endpoint;"],
    ["object", "const { alias } = { alias: exports }; alias.endpoint = 42;"],
    [
      "conditional assignment",
      'let alias = {}; if (JSON.parse("true")) ({ alias } = { alias: exports }); delete alias.endpoint;',
    ],
  ] as const) {
    await t.test(form, async (subtest) => {
      const root = await workspace(subtest, "studio-commonjs-destructured-alias-");
      const flow = fileURLToPath(new URL("../../openknot-flow/dist/index.js", import.meta.url));
      await files(root, {
        "ports.cts": `import { expose } from ${JSON.stringify(flow)};
export const endpoint = expose({ run() {} }); export const kept = expose({ run() {} }); ${mutation}`,
        "main.mts": `import { defineApplication, runApplication } from "@openknot-ts/wire";
import { provideFlow } from "@openknot-ts/flow/wire";
import ports from "./ports.cjs";
runApplication(defineApplication({ modules: [provideFlow([ports])] }));`,
      });
      await run(
        process.execPath,
        [tsc, "--ignoreConfig", "--module", "NodeNext", "--noCheck", "--outDir", "dist", "ports.cts"],
        { cwd: root },
      );
      const { stdout } = await run(
        process.execPath,
        [
          "-p",
          'JSON.stringify(Object.entries(require("./dist/ports.cjs")).filter(([, value]) => value?.kind === "expose").map(([key]) => key))',
        ],
        { cwd: root },
      );
      assert.deepEqual(JSON.parse(stdout), ["kept"]);
      const { graph } = await pick(root, "static:app:", "main.mts");
      assert.deepEqual(
        graph.definitions.filter(({ id }) => graph.inputs?.includes(id)).flatMap(({ names }) => names),
        form === "object" ? [] : ["kept"],
      );
      if (form === "object") {
        assert.ok(graph.problems.some(({ message }) => message.includes("invalid export 'endpoint'")));
      }
    });
  }
});

test("an imported module can change a shared CommonJS export before provideFlow", async (t) => {
  const root = await workspace(t, "studio-commonjs-shared-export-");
  const flow = fileURLToPath(new URL("../../openknot-flow/dist/index.js", import.meta.url));
  await files(root, {
    "ports.cts": `import { expose } from ${JSON.stringify(flow)};
exports.endpoint = expose({ run() {} }); exports.kept = expose({ run() {} });`,
    "app.mts": `import { defineApplication } from "@openknot-ts/wire";
import { provideFlow } from "@openknot-ts/flow/wire";
import ports from "./dist/ports.cjs";
import "./mutate.mts";
export const app = defineApplication({ modules: [provideFlow([ports])] });`,
    "main.mts":
      'import { runApplication } from "@openknot-ts/wire"; import { app } from "./app.mts"; runApplication(app);',
    // What the runtime exposes once the importing module has run its mutation.
    "exports.mjs": `import "./mutate.mts";
import ports from "./dist/ports.cjs";
console.log(JSON.stringify(Object.keys(ports)));`,
  });
  await run(
    process.execPath,
    [tsc, "--ignoreConfig", "--module", "NodeNext", "--sourceMap", "--noCheck", "--outDir", "dist", "ports.cts"],
    { cwd: root },
  );
  for (const [description, mutation, uncertain, expected] of [
    ["definite delete", "delete alias.endpoint;", false, ["kept"]],
    ["conditional delete", 'if (JSON.parse("true")) delete alias.endpoint;', true, ["kept"]],
    ["replacement", "alias.endpoint = expose({ run() {} });", false, ["endpoint", "kept"]],
  ] as const) {
    await t.test(description, async () => {
      await writeFile(
        join(root, "mutate.mts"),
        `import { expose } from ${JSON.stringify(flow)};
import { default as shared } from "./dist/ports.cjs"; const [alias] = [shared]; ${mutation}`,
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
      assert.equal(
        graph.problems.some(({ message }) => message.includes("cannot be resolved")),
        uncertain,
      );
      if (description === "replacement") {
        assert.equal(
          graph.definitions.find(({ names }) => names.includes("endpoint"))?.location?.file,
          join(root, "mutate.mts"),
        );
      }
    });
  }
});

test("TypeScript source maps accept a colon in the emitted basename and relative source root", async (t) => {
  const root = await workspace(t, "studio-colon-source-map-");
  await files(root, {
    "source:files/a:b.mts":
      'import { expose } from "@openknot-ts/flow";\nexport const endpoint = expose({ run() {} });',
    "main.mts": `import { defineApplication, runApplication } from "@openknot-ts/wire";
import { endpoint } from "./dist/a:b.mjs"; runApplication(defineApplication({ inputs: [endpoint] }));`,
  });
  await run(
    process.execPath,
    [
      tsc,
      "--ignoreConfig",
      "--module",
      "NodeNext",
      "--sourceMap",
      "--declaration",
      "--noCheck",
      "--rootDir",
      "source:files",
      "--sourceRoot",
      "../source:files/",
      "--outDir",
      "dist",
      "source:files/a:b.mts",
    ],
    { cwd: root },
  );
  const generated = join(root, "dist/a:b.mjs");
  const code = await readFile(generated, "utf8");
  const map = JSON.parse(await readFile(`${generated}.map`, "utf8"));
  assert.deepEqual(map.sources, ["a:b.mts"]);
  for (const [url, source, sourceRoot = map.sourceRoot] of [
    ["a:b.mjs.map", "a:b.mts"],
    ["./a:b.mjs.map", "./a:b.mts"],
    ["./a%3Ab.mjs.map", "a%3Ab.mts", "../source%3Afiles/"],
  ]) {
    await writeFile(generated, code.replace(/sourceMappingURL=.*/, `sourceMappingURL=${url}`));
    await writeFile(`${generated}.map`, JSON.stringify({ ...map, sourceRoot, sources: [source] }));
    const { graph } = await pick(root, "static:app:", "main.mts");
    const endpoint = graph.definitions.find(({ id }) => graph.inputs?.includes(id));
    assert.equal(endpoint?.location?.file, join(root, "source:files/a:b.mts"), url);
    assert.equal(endpoint.location?.line, 2);
  }
});

test("TypeScript source maps resolve emitted file-prefixed basenames", async (t) => {
  const root = await workspace(t, "studio-colon-source-map-");
  await files(root, {
    "source:files/file:b.mts":
      'import { expose } from "@openknot-ts/flow";\nexport const endpoint = expose({ run() {} });',
    "main.mts": `import { defineApplication, runApplication } from "@openknot-ts/wire";
import { endpoint } from "./dist/file:b.mjs"; runApplication(defineApplication({ inputs: [endpoint] }));`,
  });
  await run(
    process.execPath,
    [
      tsc,
      "--ignoreConfig",
      "--module",
      "NodeNext",
      "--sourceMap",
      "--declaration",
      "--noCheck",
      "--rootDir",
      "source:files",
      "--sourceRoot",
      "../source:files/",
      "--outDir",
      "dist",
      "source:files/file:b.mts",
    ],
    { cwd: root },
  );
  const generated = join(root, "dist/file:b.mjs");
  const code = await readFile(generated, "utf8");
  const map = JSON.parse(await readFile(`${generated}.map`, "utf8"));
  assert.deepEqual(map.sources, ["file:b.mts"]);
  assert.match(code, /sourceMappingURL=file:b\.mjs\.map/);
  for (const [url, source, sourceRoot = map.sourceRoot] of [
    ["file:b.mjs.map", "file:b.mts"],
    ["./file:b.mjs.map", "./file:b.mts"],
    ["./file%3Ab.mjs.map", "file%3Ab.mts", "../source%3Afiles/"],
    [pathToFileURL(`${generated}.map`).href, pathToFileURL(join(root, "source:files/file:b.mts")).href],
  ]) {
    await writeFile(generated, code.replace(/sourceMappingURL=.*/, `sourceMappingURL=${url}`));
    await writeFile(`${generated}.map`, JSON.stringify({ ...map, sourceRoot, sources: [source] }));
    const { graph } = await pick(root, "static:app:", "main.mts");
    const endpoint = graph.definitions.find(({ id }) => graph.inputs?.includes(id));
    assert.equal(endpoint?.location?.file, join(root, "source:files/file:b.mts"), url);
    assert.equal(endpoint.location?.line, 2);
  }
});

test("CommonJS destructuring through an array binding or default preserves the exports identity", async (t) => {
  for (const [name, binding, uncertain = false] of [
    ["array binding", "const refs = [exports]; const [alias] = refs;"],
    ["array hole with default", "const [alias = exports] = [,];"],
    ["undefined through a binding", "const missing = undefined; let alias; [alias = exports] = [missing];"],
    ["unknown default", 'const [alias = exports] = [JSON.parse("null") ?? undefined];', true],
    ["shorthand assignment default", "let alias; ({ alias = exports } = {});"],
    ["computed binding key", 'const { ["ref"]: alias } = { ["ref"]: exports };'],
    ["computed assignment key", "let alias; ({ [0]: alias } = { [0]: exports });"],
    ["binding default", "const [alias = exports] = [];"],
    ["object binding default", "const { alias = exports } = {};"],
    ["array assignment default", "let alias; [alias = exports] = [];"],
    ["captured before rebinding", "const refs = [exports]; exports = {}; const [alias] = refs;"],
  ] as const) {
    await t.test(name, async (subtest) => {
      const root = await workspace(subtest, "studio-commonjs-indirect-alias-");
      const flow = fileURLToPath(new URL("../../openknot-flow/dist/index.js", import.meta.url));
      await files(root, {
        "ports.cts": `import { expose } from ${JSON.stringify(flow)};
export const endpoint = expose({ run() {} }); export const kept = expose({ run() {} });
${binding} delete alias.endpoint;`,
        "main.mts": `import { defineApplication, runApplication } from "@openknot-ts/wire";
import { provideFlow } from "@openknot-ts/flow/wire"; import ports from "./ports.cjs";
runApplication(defineApplication({ modules: [provideFlow([ports])] }));`,
      });
      await run(
        process.execPath,
        [tsc, "--ignoreConfig", "--module", "NodeNext", "--noCheck", "--outDir", "dist", "ports.cts"],
        { cwd: root },
      );
      const { stdout } = await run(
        process.execPath,
        ["-p", 'JSON.stringify(Object.keys(require("./dist/ports.cjs")))'],
        { cwd: root },
      );
      assert.deepEqual(JSON.parse(stdout), ["kept"]);
      const { graph } = await pick(root, "static:app:", "main.mts");
      assert.equal(
        graph.problems.some(({ message }) => message.includes("cannot be resolved")),
        uncertain,
      );
      assert.deepEqual(
        graph.definitions.filter(({ id }) => graph.inputs?.includes(id)).flatMap(({ names }) => names),
        ["kept"],
      );
    });
  }
});

test("CommonJS input mutations are observed at the composition site", async (t) => {
  const root = await workspace(t, "studio-commonjs-observation-");
  const flow = fileURLToPath(new URL("../../openknot-flow/dist/index.js", import.meta.url));
  await files(root, {
    "ports.cts": `import { expose } from ${JSON.stringify(flow)};
export const endpoint = expose({ run() {} }); export const kept = expose({ run() {} });`,
    "app.mts": `import { defineApplication } from "@openknot-ts/wire";
import { provideFlow } from "@openknot-ts/flow/wire"; import ports from "./ports.cjs";
const sources = [ports]; const [alias] = [ports];
delete alias.endpoint;
export const flow = provideFlow(sources);
delete alias.kept;
export const app = defineApplication({ modules: [flow] });`,
    "main.mts":
      'import { runApplication } from "@openknot-ts/wire"; import { app } from "./app.mjs"; runApplication(app);',
    "describe.mjs": `import { describeApplication } from "@openknot-ts/wire";
import { app } from "./dist/app.mjs";
const graph = await describeApplication(app);
console.log(graph.definitions.filter(node => node.roles.includes("root")).length);`,
  });
  const app = join(root, "app.mts");
  const source = await readFile(app, "utf8");
  for (const [label, deletion, uncertain] of [
    ["definite write", "delete alias.endpoint;", false],
    ["conditional write", 'if (JSON.parse("true")) delete alias.endpoint;', true],
    ["imported object binding default", "delete alias.endpoint;", false],
  ] as const) {
    await t.test(label, async () => {
      const binding =
        label === "imported object binding default" ? "const { alias = ports } = {};" : "const [alias] = [ports];";
      await writeFile(
        app,
        source.replace("const [alias] = [ports];", binding).replace("delete alias.endpoint;", deletion),
      );
      await run(
        process.execPath,
        [tsc, "--ignoreConfig", "--module", "NodeNext", "--noCheck", "--outDir", "dist", "ports.cts", "app.mts"],
        { cwd: root },
      );
      const { stdout } = await run(process.execPath, ["describe.mjs"], { cwd: root });
      assert.equal(stdout.trim(), "1");
      for (const [prefix, file] of [
        ["static:app:", "main.mts"],
        ["static:flow:", "app.mts"],
      ] as const) {
        const { graph } = await pick(root, prefix, file);
        // `endpoint` is declared, so it is a node whether or not the module still has it: what the Flow takes is what it has.
        assert.deepEqual(
          graph.definitions
            .filter((node) => node.kind === "expose" && connected(graph, node))
            .flatMap(({ names }) => names),
          ["kept"],
        );
      }
      const { graph } = await pick(root, "static:app:", "main.mts");
      assert.equal(
        graph.problems.some(({ message }) => message.includes("alias.endpoint")),
        uncertain,
      );
    });
  }
});

test("CommonJS truthy markers and default-object mutations match TypeScript and Node", async (t) => {
  const root = await workspace(t, "studio-commonjs-default-mutation-");
  const flow = fileURLToPath(new URL("../../openknot-flow/dist/index.js", import.meta.url));
  await files(root, {
    "ports.cts": `import { expose } from ${JSON.stringify(flow)};
module.exports = exports = { __esModule: "yes" };
exports.default = { endpoint: expose({ run() {} }), kept: expose({ run() {} }) };`,
    "mutate.cts": `import ports from "./ports.cjs"; const [alias] = [ports]; delete alias.endpoint;
export { ports };`,
    "app.mts": `import { defineApplication } from "@openknot-ts/wire";
import { provideFlow } from "@openknot-ts/flow/wire"; import { ports } from "./mutate.cjs";
export const app = defineApplication({ modules: [provideFlow([ports])] });`,
    "main.mts":
      'import { runApplication } from "@openknot-ts/wire"; import { app } from "./app.mjs"; runApplication(app);',
    // The runtime state after mutate.cts has run its deletion.
    "exports.mjs": `import { ports } from "./dist/mutate.cjs";
console.log(JSON.stringify(Object.keys(ports)));`,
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
      "mutate.cts",
      "app.mts",
    ],
    { cwd: root },
  );
  assert.match(await readFile(join(root, "dist/mutate.cjs"), "utf8"), /mod && mod\.__esModule/);
  const { stdout } = await run(process.execPath, ["exports.mjs"], { cwd: root });
  assert.deepEqual(JSON.parse(stdout), ["kept"]);
  const { graph } = await pick(root, "static:app:", "main.mts");
  assert.deepEqual(
    graph.definitions.filter(({ id }) => graph.inputs?.includes(id)).flatMap(({ names }) => names),
    ["kept"],
  );
});

test("a CommonJS export of a variable that is given another later is what the variable held when it was exported", async (t) => {
  const root = await workspace(t, "studio-commonjs-let-export-");
  const flow = fileURLToPath(new URL("../../openknot-flow/dist/index.js", import.meta.url));
  await files(root, {
    "ports.cts": `import { expose } from ${JSON.stringify(flow)};
module.exports = exports = { __esModule: "yes" };
let chosen = expose({ run() {} });
exports.default = { endpoint: chosen, kept: expose({ run() {} }) };
chosen = expose({ run() {} });`,
    "mutate.cts": `import ports from "./ports.cjs"; const [alias] = [ports]; delete alias.endpoint;
export { ports };`,
    "app.mts": `import { defineApplication } from "@openknot-ts/wire";
import { provideFlow } from "@openknot-ts/flow/wire"; import { ports } from "./mutate.cjs";
export const app = defineApplication({ modules: [provideFlow([ports])] });`,
    "main.mts":
      'import { runApplication } from "@openknot-ts/wire"; import { app } from "./app.mjs"; runApplication(app);',
    // The runtime state after mutate.cts has run its deletion.
    "exports.mjs": `import { ports } from "./dist/mutate.cjs";
console.log(JSON.stringify(Object.keys(ports)));`,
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
      "mutate.cts",
      "app.mts",
    ],
    { cwd: root },
  );
  assert.match(await readFile(join(root, "dist/mutate.cjs"), "utf8"), /mod && mod\.__esModule/);
  const { stdout } = await run(process.execPath, ["exports.mjs"], { cwd: root });
  assert.deepEqual(JSON.parse(stdout), ["kept"]);
  const { graph } = await pick(root, "static:app:", "main.mts");
  assert.deepEqual(
    graph.definitions.filter(({ id }) => graph.inputs?.includes(id)).flatMap(({ names }) => names),
    ["kept"],
  );
});

test("a CommonJS marker that a constant takes from a variable that is given another value later is read as Node reads it", async (t) => {
  const root = await workspace(t, "studio-commonjs-marker-variable-");
  const flow = fileURLToPath(new URL("../../openknot-flow/dist/index.js", import.meta.url));
  await files(root, {
    // The constant holds what the variable held when it was read: `"yes"`, which is truthy.
    "ports.cts": `import { expose } from ${JSON.stringify(flow)};
let flag = "yes"; const marker = flag; flag = "";
module.exports = exports = { __esModule: marker };
exports.default = { endpoint: expose({ run() {} }), kept: expose({ run() {} }) };`,
    "mutate.cts": `import ports from "./ports.cjs"; const [alias] = [ports]; delete alias.endpoint;
export { ports };`,
    "app.mts": `import { defineApplication } from "@openknot-ts/wire";
import { provideFlow } from "@openknot-ts/flow/wire"; import { ports } from "./mutate.cjs";
export const app = defineApplication({ modules: [provideFlow([ports])] });`,
    "main.mts":
      'import { runApplication } from "@openknot-ts/wire"; import { app } from "./app.mjs"; runApplication(app);',
    // The runtime state after mutate.cts has run its deletion.
    "exports.mjs": `import { ports } from "./dist/mutate.cjs";
console.log(JSON.stringify(Object.keys(ports)));`,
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
      "mutate.cts",
      "app.mts",
    ],
    { cwd: root },
  );
  const { stdout } = await run(process.execPath, ["exports.mjs"], { cwd: root });
  assert.deepEqual(JSON.parse(stdout), ["kept"]);
  const { graph } = await pick(root, "static:app:", "main.mts");
  assert.deepEqual(
    graph.definitions.filter(({ id }) => graph.inputs?.includes(id)).flatMap(({ names }) => names),
    JSON.parse(stdout),
  );
});

test("a constant is what it is for the runtime, also as a minifier writes it", async (t) => {
  const flow = commonJsApi("flow");
  for (const barrel of [
    `Object.defineProperty(exports,"__esModule",{value:!0});var f=${flow};Object.defineProperty(exports,"expose",{enumerable:!0,get:function(){return f.expose}});`,
    `exports.expose=${flow}.expose;if(!1)exports.expose=null;`,
    `if(!0)exports.expose=${flow}.expose;`,
  ]) {
    const root = await workspace(t, "studio-minified-");
    await files(root, {
      "node_modules/barrel/package.json": '{ "name": "barrel", "main": "index.js" }',
      "node_modules/barrel/index.js": barrel,
      "app.cts": 'const { expose } = require("barrel"); exports.endpoint = expose({ run() {} });',
    });
    assert.equal(commonJsExportTypes(join(root, "app.cts")).endpoint, "object");
    const targets = await staticTargets(root);
    assert.deepEqual(
      targets.flatMap(({ graph }) => graph.definitions.map(({ kind, names }) => `${kind} ${names}`)),
      ["expose endpoint"],
      barrel,
    );
  }
});
