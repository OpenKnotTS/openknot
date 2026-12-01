import { graphSchema } from "../src/application-graph.ts";
import { refreshedDeclaration } from "../src/graph.ts";
import type { Graph } from "../src/graph.ts";
import { mappedSourceFile, sourceMapPath } from "../src/source-map.ts";
import { connectStudio, serverPath } from "./fixtures/studio.ts";
import {
  commonJsApi,
  commonJsExportTypes,
  moduleManifest,
  packageManifest,
  staticTargets,
} from "./fixtures/workspace.ts";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, symlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";

const run = promisify(execFile);
const tsc = fileURLToPath(new URL("../node_modules/typescript/bin/tsc", import.meta.url));

/** A temporary workspace in which the OpenKnot packages resolve to this checkout. */
async function workspace(t: TestContext, prefix: string) {
  const root = await mkdtemp(join(tmpdir(), prefix));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, "node_modules/@openknot-ts"), { recursive: true });
  for (const name of ["wire", "flow", "behavior"]) {
    await symlink(
      fileURLToPath(new URL(`../../openknot-${name}`, import.meta.url)),
      join(root, `node_modules/@openknot-ts/${name}`),
    );
  }
  await writeFile(join(root, "package.json"), packageManifest());
  return root;
}

const files = async (root: string, sources: Record<string, string>) => {
  for (const [name, code] of Object.entries(sources)) {
    await mkdir(join(root, name, ".."), { recursive: true });
    await writeFile(join(root, name), code);
  }
};

const pick = async (root: string, prefix: string, file: string) => {
  const listed = await staticTargets(root, undefined, null);
  const found = listed.find((target) => target.application.id.startsWith(prefix) && target.application.file === file);
  assert.ok(found, `${prefix} ${file} is listed: ${listed.map((target) => target.application.id).join(", ")}`);
  const selected = await staticTargets(root, undefined, found.application.id);
  return selected.find((target) => target.application.id === found.application.id)!;
};

test("factory relations distinguish creations and preserve aliases", async (t) => {
  const root = await workspace(t, "studio-factory-relations-");
  await files(root, {
    "package.json": moduleManifest,
    "commands.ts": `import { command } from "@openknot-ts/flow";
const make = () => command()({ run() {} });
export const first = make(); export const second = make(); export const alias = second;`,
    "endpoint.ts": `import { expose } from "@openknot-ts/flow"; import { first, alias } from "./commands.js";
const options = { handler: first }; export const endpoint = expose({ ...options, handler: alias });`,
  });
  const targets = await staticTargets(root);
  assert.deepEqual(targets.map((target) => `${target.application.file}:${target.application.name}`).sort(), [
    "commands.ts:first",
    "endpoint.ts:endpoint",
  ]);
  assert.ok(
    targets.some(
      (target) =>
        target.application.file === "commands.ts" &&
        target.graph.definitions.some((node) => node.names.includes("first")),
    ),
  );
  const graph = targets.find((target) => target.application.file === "endpoint.ts")!.graph;
  const endpoint = graph.definitions.find((node) => node.kind === "expose")!;
  const handler = graph.definitions.find(
    (node) => node.id === endpoint.dependencies.find((edge) => edge.name === "handler")?.id,
  );
  assert.ok(handler?.names.includes("second"));
});

test("operation models follow namespace member access", async (t) => {
  const root = await workspace(t, "studio-namespace-model-");
  await files(root, {
    "package.json": moduleManifest,
    "models.ts": 'import { model } from "@openknot-ts/behavior"; export const State = model({});',
    "operation.ts":
      'import { operation } from "@openknot-ts/behavior"; import * as models from "./models.js"; export const action = operation({ run(n) { return models["State"]["bump"](n); } });',
  });
  const graph = (await pick(root, "static:behavior:", "operation.ts")).graph;
  const model = graph.definitions.find((node) => node.kind === "model");
  const operation = graph.definitions.find((node) => node.kind === "operation");
  assert.ok(model);
  assert.ok(model.location?.file.endsWith("models.ts"));
  assert.ok(
    operation?.sections?.find((section) => section.name === "models")?.entries.some((entry) => entry.id === model.id),
  );
});

test("CommonJS function exports resolve through emitted JavaScript source maps", async (t) => {
  const root = await workspace(t, "studio-cjs-function-map-");
  await files(root, {
    "src/make.cts": `const { unit, defineApplication, composeModule } = ${commonJsApi("wire")};\nconst service = unit({ factory: () => 1 });\nconst createApp = () => defineApplication({ modules: [composeModule({ providers: { service } })] });\nexport { createApp as make };`,
    "emit.json": JSON.stringify({
      compilerOptions: {
        module: "nodenext",
        moduleResolution: "nodenext",
        sourceMap: true,
        noCheck: true,
        declaration: true,
        declarationMap: false,
        outDir: "dist",
        rootDir: "src",
        skipLibCheck: true,
        types: [],
      },
      include: ["src"],
    }),
    "main.ts":
      'import { runApplication } from "@openknot-ts/wire"; import { make } from "./dist/make.cjs"; runApplication(make());',
  });
  await run(process.execPath, [tsc, "-p", join(root, "emit.json")]);
  assert.equal(commonJsExportTypes(join(root, "dist/make.cjs")).make, "function");
  const graph = (await pick(root, "static:app:", "main.ts")).graph;
  const service = graph.definitions.find((node) => node.names.includes("service"));
  assert.equal(service?.location?.file, join(root, "src/make.cts"));
  assert.equal(service?.location?.line, 2);
});

test("external import equals is indexed in a CommonJS module", async (t) => {
  const root = await workspace(t, "studio-import-equals-");
  const entry = fileURLToPath(new URL("../../openknot-wire/dist/index.js", import.meta.url));
  await files(root, {
    "main.cts": `import wire = require(${JSON.stringify(entry)}); export {}; wire.runApplication(wire.defineApplication({}));`,
  });
  assert.equal(
    (await staticTargets(root, undefined, null)).filter((target) => target.application.id.startsWith("static:app:"))
      .length,
    1,
  );
});

test("ESM wrapper function resolves through JavaScript source map without declaration map", async (t) => {
  const root = await workspace(t, "studio-esm-wrapper-map-");
  await files(root, {
    "package.json": moduleManifest,
    "src/wrapper.ts":
      'import { defineApplication } from "@openknot-ts/wire"; export function make() { return defineApplication({ inputs: [] }); }',
    "emit.json": JSON.stringify({
      compilerOptions: {
        module: "nodenext",
        moduleResolution: "nodenext",
        declaration: true,
        sourceMap: true,
        outDir: "dist",
        rootDir: "src",
        skipLibCheck: true,
        types: [],
      },
      include: ["src"],
    }),
    "main.ts":
      'import { runApplication } from "@openknot-ts/wire"; import { make } from "./dist/wrapper.js"; runApplication(make());',
  });
  await run(process.execPath, [tsc, "-p", join(root, "emit.json")]);
  const graph = (await pick(root, "static:app:", "main.ts")).graph;
  assert.ok(!graph.problems.some((problem) => problem.includes("make()")));
});

test("a named ESM default factory maps its App dependency through inline source maps", async (t) => {
  const root = await workspace(t, "studio-default-factory-inline-map-");
  await files(root, {
    "package.json": packageManifest({
      name: "studio-factory",
      type: "module",
      exports: { ".": { types: "./dist/index.d.ts", import: "./dist/index.js" } },
    }),
    "tsconfig.json": JSON.stringify({ compilerOptions: { module: "nodenext", moduleResolution: "nodenext" } }),
    "src/index.ts": `import { defineApplication, unit } from "@openknot-ts/wire";
const dependency = unit({ factory: () => 1 });
export default function make() { return defineApplication({ modules: [dependency] }); }`,
    "emit.json": JSON.stringify({
      compilerOptions: {
        module: "nodenext",
        moduleResolution: "nodenext",
        outDir: "dist",
        rootDir: "src",
        skipLibCheck: true,
        types: [],
      },
      include: ["src"],
    }),
    "main.ts":
      'import { runApplication } from "@openknot-ts/wire"; import make from "studio-factory"; runApplication(make());',
  });
  await run(process.execPath, [
    tsc,
    "-p",
    join(root, "emit.json"),
    "--declaration",
    "--inlineSourceMap",
    "--inlineSources",
  ]);
  const { graph } = await pick(root, "static:app:", "main.ts");
  const dependency = graph.definitions.find((node) => node.names.includes("dependency"));
  assert.ok(dependency, `The selected App resolves make(): ${JSON.stringify(graph.problems)}`);
  assert.equal(dependency.location?.file, join(root, "src/index.ts"));
  assert.equal(dependency.location?.line, 2);
});

test("CommonJS startup uses its package condition and ignores local homonyms", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "studio-commonjs-conditions-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await files(root, {
    "package.json": moduleManifest,
    "tsconfig.json": JSON.stringify({
      compilerOptions: { module: "nodenext", moduleResolution: "nodenext" },
      include: ["*.cts"],
    }),
    "node_modules/@openknot-ts/wire/package.json": JSON.stringify({
      name: "@openknot-ts/wire",
      type: "module",
      exports: {
        ".": {
          import: { types: "./import.d.ts", default: "./import.js" },
          require: { types: "./require.d.cts", default: "./require.cjs" },
        },
      },
    }),
    "node_modules/@openknot-ts/wire/import.d.ts": "export declare const unrelated: number;",
    "node_modules/@openknot-ts/wire/import.js": "export const unrelated = 1;",
    "node_modules/@openknot-ts/wire/require.d.cts": "export declare function runApplication(value: unknown): void;",
    "node_modules/@openknot-ts/wire/require.cjs": "exports.runApplication = () => {};",
    "main.cts": `const { runApplication } = require("@openknot-ts/wire"); runApplication({});`,
    "local.cts": `const runApplication = (_: unknown) => {}; runApplication({});`,
    "shadow.cts": `function require(_: string) { return { runApplication(_: unknown) {} }; } const { runApplication } = require("@openknot-ts/wire"); runApplication({});`,
  });
  const targets = await staticTargets(root, undefined, null);
  assert.deepEqual(
    targets.map((target) => target.application.file),
    ["main.cts"],
  );
  await files(root, {
    "tsconfig.json": JSON.stringify({
      compilerOptions: {
        module: "nodenext",
        moduleResolution: "nodenext",
        paths: { "@openknot-ts/wire": ["./fake.cts"] },
      },
      include: ["*.cts"],
    }),
    "fake.cts": "export function runApplication(_: unknown) {}",
  });
  assert.deepEqual(await staticTargets(root, undefined, null), []);
});

test("CommonJS startup follows exported functions through require members", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "studio-commonjs-members-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await files(root, {
    "node_modules/@openknot-ts/wire/package.json": JSON.stringify({
      name: "@openknot-ts/wire",
      exports: {
        ".": {
          require: { types: "./require.d.cts", default: "./require.cjs" },
          import: { types: "./import.d.ts", default: "./import.js" },
        },
      },
    }),
    "node_modules/@openknot-ts/wire/require.d.cts": "export declare function runApplication(value: unknown): void;",
    "node_modules/@openknot-ts/wire/import.d.ts": "export declare const unrelated: number;",
    "node_modules/@openknot-ts/wire/require.cjs": "exports.runApplication = () => {};",
    "node_modules/@openknot-ts/wire/import.js": "export const unrelated = 1;",
    "direct.cts": `require("@openknot-ts/wire").runApplication({});`,
    "namespace.cts": `const wire = require("@openknot-ts/wire"); wire.runApplication({});`,
    "alias.cts": `const wire = require("@openknot-ts/wire"); const alias = wire; const { runApplication: start } = alias; start({});`,
    "mutated.cts": `const wire = require("@openknot-ts/wire"); const alias = wire; alias.runApplication = () => {}; wire.runApplication({});`,
    "mutated-direct.cts": `const wire = require("@openknot-ts/wire"); wire.runApplication = () => {}; require("@openknot-ts/wire").runApplication({});`,
    "mutated-destructure.cts": `const wire = require("@openknot-ts/wire"); wire.runApplication = () => {}; const { runApplication } = wire; runApplication({});`,
    "snapshot.cts": `const wire = require("@openknot-ts/wire"); const { runApplication } = wire; wire.runApplication = () => {}; runApplication({});`,
    "uncertain.cts": `const wire = require("@openknot-ts/wire"); declare function touch(value: unknown): void; touch(wire); wire.runApplication({});`,
    "callback.cts": `const wire = require("@openknot-ts/wire"); [1].forEach(() => { wire.runApplication = () => {}; }); wire.runApplication({});`,
    "reassigned.cts": `let wire = require("@openknot-ts/wire"); wire = { runApplication() {} }; wire.runApplication({});`,
    "other.cts": `const wire = require("@openknot-ts/wire"); wire.other = 1; wire.runApplication({});`,
    "shadow.cts": `function require(_: string) { return { runApplication(_: unknown) {} }; } require("@openknot-ts/wire").runApplication({});`,
    "typed-shadow.cts": `declare function require(_: string): typeof import("@openknot-ts/wire"); require("@openknot-ts/wire").runApplication({});`,
  });
  const targets = await staticTargets(root, undefined, null);
  assert.deepEqual(targets.map((target) => target.application.file).sort(), [
    "alias.cts",
    "direct.cts",
    "namespace.cts",
    "other.cts",
    "snapshot.cts",
  ]);
});

test("statically false ternaries do not discover unreachable startups", async (t) => {
  const root = await workspace(t, "studio-false-ternary-");
  await files(root, {
    "main.ts": `import { runApplication, defineApplication } from "@openknot-ts/wire";
const enabled = false; const app = defineApplication({});
enabled ? runApplication(app) : undefined;
function boot() { return enabled ? runApplication(app) : undefined; } boot();`,
  });
  const targets = await staticTargets(root, undefined, null);
  assert.equal(targets.filter((target) => target.application.id.startsWith("static:app:")).length, 0);
  await files(root, {
    "main.ts": `import { runApplication, defineApplication } from "@openknot-ts/wire";
const enabled = false; const app = defineApplication({});
enabled ? runApplication(app) : runApplication(app);
function boot() { return enabled ? runApplication(app) : undefined; } boot();`,
  });
  assert.equal(
    (await staticTargets(root, undefined, null)).filter((target) => target.application.id.startsWith("static:app:"))
      .length,
    1,
  );
  await files(root, {
    "main.ts": `import { runApplication, defineApplication } from "@openknot-ts/wire";
const enabled = Math.random() > 0.5; const app = defineApplication({});
enabled ? runApplication(app) : runApplication(app);`,
  });
  assert.equal(
    (await staticTargets(root, undefined, null)).filter((target) => target.application.id.startsWith("static:app:"))
      .length,
    2,
  );
});

test("startup discovery observes invoked mutations and ignores reads and unrelated modules", async (t) => {
  const root = await workspace(t, "studio-startup-effects-");
  await files(root, {
    "api.ts": `import { runApplication } from "@openknot-ts/wire";
export const safe = { start: runApplication }; export const changed = { start: runApplication };`,
    "main.ts": `import { defineApplication } from "@openknot-ts/wire"; import { safe, changed } from "./api.ts";
const app = defineApplication({}); Object.keys(safe); safe.start(app);
swap(); changed.start(app); function swap() { changed["start"] = () => {}; }`,
    "unrelated.ts": `import { safe } from "./api.ts"; safe.start = () => {};`,
    "tsconfig.json": JSON.stringify({
      compilerOptions: { module: "esnext", moduleResolution: "bundler" },
      include: ["*.ts"],
    }),
  });
  const targets = (await staticTargets(root, undefined, null)).filter((target) =>
    target.application.id.startsWith("static:app:"),
  );
  assert.equal(targets.length, 1);
});

test("modules that export only a composition or a standalone operation are Flows and Behaviors", async (t) => {
  const root = await workspace(t, "studio-compositions-");
  await files(root, {
    "exposures.ts": `import { command, expose } from "@openknot-ts/flow";
const one = expose({ handler: command()({ run() {} }) });
const two = expose({});
export const endpoints = expose.compose({ one, two });`,
    "operations.ts": `import { operation } from "@openknot-ts/behavior";
const first = operation({});
const second = operation({});
export const actions = operation.compose({ first, second });`,
    "script.ts": `import { operation, standalone } from "@openknot-ts/behavior";
export const run = standalone(operation({}));`,
  });
  const flow = await pick(root, "static:flow:", "exposures.ts");
  assert.deepEqual(
    flow.graph.definitions
      .filter((node) => node.kind === "expose")
      .flatMap((node) => node.names)
      .sort(),
    ["one", "two"],
  );
  const behavior = await pick(root, "static:behavior:", "operations.ts");
  // The composition is a node of its own, next to the operations that it groups.
  assert.deepEqual(behavior.graph.definitions.flatMap((node) => node.names).sort(), ["actions", "first", "second"]);
  assert.deepEqual(
    behavior.graph.definitions
      .filter((node) => node.kind === "operation")
      .flatMap((node) => node.names)
      .sort(),
    ["first", "second"],
  );
  const direct = await pick(root, "static:behavior:", "script.ts");
  assert.equal(direct.graph.definitions.filter((node) => node.kind === "operation").length, 1);
});

test("standalone overrides use the same resolution for helper and object forms", async (t) => {
  const root = await workspace(t, "studio-standalone-overrides-");
  const header = `import { operation, reader, standalone } from "@openknot-ts/behavior"; import { override } from "@openknot-ts/wire";
const query = reader()({}); const action = operation({ requirements: { query } }); const implementation = () => 1;\n`;
  await files(root, {
    "helper.ts": `${header}export const run = standalone(action, [override(query, implementation)]);`,
    "object.ts": `${header}export const run = standalone(action, [{ target: query, value: implementation }]);`,
  });
  for (const file of ["helper.ts", "object.ts"]) {
    const graph = (await pick(root, "static:behavior:", file)).graph;
    const query = graph.definitions.find((node) => node.kind === "reader");
    assert.equal(query?.binding, "override", file);
    assert.equal(query?.overrideValue, undefined, file);
    assert.ok(
      graph.problems.some((problem) => problem.includes("implementation")),
      file,
    );
  }
});

test("exported definitions without a startup are not targets", async (t) => {
  const root = await workspace(t, "studio-exports-");
  await files(root, {
    "app.ts": `import { defineApplication } from "@openknot-ts/wire";
const unused = defineApplication({});
const internal = defineApplication({});
export { internal as published };
export default defineApplication({});`,
  });
  const ids = (await staticTargets(root, undefined, null)).map((target) => target.application.id).sort();
  assert.deepEqual(ids, []);
});

test("provideFlow and provideBehavior follow a loader and a namespace import to the module's exports", async (t) => {
  const root = await workspace(t, "studio-sources-");
  await files(root, {
    "ports.ts": `import { expose } from "@openknot-ts/flow";
export const create = expose({});
export const read = expose({});`,
    "operations.ts": `import { operation } from "@openknot-ts/behavior";
export const make = operation({});`,
    "flow.ts": `import { provideFlow } from "@openknot-ts/flow/wire";
export const lazy = provideFlow([() => import("./ports.ts")]);`,
    "flow-namespace.ts": `import { provideFlow } from "@openknot-ts/flow/wire";
import * as ports from "./ports.ts";
export const eager = provideFlow([ports]);`,
    "behavior.ts": `import { provideBehavior } from "@openknot-ts/behavior/wire";
export const behaviors = provideBehavior([async () => await import("./operations.ts")]);`,
    "behavior-namespace.ts": `import { provideBehavior } from "@openknot-ts/behavior/wire"; import * as operations from "./operations.ts"; export const behavior = provideBehavior([operations]);`,
  });
  for (const [prefix, file, names] of [
    ["static:flow:", "flow.ts", ["create", "read"]],
    ["static:flow:", "flow-namespace.ts", ["create", "read"]],
    ["static:behavior:", "behavior.ts", ["make"]],
    ["static:behavior:", "behavior-namespace.ts", ["make"]],
  ] as const) {
    const target = await pick(root, prefix, file);
    assert.deepEqual(
      target.graph.definitions
        .filter((node) => node.kind !== "unit-of-work")
        .flatMap((node) => node.names)
        .sort(),
      names,
    );
    const declared = target.graph.definitions.filter((node) => node.kind !== "unit-of-work");
    assert.ok(declared.every((node) => /(?:ports|operations)\.ts$/.test(node.location?.file ?? "")));
  }
});

test("namespace and loader source diagnostics identify invalid exports", async (t) => {
  const root = await workspace(t, "studio-invalid-exports-");
  await files(root, {
    "ports.ts": `import { expose, guard } from "@openknot-ts/flow"; export const endpoint = expose({}); export const policy = guard()({ run() {} });`,
    "operations.ts": `import { operation, model } from "@openknot-ts/behavior"; export const action = operation({}); export const state = model({});`,
    "flow.ts": `import { provideFlow } from "@openknot-ts/flow/wire"; import * as ports from "./ports.ts"; export const flow = provideFlow([ports]);`,
    "behavior.ts": `import { provideBehavior } from "@openknot-ts/behavior/wire"; export const behavior = provideBehavior([() => import("./operations.ts")]);`,
  });
  for (const [kind, file, valid, invalid] of [
    ["flow", "flow.ts", "endpoint", "policy"],
    ["behavior", "behavior.ts", "action", "state"],
  ] as const) {
    const graph = (await pick(root, `static:${kind}:`, file)).graph;
    assert.equal(
      graph.definitions.some((node) => node.names.includes(valid)),
      kind === "behavior",
    );
    assert.ok(
      graph.problems.some((problem) => problem.includes(invalid)),
      JSON.stringify(graph.problems),
    );
  }
});

test("a handler that an exposure reaches is no Flow of its own, in a package or a script", async (t) => {
  const root = await workspace(t, "studio-reached-");
  await files(root, {
    "pkg/package.json": packageManifest({ name: "reached", exports: { ".": "./src/index.ts" } }),
    "pkg/src/index.ts": `export { endpoint } from "./exposures.ts";`,
    "pkg/src/exposures.ts": `import { expose } from "@openknot-ts/flow";
import { create } from "./commands.ts";
export const endpoint = expose({ handler: create });`,
    "pkg/src/commands.ts": `import { command } from "@openknot-ts/flow";
export const create = command()({ run() {} });`,
    "script/exposures.ts": `import { expose } from "@openknot-ts/flow";
import { create } from "./commands.ts";
export const endpoint = expose({ handler: create });`,
    "script/commands.ts": `import { command } from "@openknot-ts/flow";
export const create = command()({ run() {} });
export const alone = command()({ run() {} });`,
  });
  const listed = (await staticTargets(root, undefined, null))
    .map((target) => `${target.application.file}:${target.application.name}`)
    .sort();
  assert.deepEqual(listed, ["pkg/src/index.ts:reached", "script/commands.ts:alone", "script/exposures.ts:endpoint"]);
});

test("explicit bindings, composed ports and overrides all reach the selected graph", async (t) => {
  const root = await workspace(t, "studio-bindings-");
  await files(root, {
    "main.ts": `import { runApplication, defineApplication, override, plug, providePlugs, resource, unit, hook } from "@openknot-ts/wire";
import { writer } from "@openknot-ts/flow";
import { reader } from "@openknot-ts/behavior";
const database = resource({ initialize: () => 1 });
const clock = unit({ factory: () => 2 });
const warm = hook({ run() {} });
const stop = hook({ run() {} });
const listUsers = reader()({});
const listRoles = reader()({});
const saveUser = writer()({});
const readers = plug({ port: reader.compose({ listUsers, listRoles }), requirements: { database }, bind: () => ({}) });
const ports = writer.compose({ saveUser });
const writers = plug({ port: ports, requirements: { database }, bind: () => ({}) });
runApplication(
  defineApplication({ modules: [providePlugs([readers, writers])], resourceOrder: [database], startupTasks: [warm], shutdownTasks: [stop], inputs: [] }),
  { overrides: [override(clock, 3), override(database, 4)] },
);`,
  });
  const graph = (await pick(root, "static:app:", "main.ts")).graph;
  const named = (name: string) => graph.definitions.find((node) => node.names.includes(name))!;
  assert.deepEqual(
    graph.definitions
      .filter((node) => node.kind === "plug")
      .map((node) => node.references.length)
      .sort(),
    [1, 2],
  );
  const plugged = graph.definitions.filter((node) => node.kind === "plug").flatMap((node) => node.references);
  for (const member of ["listUsers", "listRoles", "saveUser"]) {
    assert.ok(plugged.includes(named(member).id), member);
  }
  for (const hookName of ["warm", "stop"]) {
    assert.equal(named(hookName).kind, "hook");
  }
  assert.equal(named("database").binding, "override");
  assert.equal(named("database").kind, "resource");
  // The unreachable override is reported, not drawn.
  assert.ok(!graph.definitions.some((node) => node.names.includes("clock")));
  assert.ok(graph.problems.some((problem) => problem.includes("clock")));
  assert.ok(!graph.problems.some((problem) => problem.includes("compose")));
});

test("a compiled package entry that re-exports from several modules is one entry", async (t) => {
  const root = await workspace(t, "studio-compiled-entry-");
  await files(root, {
    "package.json": packageManifest({
      name: "reexports",
      type: "module",
      exports: { ".": { types: "./build/index.d.ts" } },
    }),
    "src/index.ts": `export { first } from "./first.js";\nexport { second } from "./second.js";\n`,
    "src/first.ts": `// @ts-nocheck\nimport { command } from "@openknot-ts/flow";\nexport const first = command()({ run() {} });\n`,
    "src/second.ts": `// @ts-nocheck\nimport { expose } from "@openknot-ts/flow";\nexport const second = expose({});\n`,
    "emit.json": JSON.stringify({
      compilerOptions: {
        module: "nodenext",
        moduleResolution: "nodenext",
        declaration: true,
        declarationMap: true,
        emitDeclarationOnly: true,
        outDir: "build",
        rootDir: "src",
        types: [],
        skipLibCheck: true,
      },
      include: ["src"],
    }),
  });
  await run(process.execPath, [tsc, "-p", join(root, "emit.json")]);
  const flows = (await staticTargets(root, undefined, null)).filter((target) =>
    target.application.id.startsWith("static:flow:"),
  );
  assert.equal(flows.length, 1);
  assert.equal(flows[0]!.application.name, "reexports");
  assert.equal(flows[0]!.application.id, "static:flow:src/index.ts:module");
  const selected = (await staticTargets(root, undefined, flows[0]!.application.id)).find(
    (target) => target.application.id === flows[0]!.application.id,
  )!;
  assert.deepEqual(
    selected.graph.definitions
      .filter((node) => node.kind !== "unit-of-work")
      .flatMap((node) => node.names)
      .sort(),
    ["first", "second"],
  );
});

test("a JavaScript-mapped public Flow barrel uses its inherited TypeScript build directories", async (t) => {
  const root = await workspace(t, "studio-compiled-flow-barrel-");
  await files(root, {
    "package.json": packageManifest({
      name: "public-flow",
      type: "module",
      exports: {
        ".": { types: "./dist/index.d.ts", import: "./dist/index.js" },
        "./first": "./dist/first.js",
      },
    }),
    "config/emit.json": JSON.stringify({ compilerOptions: { rootDir: "../src", outDir: "../dist" } }),
    "tsconfig.build.json": JSON.stringify({
      extends: "./config/emit.json",
      compilerOptions: { module: "NodeNext", declaration: true, declarationMap: false, sourceMap: true, noCheck: true },
      include: ["src"],
    }),
    "src/index.ts": `export { first as publicFirst } from "./first.js"; export * from "./second.js";`,
    "src/first.ts": `import { expose } from "@openknot-ts/flow"; export const first = expose({});`,
    "src/second.ts": `import { expose } from "@openknot-ts/flow"; export const second = expose({});`,
  });
  const assertPublicFlow = async () => {
    const flows = (await staticTargets(root, undefined, null)).filter(({ application }) =>
      application.id.startsWith("static:flow:"),
    );
    assert.deepEqual(
      flows.map(({ application }) => application.id),
      ["static:flow:src/index.ts:module"],
    );
    const { graph } = await pick(root, "static:flow:", "src/index.ts");
    assert.deepEqual(
      graph.definitions
        .filter(({ kind }) => kind === "expose")
        .map((node) => node.location?.file)
        .sort(),
      [join(root, "src/first.ts"), join(root, "src/second.ts")],
    );
  };
  // The declared build directories identify the barrel even before the package is emitted.
  await assertPublicFlow();
  await run(process.execPath, [tsc, "-p", join(root, "tsconfig.build.json")]);
  await assertPublicFlow();
  // With the build config gone, the emitted JavaScript map still identifies its barrel.
  await rm(join(root, "tsconfig.build.json"));
  await assertPublicFlow();
});

test("emitted package entries distinguish same-name MTS and CTS Flow barrels", async (t) => {
  const root = await workspace(t, "studio-module-format-barrels-");
  await files(root, {
    "package.json": packageManifest({
      name: "dual-flow",
      type: "module",
      exports: { ".": "./dist/index.mjs", "./common/*": "./dist/*.cjs" },
    }),
    "config/emit.json": JSON.stringify({ compilerOptions: { rootDir: "../src", outDir: "../dist" } }),
    "tsconfig.build.json": JSON.stringify({
      extends: "./config/emit.json",
      compilerOptions: { module: "NodeNext", declaration: true, declarationMap: false, noCheck: true },
      include: ["src"],
    }),
    "src/index.mts": 'export { esm } from "./esm.mjs";',
    "src/index.cts": 'export { common } from "./common.mjs";',
    "src/esm.mts": 'import { expose } from "@openknot-ts/flow"; export const esm = expose({});',
    "src/common.mts": 'import { expose } from "@openknot-ts/flow"; export const common = expose({});',
  });
  await run(process.execPath, [tsc, "-p", join(root, "tsconfig.build.json")]);
  const targets = await staticTargets(root);
  assert.deepEqual(
    targets.map(({ application, graph }) => [application.file, graph.definitions.flatMap(({ names }) => names)]),
    [
      ["src/index.cts", ["common"]],
      ["src/index.mts", ["esm"]],
    ],
  );
});

test("a real CommonJS declaration map resolves the original source location", async (t) => {
  const root = await workspace(t, "studio-cts-map-");
  await files(root, {
    "pkg/src/part.cts": `// @ts-nocheck\nconst { unit } = ${commonJsApi("wire")};\nconst hint = "//# sourceMappingURL=not-a-map";\nexport const part = unit({ factory: () => 1 });\n`,
    "emit.json": JSON.stringify({
      compilerOptions: {
        module: "nodenext",
        moduleResolution: "nodenext",
        declaration: true,
        declarationMap: true,
        sourceMap: true,
        outDir: "pkg/build",
        rootDir: "pkg/src",
        types: [],
        skipLibCheck: true,
      },
      include: ["pkg/src"],
    }),
    "main.ts": `import { runApplication, defineApplication } from "@openknot-ts/wire"; import { part } from "./pkg/build/part.cjs"; runApplication(defineApplication({ modules: [part] }));`,
  });
  await run(process.execPath, [tsc, "-p", join(root, "emit.json")]);
  assert.equal(commonJsExportTypes(join(root, "pkg/build/part.cjs")).part, "object");
  const graph = (await pick(root, "static:app:", "main.ts")).graph;
  const part = graph.definitions.find((node) => node.names.includes("part"));
  assert.equal(part?.location?.file, join(root, "pkg/src/part.cts"), JSON.stringify(graph));
  assert.equal(part?.location?.line, 4);
  const original = join(root, "pkg/src/part.cts");
  await writeFile(original, "// changed after emit\n");
  const future = new Date(Date.now() + 2000);
  await utimes(original, future, future);
  const stale = (await pick(root, "static:app:", "main.ts")).graph;
  assert.ok(!stale.definitions.some((node) => node.names.includes("part")));
  assert.ok(stale.problems.some((problem) => problem.includes("part")));
});

test("declared sections belong to each primitive and preserve source order", async (t) => {
  const root = await workspace(t, "studio-sections-");
  await files(root, {
    "flow.ts": `import { expose, command, guard } from "@openknot-ts/flow";
import { operation } from "@openknot-ts/behavior";
const op = operation({});
const handler = command()({ requirements: { op }, run() {} });
const access = guard()({ run() {} });
export const endpoint = expose({ guards: { access }, handler });`,
    "behavior.ts": `import { operation } from "@openknot-ts/behavior";
const inner = operation({});
export const outer = operation({ requirements: { inner } });`,
    "main.ts": `import { runApplication, defineApplication } from "@openknot-ts/wire";
import { endpoint } from "./flow.ts";
runApplication(defineApplication({ inputs: [endpoint] }));`,
  });
  for (const [prefix, file] of [
    ["static:app:", "main.ts"],
    ["static:flow:", "flow.ts"],
  ] as const) {
    const graph = (await pick(root, prefix, file)).graph;
    const exposure = graph.definitions.find((node) => node.kind === "expose")!;
    const handler = graph.definitions.find((node) => node.kind === "command")!;
    assert.deepEqual(
      exposure.sections?.map((section) => section.name),
      ["guards", "handler"],
    );
    assert.deepEqual(
      handler.sections?.map((section) => section.name),
      ["requirements", "run", "unitOfWork"],
    );
    const uow = handler.sections?.find((section) => section.name === "unitOfWork")?.entries[0];
    assert.equal(uow?.name, "defaultUnitOfWork");
    assert.equal(graph.definitions.find((node) => node.id === uow?.id)?.kind, "unit-of-work");
    assert.equal(
      exposure.sections?.some((section) => section.entries.some((entry) => entry.name === "op")),
      false,
    );
    assert.equal(handler.sections?.[0]?.entries[0]?.name, "op");
  }
  const behavior = (await pick(root, "static:behavior:", "behavior.ts")).graph;
  const outer = behavior.definitions.find((node) => node.names.includes("outer"))!;
  assert.equal(outer.sections?.[0]?.entries[0]?.name, "inner");
});

test("App inputs are only selected ports, including composed members", async (t) => {
  const root = await workspace(t, "studio-app-inputs-");
  await files(root, {
    "main.ts": `import { runApplication, defineApplication, resource } from "@openknot-ts/wire";
import { expose, listener, command, topic, broadcast } from "@openknot-ts/flow";
const createRoleCommand = command()({ run() {} });
const first = expose({ handler: createRoleCommand });
const second = listener({ handler: createRoleCommand });
const unused = expose({}); const db = resource({ factory: () => ({}) });
const group = expose.compose({ first });
const events = topic({}); const messages = broadcast({});
const ports = [group, second, events, messages]; const selectedPorts = ports;
runApplication(defineApplication({ inputs: selectedPorts, modules: [db, unused] }));`,
  });
  const graph = (await pick(root, "static:app:", "main.ts")).graph;
  const nodes = graph.inputs!.map((id) => graph.definitions.find((node) => node.id === id)!);
  assert.deepEqual(
    nodes.map((node) => node.names[0]),
    ["first", "second", "events", "messages", "unused"],
  );
  const exposure = nodes[0]!;
  const handler = graph.definitions.find(
    (node) => node.id === exposure.dependencies.find((edge) => edge.name === "handler")?.id,
  )!;
  assert.ok(handler.names.includes("createRoleCommand"));
  assert.ok(!nodes.some((node) => node.kind === "resource"));
});

test("unknown later application options do not confirm overridden inputs", async (t) => {
  const root = await workspace(t, "studio-unknown-inputs-");
  await files(root, {
    "main.ts": `import { runApplication, defineApplication } from "@openknot-ts/wire";
import { expose } from "@openknot-ts/flow";
const endpoint = expose({}); declare const options: object;
runApplication(defineApplication({ inputs: [endpoint], ...options }));`,
  });
  const graph = (await pick(root, "static:app:", "main.ts")).graph;
  assert.deepEqual(graph.inputs, []);
  assert.ok(graph.problems.length > 0);
});

test("input factories and void startup wrappers resolve without unreachable calls", async (t) => {
  const root = await workspace(t, "studio-input-factory-");
  await files(root, {
    "main.ts": `import { runApplication, defineApplication } from "@openknot-ts/wire";
import { expose } from "@openknot-ts/flow";
const one = expose({}); const two = expose({});
const group = () => expose.compose({ one, two });
const inputs = () => [group()];
function start() { void runApplication(defineApplication({ inputs: inputs() })); return; runApplication(defineApplication({ inputs: [one] })); }
start();`,
  });
  const listed = (await staticTargets(root, undefined, null)).filter((item) =>
    item.application.id.startsWith("static:app:"),
  );
  assert.equal(listed.length, 1);
  const selected = await pick(root, "static:app:", "main.ts");
  assert.deepEqual(
    selected.graph.inputs?.map((id) => selected.graph.definitions.find((node) => node.id === id)?.names[0]),
    ["one", "two"],
  );
});

test("mutated imported input aliases do not confirm stale ports", async (t) => {
  const root = await workspace(t, "studio-input-mutation-");
  await files(root, {
    "ports.ts": `import { expose } from "@openknot-ts/flow"; export const old = expose({}); export const ports = [old];`,
    "main.ts": `import { ports } from "./ports.ts"; import { runApplication, defineApplication } from "@openknot-ts/wire";
const alias = ports; alias.pop(); runApplication(defineApplication({ inputs: ports }));`,
  });
  const graph = (await pick(root, "static:app:", "main.ts")).graph;
  assert.deepEqual(graph.inputs, []);
  assert.ok(graph.problems.some((problem) => problem.includes("ports")));
});

test("a mutation through a property alias does not confirm the old inputs", async (t) => {
  const root = await workspace(t, "studio-input-property-mutation-");
  await files(root, {
    "main.ts": `import { expose } from "@openknot-ts/flow"; import { runApplication, defineApplication } from "@openknot-ts/wire";
const endpoint = expose({}); const opts = { inputs: [endpoint] }; const alias = opts.inputs;
alias.pop(); runApplication(defineApplication(opts));`,
  });
  const graph = (await pick(root, "static:app:", "main.ts")).graph;
  assert.deepEqual(graph.inputs, []);
  assert.ok(graph.problems.some((problem) => problem.includes("opts")));
});

test("inputs are captured when the application is defined", async (t) => {
  const root = await workspace(t, "studio-input-snapshot-");
  await files(root, {
    "main.ts": `import { expose } from "@openknot-ts/flow"; import { runApplication, defineApplication } from "@openknot-ts/wire";
const port = expose({}); const inputs = [port]; const app = defineApplication({ inputs }); inputs.pop(); runApplication(app);`,
  });
  const graph = (await pick(root, "static:app:", "main.ts")).graph;
  assert.equal(graph.inputs?.length, 1);
  assert.ok(graph.definitions.some((node) => node.names.includes("port") && graph.inputs?.includes(node.id)));
});

test("destructured inputs are resolved and mutations do not retain stale ports", async (t) => {
  const root = await workspace(t, "studio-destructured-inputs-");
  const header = `import { expose } from "@openknot-ts/flow"; import { runApplication, defineApplication } from "@openknot-ts/wire"; const one = expose({});\n`;
  for (const [code, expected] of [
    [
      "const opts = { inputs: [one] }; const { inputs } = opts; inputs.pop(); runApplication(defineApplication(opts));",
      0,
    ],
    ["function start({ inputs }: any) { runApplication(defineApplication({ inputs })); } start({ inputs: [one] });", 1],
    ["const opts = { inputs: [one] }; const { inputs } = opts; runApplication(defineApplication({ inputs }));", 1],
    [
      "const opts = { inputs: [one] }; const { inputs } = opts; const app = defineApplication(opts); inputs.pop(); runApplication(app);",
      1,
    ],
  ] as const) {
    await files(root, { "main.ts": header + code });
    const graph = (await pick(root, "static:app:", "main.ts")).graph;
    assert.equal(graph.inputs?.length, expected, code);
  }
});

test("startup discovery follows finally and skips nullish optional call arguments", async (t) => {
  const root = await workspace(t, "studio-startup-control-");
  const header = 'import { runApplication, defineApplication } from "@openknot-ts/wire";\n';
  await files(root, {
    "main.ts":
      header + "function boot() { try { return; } finally { runApplication(defineApplication({})); } } boot();",
  });
  assert.equal(
    (await staticTargets(root, undefined, null)).filter((item) => item.application.id.startsWith("static:app:")).length,
    1,
  );
  await files(root, {
    "main.ts": header + "const callback = null; callback?.(runApplication(defineApplication({})));",
  });
  assert.equal(
    (await staticTargets(root, undefined, null)).filter((item) => item.application.id.startsWith("static:app:")).length,
    0,
  );
});

test("a switch that may change wrapper options leaves inputs unresolved", async (t) => {
  const root = await workspace(t, "studio-switch-options-");
  await files(root, {
    "main.ts": `import { expose } from "@openknot-ts/flow"; import { runApplication, defineApplication } from "@openknot-ts/wire"; const one = expose({});
function boot(opts: any, kind: number) { switch (kind) { case 1: opts.inputs = []; break; } runApplication(defineApplication(opts)); } boot({ inputs: [one] }, Math.random());`,
  });
  const graph = (await pick(root, "static:app:", "main.ts")).graph;
  assert.equal(graph.inputs?.length, 0);
  assert.ok(graph.problems.some((problem) => problem.includes("opts")));
});

test("uncertain changes through wrappers, callbacks, aliases and destructuring leave inputs unresolved", async (t) => {
  const root = await workspace(t, "studio-uncertain-inputs-");
  const header = `import { expose } from "@openknot-ts/flow"; import * as wire from "@openknot-ts/wire"; const one = expose({});\n`;
  for (const code of [
    `const opts = { inputs: [one] }; function change(value: any) { value.inputs = []; } function boot() { change(opts); wire.runApplication(wire.defineApplication(opts)); } boot();`,
    `const opts = { inputs: [one] }; [1].forEach(() => { opts.inputs = []; }); wire.runApplication(wire.defineApplication(opts));`,
    `const opts = { inputs: [one] }; const alias = opts; const { inputs } = alias; inputs.pop(); const api = wire; api.runApplication(api.defineApplication(opts));`,
  ]) {
    await files(root, { "main.ts": header + code });
    const graph = (await pick(root, "static:app:", "main.ts")).graph;
    assert.equal(graph.inputs?.length, 0, code);
    assert.ok(graph.problems.length > 0, code);
  }
});

test("a command imported through a barrel retains the default unit of work", async (t) => {
  const root = await workspace(t, "studio-default-uow-barrel-");
  await files(root, {
    "barrel.ts": `export { command } from "@openknot-ts/flow";`,
    "main.ts": `import { command } from "./barrel.ts"; export const handler = command()({ run() {} });`,
  });
  const graph = (await pick(root, "static:flow:", "main.ts")).graph;
  const handler = graph.definitions.find((node) => node.kind === "command");
  const uow = graph.definitions.find((node) => node.names.includes("defaultUnitOfWork"));
  assert.ok(uow);
  assert.equal(handler?.dependencies.find((edge) => edge.name === "unitOfWork")?.id, uow.id);
});

test("private exposures are available through a composition but do not create a separate Flow", async (t) => {
  const root = await workspace(t, "studio-private-exposure-");
  await files(root, {
    "main.ts": `import { expose } from "@openknot-ts/flow";
const hidden = expose({}); export const endpoint = expose({}); export const endpoints = expose.compose({ hidden });`,
    "private.ts": `import { expose } from "@openknot-ts/flow"; const hidden = expose({}); export const unrelated = 1;`,
  });
  const listed = await staticTargets(root, undefined, null);
  assert.ok(
    !listed.some(
      (target) => target.application.id.startsWith("static:flow:") && target.application.file === "private.ts",
    ),
  );
  const graph = (await pick(root, "static:flow:", "main.ts")).graph;
  assert.deepEqual(
    graph.definitions
      .filter((node) => node.kind === "expose")
      .flatMap((node) => node.names)
      .sort(),
    ["endpoint", "hidden"],
  );
});

test("unreachable nested returns and short circuit branches do not create startups", async (t) => {
  const root = await workspace(t, "studio-unreachable-startup-");
  await files(root, {
    "main.ts": `import { runApplication, defineApplication } from "@openknot-ts/wire";
const app = defineApplication({}); function start() { { return; } runApplication(app); } start();
false && runApplication(app); true || runApplication(app); true ? 1 : runApplication(app);
runApplication(app);`,
  });
  const projects = (await staticTargets(root, undefined, null)).filter((target) =>
    target.application.id.startsWith("static:app:"),
  );
  assert.equal(projects.length, 1);
});

test("startup discovery follows reachable conditional wrappers", async (t) => {
  const root = await workspace(t, "studio-reachable-branches-");
  await files(root, {
    "main.ts": `import { runApplication, defineApplication } from "@openknot-ts/wire";
const app = defineApplication({});
function no() { if (false) runApplication(app); while (false) runApplication(app); }
function yes() { return true ? Promise.resolve(runApplication(app)) : undefined; }
no();
yes();
Promise.resolve(runApplication(app));
0 && runApplication(app); "ready" ?? runApplication(app); while (false) runApplication(app);`,
  });
  const targets = (await staticTargets(root, undefined, null)).filter((item) =>
    item.application.id.startsWith("static:app:"),
  );
  assert.equal(targets.length, 2);
  assert.deepEqual(targets.map((target) => target.application.line).sort(), [6, 7]);
});

test("namespace aliases and destructuring writes invalidate startup API properties", async (t) => {
  const root = await workspace(t, "studio-namespace-writes-");
  await files(root, {
    "api.ts": `import { runApplication } from "@openknot-ts/wire";
export const first = { start: runApplication }; export const second = { start: runApplication }; export const third = { start: runApplication, other: 1 };`,
    "main.ts": `import * as ns from "./api.ts"; import { defineApplication } from "@openknot-ts/wire";
const app = defineApplication({}); const alias = ns.first; alias.start = () => {}; ns.first.start(app);
({ value: ns.second.start } = { value: () => {} }); ns.second.start(app);
const untouched = ns.third; untouched.other = 2; ns.third.start(app);`,
  });
  const targets = await staticTargets(root, undefined, null);
  assert.equal(targets.filter((item) => item.application.id.startsWith("static:app:")).length, 1);
});

test("destructuring writes through namespace aliases leave inputs unresolved", async (t) => {
  const root = await workspace(t, "studio-namespace-inputs-");
  await files(root, {
    "ports.ts": `import { expose } from "@openknot-ts/flow"; const port = expose({}); export const options = { inputs: [port] };`,
    "main.ts": `import * as ns from "./ports.ts"; import { runApplication, defineApplication } from "@openknot-ts/wire";
const alias = ns.options; ({ value: alias.inputs } = { value: [] }); runApplication(defineApplication(ns.options));`,
    "safe.ts": `import * as ns from "./ports.ts"; import { runApplication, defineApplication } from "@openknot-ts/wire"; runApplication(defineApplication(ns.options));`,
  });
  const graph = (await pick(root, "static:app:", "main.ts")).graph;
  assert.deepEqual(graph.inputs, []);
  assert.ok(graph.problems.some((problem) => problem.includes("ns.options")));
  const safe = (await pick(root, "static:app:", "safe.ts")).graph;
  assert.equal(safe.inputs?.length, 1);
});

test("tsconfig paths take precedence over an installed package in startup discovery", async (t) => {
  const root = await workspace(t, "studio-paths-over-package-");
  await files(root, {
    "node_modules/launch/package.json": `{"name":"launch","types":"index.d.ts"}`,
    "node_modules/launch/index.d.ts": `export declare function start(): void;`,
    "tsconfig.json": JSON.stringify({
      compilerOptions: { module: "esnext", moduleResolution: "bundler", paths: { launch: ["./wrapper.ts"] } },
      include: ["*.ts"],
    }),
    "wrapper.ts": `import { runApplication, defineApplication } from "@openknot-ts/wire"; export function start() { runApplication(defineApplication({})); }`,
    "main.ts": `import { start } from "launch"; start();`,
  });
  const targets = await staticTargets(root, undefined, null);
  assert.ok(
    targets.some((target) => target.application.id.startsWith("static:app:") && target.application.file === "main.ts"),
  );
});

test("inputs returned by a factory through a binding are resolved", async (t) => {
  const root = await workspace(t, "studio-input-bound-factory-");
  await files(root, {
    "main.ts": `import { expose } from "@openknot-ts/flow"; import { runApplication, defineApplication } from "@openknot-ts/wire";
const endpoint = expose({}); const make = () => [endpoint]; const inputs = make(); runApplication(defineApplication({ inputs }));`,
  });
  const graph = (await pick(root, "static:app:", "main.ts")).graph;
  assert.equal(graph.inputs?.length, 1);
});

test("input property aliases and undefined unit of work aliases resolve", async (t) => {
  const root = await workspace(t, "studio-alias-inputs-");
  await files(root, {
    "main.ts": `import { expose, command } from "@openknot-ts/flow";
import { runApplication, defineApplication } from "@openknot-ts/wire";
const noUow = undefined; const handler = command()({ unitOfWork: noUow, run() {} });
const endpoint = expose({ handler }); const options = { ports: [endpoint] }; const ports = options.ports;
runApplication(defineApplication({ inputs: ports }));`,
  });
  const graph = (await pick(root, "static:app:", "main.ts")).graph;
  assert.equal(graph.inputs?.length, 1);
  const handler = graph.definitions.find((node) => node.kind === "command");
  assert.equal(
    handler?.sections?.find((section) => section.name === "unitOfWork")?.entries[0]?.name,
    "defaultUnitOfWork",
  );
});

test("standalone factory instances retain their own requirements", async (t) => {
  const root = await workspace(t, "studio-factory-instances-");
  await files(root, {
    "flow.ts": `import { command } from "@openknot-ts/flow"; import { operation } from "@openknot-ts/behavior";
const first = operation({}); const second = operation({});
const make = (action: unknown) => command()({ requirements: { action }, run() {} });
export const one = make(first); export const two = make(second);`,
  });
  const graph = (await pick(root, "static:flow:", "flow.ts")).graph;
  const handlers = graph.definitions.filter((node) => node.kind === "command");
  assert.equal(handlers.length, 2);
  const dependencies = handlers.map(
    (node) =>
      graph.definitions.find((item) => item.id === node.dependencies.find((edge) => edge.name === "action")?.id)
        ?.names[0],
  );
  assert.deepEqual(new Set(dependencies), new Set(["action"]));
  assert.deepEqual(
    new Set(
      handlers.map(
        (node) =>
          graph.definitions.find((item) => item.id === node.dependencies.find((edge) => edge.name === "action")?.id)
            ?.location?.declaration,
      ),
    ),
    new Set(['["[]","first"]', '["[]","second"]']),
  );
  assert.notEqual(
    handlers[0]!.dependencies.find((edge) => edge.name === "action")?.id,
    handlers[1]!.dependencies.find((edge) => edge.name === "action")?.id,
  );
});

test("factory standalone uses retain separate overrides", async (t) => {
  const root = await workspace(t, "studio-standalone-overrides-");
  await files(root, {
    "main.ts": `import { standalone, operation, reader } from "@openknot-ts/behavior";
import { override } from "@openknot-ts/wire";
const dep = reader(); const op = operation({ requirements: { dep } });
const make = (value: unknown) => standalone(op, [override(dep, value)]);
export const one = make(1); export const two = make(2);`,
  });
  const targets = await staticTargets(root);
  const one = targets.find((item) => item.application.name === "one");
  const two = targets.find((item) => item.application.name === "two");
  assert.ok(one && two);
  assert.notEqual(one.application.id, two.application.id);
  assert.equal(one.graph.definitions.find((node) => node.kind === "reader")?.overrideValue, "1");
  assert.equal(two.graph.definitions.find((node) => node.kind === "reader")?.overrideValue, "2");
});

test("shadowed handlers preserve public roots and overwritten hook phases stay unresolved", async (t) => {
  const root = await workspace(t, "studio-overwritten-relations-");
  await files(root, {
    "main.ts": `import { command, expose, hook, unitOfWork } from "@openknot-ts/flow";
export const job = command()({ run() {} }); const old = { handler: job };
const actual = command()({ run() {} }); export const endpoint = expose({ ...old, handler: actual });
const stale = hook()({ run() {} }); const phases = { beforeCommit: [stale] };
const work = unitOfWork({ hooks: { ...phases, get beforeCommit() { return []; } } });
export const withWork = command()({ unitOfWork: work, run() {} });`,
  });
  const targets = await staticTargets(root);
  assert.ok(targets.some((target) => target.graph.definitions.some((node) => node.names.includes("job"))));
  assert.ok(!targets.flatMap((target) => target.graph.definitions).some((node) => node.names.includes("stale")));
});

test("a public command shadowed by a later handler remains a selectable Flow", async (t) => {
  const root = await workspace(t, "studio-shadowed-public-command-");
  await files(root, {
    "package.json": moduleManifest,
    "commands.ts": 'import { command } from "@openknot-ts/flow"; export const job = command()({ run() {} });',
    "endpoint.ts": `import { command, expose } from "@openknot-ts/flow";
import { job } from "./commands.js";
const old = { handler: job }; const replacement = command()({ run() {} });
export const endpoint = expose({ ...old, handler: replacement });`,
  });
  const target = await pick(root, "static:flow:", "commands.ts");
  assert.ok(target.graph.definitions.some((node) => node.names.includes("job")));
  await writeFile(
    join(root, "endpoint.ts"),
    `import { expose } from "@openknot-ts/flow"; import { job } from "./commands.js"; export const endpoint = expose({ handler: job });`,
  );
  assert.ok(!(await staticTargets(root)).some((item) => item.application.file === "commands.ts"));
  await writeFile(
    join(root, "endpoint.ts"),
    `import { command, expose } from "@openknot-ts/flow"; import { job } from "./commands.js"; const old = { handler: job }; const replacement = command()({ run() {} }); export const endpoint = expose({ ...old, handler: replacement });`,
  );
  const restored = await pick(root, "static:flow:", "commands.ts");
  assert.equal(restored.application.id, target.application.id);
  assert.ok(restored.graph.definitions.some((node) => node.names.includes("job")));
});

test("a model used inside an operation remains a selectable Behavior", async (t) => {
  const root = await workspace(t, "studio-operation-model-root-");
  await files(root, {
    "package.json": moduleManifest,
    "model.ts": 'import { model } from "@openknot-ts/behavior"; export const state = model({});',
    "operation.ts": `import { operation } from "@openknot-ts/behavior";
import { state } from "./model.js";
export const action = operation()({ run() { return state.value; } });`,
  });
  const target = await pick(root, "static:behavior:", "model.ts");
  assert.ok(target.graph.definitions.some((node) => node.names.includes("state")));
});

test("standalone instances retain their declaration when barrel exports change order", async (t) => {
  const root = await workspace(t, "studio-standalone-refresh-");
  await files(root, {
    "package.json": packageManifest({ type: "module", exports: "./index.ts" }),
    "uses.ts": `import { operation, standalone } from "@openknot-ts/behavior";
const op = operation({}); export const one = standalone(op); export const two = standalone(op);`,
    "index.ts": 'export { one, two } from "./uses.js";',
  });
  const beforeTargets = await staticTargets(root);
  const target = beforeTargets.find((item) => item.application.name === "one");
  assert.ok(target);
  const before = target.graph;
  const one = before.definitions.find((node) => node.names.includes("one"));
  assert.ok(one);
  const twoTarget = beforeTargets.find((item) => item.application.name === "two");
  const two = twoTarget?.graph.definitions.find((node) => node.names.includes("two"));
  assert.ok(two);
  assert.notEqual(one.location?.declaration, two.location?.declaration);
  await files(root, { "index.ts": 'export { two, one } from "./uses.js";' });
  const afterTargets = await staticTargets(root, undefined, target.application.id);
  const after = afterTargets.find((item) => item.application.id === target.application.id)?.graph;
  assert.ok(after);
  const refreshed = refreshedDeclaration(one, after, before);
  assert.ok(refreshed);
  assert.ok(refreshed.names.includes("one"));
  assert.equal(refreshed.location?.line, one.location?.line);
});

test("startup IDs follow the anchor and position, not the call content", async (t) => {
  const root = await workspace(t, "studio-startup-format-");
  const header = 'import { runApplication, defineApplication } from "@openknot-ts/wire";\n';
  await files(root, {
    "main.ts": `${header}runApplication(defineApplication({ name: "one" }));\nrunApplication(defineApplication({ name: "two" }));`,
  });
  const targets = async () =>
    (await staticTargets(root, undefined, null)).filter((target) => target.application.id.startsWith("static:app:"));
  const before = await targets();
  await files(root, {
    "main.ts": `${header}runApplication ( /* note */ defineApplication ( { name : "one" } ) );\nrunApplication(defineApplication({name:"two"}));`,
  });
  const after = await targets();
  assert.deepEqual(
    before.map((target) => target.application.id).sort(),
    after.map((target) => target.application.id).sort(),
  );
  assert.equal(new Set(after.map((target) => target.application.id)).size, 2);
  await files(root, { "main.ts": `${header}runApplication(defineApplication({ name: "changed" }));` });
  const changed = await targets();
  assert.equal(changed[0]?.application.id, before[0]?.application.id);
  await files(root, { "main.ts": `${header}runApplication(defineApplication({}));` });
  const empty = await targets();
  assert.equal(empty[0]?.application.id, before[0]?.application.id);
  await files(root, { "main.ts": `${header}export const app = runApplication(defineApplication({}));` });
  const named = await targets();
  assert.match(named[0]!.application.id, /^static:app:main\.ts:app:1$/);
  await files(root, { "main.ts": `${header}export const app = runApplication(defineApplication({ name: "other" }));` });
  assert.equal((await targets())[0]?.application.id, named[0]?.application.id);
  for (const [first, second] of [
    ["`one`", "`two`"],
    ["/one/g", "/two/g"],
    ['"one"', '"two"'],
  ]) {
    await files(root, { "main.ts": `${header}runApplication(defineApplication({ value: ${first} }));` });
    const a = await targets();
    await files(root, { "main.ts": `${header}runApplication(defineApplication({ value: ${second} }));` });
    assert.equal((await targets())[0]?.application.id, a[0]?.application.id);
  }
});

test("private flow declarations do not become public targets", async (t) => {
  const root = await workspace(t, "studio-private-flow-");
  await files(root, {
    "private.ts":
      'import { command } from "@openknot-ts/flow"; const internal = command()({}); export const VERSION = 1;',
    "public.ts":
      'import { command, expose } from "@openknot-ts/flow"; const internal = command()({}); export const endpoint = expose({ handler: internal });',
    "app.ts":
      'import { runApplication, defineApplication } from "@openknot-ts/wire"; import { expose } from "@openknot-ts/flow"; export {}; const privateEndpoint = expose({}); runApplication(defineApplication({ inputs: [privateEndpoint] }));',
  });
  const targets = await staticTargets(root);
  assert.ok(!targets.some((target) => target.application.file === "private.ts"));
  const endpoint = targets.find((target) => target.application.file === "public.ts");
  assert.ok(endpoint?.graph.definitions.some((node) => node.kind === "command"));
  assert.ok(
    !targets.some((target) => target.application.file === "app.ts" && target.application.id.startsWith("static:flow:")),
  );
  assert.ok(
    targets
      .find((target) => target.application.id.startsWith("static:app:") && target.application.file === "app.ts")
      ?.graph.definitions.some((node) => node.kind === "expose"),
  );
});

test("literal declarations cannot make a catch reachable", async (t) => {
  const root = await workspace(t, "studio-literal-try-");
  await files(root, {
    "main.ts": `import { runApplication, defineApplication } from "@openknot-ts/wire";
try { const value = 1; } catch { runApplication(defineApplication({})); }
try { const value = mayThrow(); } catch { runApplication(defineApplication({})); }`,
  });
  const targets = await staticTargets(root);
  assert.equal(targets.filter((target) => target.application.id.startsWith("static:app:")).length, 1);
});

test("mutable exports do not confirm their original Flow definition", async (t) => {
  const root = await workspace(t, "studio-mutable-export-");
  await files(root, {
    "ports.ts": `import { command } from "@openknot-ts/flow"; export let handler = command()({}); handler = unknown;`,
    "endpoint.ts": `import { expose } from "@openknot-ts/flow"; import * as ports from "./ports.js"; export const endpoint = expose({ handler: ports.handler });`,
  });
  const target = (await staticTargets(root)).find((item) => item.application.name === "endpoint");
  assert.ok(target);
  assert.ok(!target.graph.definitions.some((node) => node.kind === "command"));
  assert.ok(target.graph.problems.some((problem) => problem.includes("cannot be resolved")));
});

test("CommonJS final exports are discovered", async (t) => {
  const root = await workspace(t, "studio-commonjs-final-");
  for (const [source, expected] of [
    [`exports['endpoint'] = expose({ run() {} });`, ["endpoint"]],
    [`module.exports = { endpoint: expose({ run() {} }) };`, ["endpoint"]],
    [`exports.endpoint = expose({ run() {} }); module.exports = { other: expose({ run() {} }) };`, ["other"]],
    [`exports.endpoint = expose({ run() {} }); exports.endpoint = 42;`, []],
  ] as const) {
    await files(root, { "main.cts": `const { expose } = ${commonJsApi("flow")}; ${source}` });
    const exported = commonJsExportTypes(join(root, "main.cts"));
    assert.deepEqual(
      Object.keys(exported).filter((key) => exported[key] === "object"),
      expected,
    );
    const names = (await staticTargets(root))
      .filter((target) => target.application.id.startsWith("static:flow:"))
      .map((target) => target.application.name);
    assert.deepEqual(names, expected);
  }
});

test("Flow namespace composition exposes its input members", async (t) => {
  const root = await workspace(t, "studio-flow-namespace-composition-");
  await files(root, {
    "ports.ts": `import { expose } from "@openknot-ts/flow"; const endpoint = expose({}); export const ports = expose.compose({ endpoint });`,
    "main.ts": `import { runApplication, defineApplication } from "@openknot-ts/wire"; import { provideFlow } from "@openknot-ts/flow/wire"; import * as ports from "./ports.js"; runApplication(defineApplication({ modules: [provideFlow([ports])] }));`,
  });
  const target = (await staticTargets(root)).find((item) => item.application.id.startsWith("static:app:"));
  assert.ok(target);
  assert.ok(
    target.graph.inputs?.some((id) =>
      target.graph.definitions.find((node) => node.id === id)?.names.includes("endpoint"),
    ),
  );
});

test("includeOnly on a module reference selects active inputs", async (t) => {
  const root = await workspace(t, "studio-include-reference-");
  await files(root, {
    "main.ts": `import { runApplication, defineApplication, composeModule } from "@openknot-ts/wire"; import { provideFlow } from "@openknot-ts/flow/wire"; import { expose } from "@openknot-ts/flow";
const one = expose({}); const two = expose({}); const module = composeModule({ modules: [provideFlow([one, two])] }); runApplication(defineApplication({ modules: [module.includeOnly([one])] }));`,
  });
  const target = (await staticTargets(root)).find((item) => item.application.id.startsWith("static:app:"));
  assert.ok(target);
  assert.deepEqual(
    target.graph.inputs?.map((id) => target.graph.definitions.find((node) => node.id === id)?.names[0]),
    ["one"],
  );
});

for (const [selector, expectedInputs] of [
  ["exclude([first])", ["second"]],
  ["when(true)", ["first", "second"]],
  ["when(false)", []],
] as const) {
  test(`Flow module selectors determine active App inputs: ${selector}`, async (t) => {
    const root = await workspace(t, "studio-flow-module-selectors-");
    await files(root, {
      "main.ts": `import { runApplication, defineApplication } from "@openknot-ts/wire";
import { provideFlow } from "@openknot-ts/flow/wire";
import { expose } from "@openknot-ts/flow";
const first = expose({});
const second = expose({});
runApplication(defineApplication({ modules: [provideFlow([first, second]).${selector}] }));`,
    });
    const { graph } = await pick(root, "static:app:", "main.ts");
    assert.deepEqual(
      {
        inputs: graph.inputs?.map((id) => graph.definitions.find((node) => node.id === id)?.names[0]).sort(),
        unresolved: graph.problems.filter((problem) => /unresolved|cannot be resolved/i.test(problem)),
      },
      { inputs: expectedInputs, unresolved: [] },
    );
  });
}

test("explicit Flow composition hides its members but keeps independent roots", async (t) => {
  const root = await workspace(t, "studio-explicit-members-");
  await files(root, {
    "ports.ts": `import { expose } from "@openknot-ts/flow"; export const endpoint = expose({}); export const alone = expose({});`,
    "flow.ts": `import { provideFlow } from "@openknot-ts/flow/wire"; import { endpoint } from "./ports.js"; export const flow = provideFlow([endpoint]);`,
  });
  const targets = await staticTargets(root);
  assert.deepEqual(
    targets
      .filter((item) => item.application.id.startsWith("static:flow:"))
      .map((item) => item.application.name)
      .sort(),
    ["alone", "flow"],
  );
});

test("Flow object sources contribute inputs", async (t) => {
  const root = await workspace(t, "studio-object-input-");
  await files(root, {
    "main.ts": `import { runApplication, defineApplication } from "@openknot-ts/wire"; import { provideFlow } from "@openknot-ts/flow/wire"; import { expose } from "@openknot-ts/flow"; const endpoint = expose({}); runApplication(defineApplication({ modules: [provideFlow([{ endpoint }])] }));`,
  });
  const target = (await staticTargets(root)).find((item) => item.application.id.startsWith("static:app:"));
  assert.ok(
    target?.graph.inputs?.some((id) => target.graph.definitions.find((node) => node.id === id)?.kind === "expose"),
  );
});

test("Behavior composition keeps independent operations", async (t) => {
  const root = await workspace(t, "studio-behavior-members-");
  await files(root, {
    "actions.ts": `import { operation } from "@openknot-ts/behavior"; export const chosen = operation({}); export const alone = operation({});`,
    "behavior.ts": `import { provideBehavior } from "@openknot-ts/behavior/wire"; import { chosen } from "./actions.js"; export const behavior = provideBehavior([chosen]);`,
  });
  const targets = await staticTargets(root);
  assert.deepEqual(
    targets
      .filter((item) => item.application.id.startsWith("static:behavior:"))
      .map((item) => item.application.name)
      .sort(),
    ["alone", "behavior"],
  );
});

test("CommonJS source exports feed Flow composition", async (t) => {
  const root = await workspace(t, "studio-commonjs-source-");
  await files(root, {
    "ports.cts": `const { expose } = ${commonJsApi("flow")}; module.exports = { endpoint: expose({ run() {} }) };`,
    "main.ts": `import { runApplication, defineApplication } from "@openknot-ts/wire"; import { provideFlow } from "@openknot-ts/flow/wire"; import ports from "./ports.cts"; runApplication(defineApplication({ modules: [provideFlow([ports])] }));`,
  });
  assert.equal(commonJsExportTypes(join(root, "ports.cts")).endpoint, "object");
  const target = (await staticTargets(root)).find((item) => item.application.id.startsWith("static:app:"));
  assert.ok(target?.graph.definitions.some((node) => node.kind === "expose"));
});

test("uncertain CommonJS exports remain unresolved in the graph", async (t) => {
  const root = await workspace(t, "studio-uncertain-commonjs-");
  await files(root, {
    "ports.cts": `import { expose } from "@openknot-ts/flow"; module.exports = { endpoint: expose({}), ...unknown };`,
    "main.ts": `import { runApplication, defineApplication } from "@openknot-ts/wire"; import { provideFlow } from "@openknot-ts/flow/wire"; import * as ports from "./ports.cjs"; runApplication(defineApplication({ modules: [provideFlow([ports])] }));`,
  });
  const target = (await staticTargets(root)).find((item) => item.application.id.startsWith("static:app:"));
  assert.ok(target);
  assert.ok(!target.graph.definitions.some((node) => node.kind === "expose"));
  assert.ok(target.graph.problems.some((problem) => problem.includes("cannot be resolved")));
});

test("conditional CommonJS export writes are not treated as certain", async (t) => {
  const root = await workspace(t, "studio-conditional-commonjs-");
  await files(root, {
    "ports.cts": `import { expose } from "@openknot-ts/flow"; exports.endpoint = expose({}); if (unknown) exports.endpoint = 42;`,
    "main.ts": `import { runApplication, defineApplication } from "@openknot-ts/wire"; import { provideFlow } from "@openknot-ts/flow/wire"; import * as ports from "./ports.cjs"; runApplication(defineApplication({ modules: [provideFlow([ports])] }));`,
  });
  const targets = await staticTargets(root);
  assert.ok(!targets.some((target) => target.application.name === "endpoint"));
  const app = targets.find((target) => target.application.id.startsWith("static:app:"));
  assert.ok(app?.graph.problems.some((problem) => problem.includes("cannot be resolved")));
});

test("includeOnly selects inputs from module providers", async (t) => {
  const root = await workspace(t, "studio-providers-selection-");
  await files(root, {
    "main.ts": `import { runApplication, defineApplication, composeModule } from "@openknot-ts/wire"; import { expose } from "@openknot-ts/flow"; const one = expose({}); const two = expose({}); runApplication(defineApplication({ modules: [composeModule({ providers: { one, two } }).includeOnly([one])] }));`,
  });
  const target = (await staticTargets(root)).find((item) => item.application.id.startsWith("static:app:"));
  assert.ok(target);
  assert.deepEqual(
    target.graph.inputs?.map((id) => target.graph.definitions.find((node) => node.id === id)?.names[0]),
    ["one"],
  );
});

test("chained includeOnly uses the last selection", async (t) => {
  const root = await workspace(t, "studio-chain-selection-");
  await files(root, {
    "main.ts": `import { runApplication, defineApplication, composeModule } from "@openknot-ts/wire"; import { expose } from "@openknot-ts/flow"; const one = expose({}); const two = expose({}); const source = composeModule({ providers: { one, two } }); runApplication(defineApplication({ modules: [source.includeOnly([one]).includeOnly([two])] }));`,
  });
  const target = (await staticTargets(root)).find((item) => item.application.id.startsWith("static:app:"));
  assert.ok(target);
  assert.deepEqual(
    target.graph.inputs?.map((id) => target.graph.definitions.find((node) => node.id === id)?.names[0]),
    ["two"],
  );
});

test("includeOnly checks non-input provider identity against module definitions", async (t) => {
  const root = await workspace(t, "studio-unit-selection-");
  await files(root, {
    "main.ts": `import { runApplication, defineApplication, composeModule, unit } from "@openknot-ts/wire"; const one = unit({ factory: () => 1 }); const other = unit({ factory: () => 2 }); const source = composeModule({ providers: { one } }); runApplication(defineApplication({ modules: [source.includeOnly([other])] }));`,
  });
  const target = (await staticTargets(root)).find((item) => item.application.id.startsWith("static:app:"));
  assert.ok(target?.graph.problems.some((problem) => problem.includes("cannot be resolved")));
  await files(root, {
    "main.ts": `import { runApplication, defineApplication, composeModule, unit } from "@openknot-ts/wire"; import { expose } from "@openknot-ts/flow"; const one = unit({ factory: () => 1 }); const endpoint = expose({}); const source = composeModule({ providers: { one, endpoint } }); runApplication(defineApplication({ modules: [source.includeOnly([endpoint]).includeOnly([one])] }));`,
  });
  const valid = (await staticTargets(root)).find((item) => item.application.id.startsWith("static:app:"));
  assert.ok(valid);
  assert.deepEqual(valid.graph.inputs, []);
  assert.ok(!valid.graph.problems.some((problem) => problem.includes("cannot be resolved")));
});

test("outer module can select a provider retained by an inner selection", async (t) => {
  const root = await workspace(t, "studio-nested-selection-");
  await files(root, {
    "main.ts": `import { runApplication, defineApplication, composeModule } from "@openknot-ts/wire"; import { expose } from "@openknot-ts/flow"; const one = expose({}); const two = expose({}); const inner = composeModule({ providers: { one, two } }).includeOnly([one]); const outer = composeModule({ modules: [inner] }).includeOnly([two]); runApplication(defineApplication({ modules: [outer] }));`,
  });
  const target = (await staticTargets(root)).find((item) => item.application.id.startsWith("static:app:"));
  assert.ok(target);
  assert.deepEqual(
    target.graph.inputs?.map((id) => target.graph.definitions.find((node) => node.id === id)?.names[0]),
    ["two"],
  );
});

test("an immediately invoked arrow can start an application", async (t) => {
  const root = await workspace(t, "studio-arrow-start-");
  await files(root, {
    "main.ts":
      'import { runApplication, defineApplication } from "@openknot-ts/wire"; (() => runApplication(defineApplication({})))();',
  });
  assert.equal(
    (await staticTargets(root, undefined, null)).filter((target) => target.application.id.startsWith("static:app:"))
      .length,
    1,
  );
});

test("wrapper iterable arguments respect empty and mutated arrays", async (t) => {
  const root = await workspace(t, "studio-iterable-bindings-");
  const prefix = `import { runApplication, defineApplication } from "@openknot-ts/wire";
function start(values: any[]) { for (const item of values) runApplication(defineApplication({})); }
`;
  await files(root, { "main.ts": `${prefix}const values = []; start(values);` });
  assert.equal(
    (await staticTargets(root)).filter((target) => target.application.id.startsWith("static:app:")).length,
    0,
  );
  await files(root, { "main.ts": `${prefix}const values = []; values.push(1); start(values);` });
  const targets = (await staticTargets(root)).filter((target) => target.application.id.startsWith("static:app:"));
  assert.equal(targets.length, 1);
  assert.ok(targets[0]!.graph.problems.some((problem) => problem.includes("control flow")));
});

test("for initializer, continue and finally obey reachable startup order", async (t) => {
  const root = await workspace(t, "studio-loop-paths-");
  const imports = 'import { runApplication, defineApplication } from "@openknot-ts/wire";\n';
  for (const [code, count] of [
    ["for (const x = runApplication(defineApplication({})); false;) {}", 1],
    ["function f() { for (;;) { continue; runApplication(defineApplication({})); } } f();", 0],
    ["function f() { for (; true; runApplication(defineApplication({}))) { try {} finally { break; } } } f();", 0],
    ["function f() { for (; true; runApplication(defineApplication({}))) { continue; } } f();", 1],
  ] as const) {
    await files(root, { "main.ts": imports + code });
    assert.equal(
      (await staticTargets(root)).filter((target) => target.application.id.startsWith("static:app:")).length,
      count,
      code,
    );
  }
});

test("empty for-of and break before increment do not start an app", async (t) => {
  const root = await workspace(t, "studio-unreachable-loops-");
  await files(root, {
    "main.ts": `import { runApplication, defineApplication } from "@openknot-ts/wire";
for (; true; runApplication(defineApplication({}))) { break; }
const empty = [] as const;
for (const item of empty) { runApplication(defineApplication({})); }
function wrapper() { for (const item of empty) { runApplication(defineApplication({})); } } wrapper();`,
  });
  assert.equal((await staticTargets(root)).filter((item) => item.application.id.startsWith("static:app:")).length, 0);
});

test("break inside a wrapper prevents a later startup", async (t) => {
  const root = await workspace(t, "studio-wrapper-break-");
  await files(root, {
    "main.ts": `import { runApplication, defineApplication } from "@openknot-ts/wire";
function start() { for (;;) { break; runApplication(defineApplication({})); } } start();`,
  });
  assert.equal((await staticTargets(root)).filter((item) => item.application.id.startsWith("static:app:")).length, 0);
});

test("startup override getter and computed method shadow earlier overrides", async (t) => {
  const root = await workspace(t, "studio-startup-override-shadow-");
  for (const shadow of ["get overrides() { return unknown; }", "[key]() {}"]) {
    await files(root, {
      "main.ts": `import { runApplication, defineApplication, unit, composeModule, override } from "@openknot-ts/wire";
declare const key: string; declare const unknown: any; const dep = unit({ factory: () => 1 });
runApplication(defineApplication({ modules: [composeModule({ providers: { dep } })] }), { overrides: [override(dep, 2)], ${shadow} });`,
    });
    const graph = (await pick(root, "static:app:", "main.ts")).graph;
    assert.notEqual(graph.definitions.find((node) => node.names.includes("dep"))?.binding, "override", shadow);
    assert.ok(
      graph.problems.some((problem) => problem.includes("cannot be resolved")),
      shadow,
    );
  }
});

test("destructured wrapper parameters respect final fields and spreads", async (t) => {
  const root = await workspace(t, "studio-parameter-properties-");
  for (const shadow of ["get inputs() { return unknown; }", "inputs() {}", "[key]() {}", "...unknown"]) {
    const source = `import { runApplication, defineApplication } from "@openknot-ts/wire"; import { expose } from "@openknot-ts/flow";
declare const key: string; declare const unknown: any; const endpoint = expose({}); const base = { inputs: [endpoint] };
function start({ inputs }: any) { runApplication(defineApplication({ inputs })); }
start({ ...base, ${shadow} });`;
    await files(root, { "main.ts": source });
    const graph = (await pick(root, "static:app:", "main.ts")).graph;
    assert.deepEqual(graph.inputs, [], shadow);
    assert.ok(
      graph.problems.some((problem) => problem.includes("cannot be resolved")),
      shadow,
    );
    await files(root, { "main.ts": source.replace(`${shadow} });`, `${shadow}, inputs: [endpoint] });`) });
    const restored = (await pick(root, "static:app:", "main.ts")).graph;
    assert.equal(restored.inputs?.length, 1, shadow);
  }
});

test("destructuring observes earlier mutations but ignores later mutations", async (t) => {
  const root = await workspace(t, "studio-destructure-writes-");
  const source = `import { expose } from "@openknot-ts/flow"; import { runApplication, defineApplication } from "@openknot-ts/wire";
const endpoint = expose({}); const options = { inputs: [endpoint] }; const alias = options;
function start({ inputs }: any) { runApplication(defineApplication({ inputs })); }
`;
  await files(root, { "main.ts": `${source}alias.inputs = unknown; start(options);` });
  const uncertain = (await pick(root, "static:app:", "main.ts")).graph;
  assert.deepEqual(uncertain.inputs, []);
  assert.ok(uncertain.problems.some((problem) => problem.includes("cannot be resolved")));
  await files(root, { "main.ts": `${source}start(options); alias.inputs = unknown;` });
  const beforeWrite = (await pick(root, "static:app:", "main.ts")).graph;
  assert.equal(beforeWrite.inputs?.length, 1);
});

test("known computed keys and destructured aliases preserve one port through refresh", async (t) => {
  const root = await workspace(t, "studio-destructure-aliases-");
  const source = `import { expose } from "@openknot-ts/flow"; import { runApplication, defineApplication } from "@openknot-ts/wire";
const key = "one" as const; const ports = { [key]: expose({}) };
export const { one: first } = ports; export const { one: second } = ports;
runApplication(defineApplication({ inputs: [first, second] }));`;
  await files(root, { "main.ts": source });
  const first = (await pick(root, "static:app:", "main.ts")).graph;
  assert.equal(first.inputs?.length, 1);
  const port = first.definitions.find((node) => node.id === first.inputs![0])!;
  assert.ok(port.names.includes("first") && port.names.includes("second"));
  assert.ok(port.location?.declaration);
  await files(root, { "main.ts": `\n\n${source}` });
  const moved = (await pick(root, "static:app:", "main.ts")).graph;
  assert.equal(refreshedDeclaration(port, moved, first)?.location?.line, port.location!.line + 2);
});

test("a reachable wrapper loop increment can start an app", async (t) => {
  const root = await workspace(t, "studio-loop-increment-");
  await files(root, {
    "main.ts": `import { runApplication, defineApplication } from "@openknot-ts/wire";
function start() { for (; true; runApplication(defineApplication({}))) { void 0; } } start();`,
  });
  assert.equal((await staticTargets(root)).filter((item) => item.application.id.startsWith("static:app:")).length, 1);
});

test("later unknown properties shadow guards, inputs, overrides and model runs", async (t) => {
  const root = await workspace(t, "studio-shadowed-fields-");
  await files(root, {
    "main.ts": `import { runApplication, defineApplication, override } from "@openknot-ts/wire";
import { expose, guard, command } from "@openknot-ts/flow";
import { operation, model } from "@openknot-ts/behavior";
const access = guard()({ run() {} }); const state = model({});
const action = operation({ run() { return state.value; }, get run() { return unknownRun; } });
const handler = command()({ requirements: { action }, unitOfWork: undefined, run() {} });
const endpoint = expose({ handler, guards: { one: access, get one() { return unknownGuard; } } });
const sources = { endpoint, get endpoint() { return unknownEndpoint; } };
runApplication(defineApplication({ inputs: [expose.compose(sources), endpoint] }), { overrides: [{ target: handler, get target() { return unknownTarget; }, value: 1 }] });`,
  });
  const graph = (await pick(root, "static:app:", "main.ts")).graph;
  const endpoint = graph.definitions.find((node) => node.kind === "expose")!;
  assert.equal(
    endpoint.sections?.find((section) => section.name === "guards")?.entries.some((entry) => entry.id !== undefined),
    false,
  );
  const action = graph.definitions.find((node) => node.kind === "operation")!;
  assert.equal(
    action.sections?.some((section) => section.name === "models"),
    false,
  );
  assert.ok(!graph.definitions.some((node) => node.binding === "override"));
  const handler = graph.definitions.find((node) => node.kind === "command")!;
  assert.equal(
    handler.sections?.find((section) => section.name === "unitOfWork")?.entries[0]?.name,
    "defaultUnitOfWork",
  );
  assert.ok(graph.problems.some((problem) => problem.includes("cannot be resolved")));
});

test("composition diagnostics distinguish Flow and Behavior source contracts", async (t) => {
  const root = await workspace(t, "studio-source-contracts-");
  await files(root, {
    "flow.ts": `import { provideFlow } from "@openknot-ts/flow/wire"; import { guard } from "@openknot-ts/flow"; const policy = guard()({ run() {} }); export const flow = provideFlow([policy]);`,
    "behavior.ts": `import { provideBehavior } from "@openknot-ts/behavior/wire"; import { model } from "@openknot-ts/behavior"; const state = model({}); export const behavior = provideBehavior([state]);`,
  });
  assert.ok(
    (await pick(root, "static:flow:", "flow.ts")).graph.problems.some((item) =>
      item.includes("provideFlow does not accept guard"),
    ),
  );
  assert.ok(
    (await pick(root, "static:behavior:", "behavior.ts")).graph.problems.some((item) =>
      item.includes("provideBehavior does not accept model"),
    ),
  );
});

test("expanded spread fields and shared guard members retain declared order and names", async (t) => {
  const root = await workspace(t, "studio-guard-spread-");
  await files(root, {
    "guards.ts": `import { guard } from "@openknot-ts/flow"; export const rule = guard()({ run() {} }); export const more = { one: rule, two: rule };`,
    "flow.ts": `import { expose, command } from "@openknot-ts/flow"; import { more } from "./guards.ts";
const handler = command()({ run() {} }); const renamed = handler; export const endpoint = expose({ guards: { ...more }, handler: renamed });`,
  });
  const graph = (await pick(root, "static:flow:", "flow.ts")).graph;
  const exposure = graph.definitions.find((node) => node.kind === "expose")!;
  assert.deepEqual(
    exposure.sections?.map((section) => section.name),
    ["guards", "handler"],
  );
  const guards = exposure.sections![0]!.entries;
  assert.deepEqual(
    guards.map((guard) => guard.name),
    ["one", "two"],
  );
  assert.equal(guards[0]!.id, guards[1]!.id);
  assert.equal(exposure.sections![1]!.entries[0]!.name, "handler");
});

test("review: aliased composition and CommonJS module exports retain public roots", async (t) => {
  const root = await workspace(t, "studio-review-exports-");
  await files(root, {
    "ports.cts": `import { expose } from "@openknot-ts/flow"; export const endpoint = expose({}); const privatePort = expose({}); exports.version = 1;`,
    "main.ts": `import { provideFlow } from "@openknot-ts/flow/wire"; import { expose } from "@openknot-ts/flow"; import * as ports from "./ports.cjs"; const a = expose({}); const b = expose({}); const composition = provideFlow([a]); export const publicFlow = composition; export const other = provideFlow([b]); export const common = provideFlow([ports]);`,
  });
  const targets = await staticTargets(root);
  const flow = targets.find((target) => target.application.name === "publicFlow");
  const other = targets.find((target) => target.application.name === "other");
  const common = targets.find((target) => target.application.name === "common");
  assert.ok(flow && other && common, JSON.stringify(targets.map((target) => target.application)));
  assert.ok(flow.graph.definitions.some((node) => node.names.includes("a")));
  assert.ok(!other.graph.definitions.some((node) => node.names.includes("a")));
  assert.ok(!common.graph.definitions.some((node) => node.names.includes("endpoint")));
  assert.ok(common.graph.problems.some((problem) => problem.includes("invalid export 'version'")));
  assert.ok(!targets.some((target) => target.application.name === "privatePort"));
});

test("review: includeOnly resolves a property and snapshots its list", async (t) => {
  const root = await workspace(t, "studio-review-selection-");
  await files(root, {
    "main.ts": `import { runApplication, defineApplication, composeModule } from "@openknot-ts/wire";
import { expose } from "@openknot-ts/flow";
const a = expose({}); const b = expose({}); const selected = [a];
const modules = { ports: composeModule({ providers: { a, b } }) };
const key = "includeOnly"; const choose = (item) => item[key](selected); const chosen = choose(modules.ports); selected.push(b);
runApplication(defineApplication({ modules: [chosen] }));`,
  });
  const target = (await staticTargets(root)).find((item) => item.application.id.startsWith("static:app:"));
  assert.ok(target);
  const inputs = (target.graph.inputs ?? [])
    .map((id) => target.graph.definitions.find((node) => node.id === id)?.names)
    .flat();
  assert.ok(inputs.includes("a"), JSON.stringify(target.graph));
  assert.ok(!inputs.includes("b"), JSON.stringify(inputs));
});

test("review: side-effect CommonJS require invalidates imported input", async (t) => {
  const root = await workspace(t, "studio-review-require-");
  await files(root, {
    "ports.cts": `const { expose } = ${commonJsApi("flow")}; export const ports = { endpoint: expose({ run() {} }) };`,
    "mutate.cts": `export {};`,
    "main.cts": `const { runApplication, defineApplication } = ${commonJsApi("wire")}; import { ports } from "./ports.cjs"; require("./mutate.cjs"); runApplication(defineApplication({ inputs: [ports.endpoint] }));`,
  });
  const emit = () =>
    run(
      process.execPath,
      [
        tsc,
        "--ignoreConfig",
        "--module",
        "NodeNext",
        "--declaration",
        "--sourceMap",
        "--noCheck",
        "--outDir",
        "build",
        "ports.cts",
        "mutate.cts",
        "main.cts",
      ],
      { cwd: root },
    );
  const runtime = async () =>
    (
      await run(
        process.execPath,
        [
          "-e",
          'const { ports } = require("./build/ports.cjs"); require("./build/mutate.cjs"); console.log(ports.endpoint?.kind ?? "missing");',
        ],
        { cwd: root },
      )
    ).stdout.trim();
  await emit();
  assert.equal(await runtime(), "expose");
  const before = (await staticTargets(root)).find((item) => item.application.id.startsWith("static:app:"));
  assert.equal(before?.graph.inputs?.length, 1, JSON.stringify(before?.graph));
  await writeFile(join(root, "mutate.cts"), 'import { ports } from "./ports.cjs"; ports.endpoint = null;');
  await emit();
  assert.equal(await runtime(), "missing");
  const target = (await staticTargets(root)).find((item) => item.application.id.startsWith("static:app:"));
  assert.ok(target);
  assert.equal(target.graph.inputs?.length, 0, JSON.stringify(target.graph));
});

test("review: includeOnly on a module passed as a parameter", async (t) => {
  const root = await workspace(t, "studio-review-parameter-");
  await files(root, {
    "main.ts": `import { runApplication, defineApplication, composeModule } from "@openknot-ts/wire";
import { expose } from "@openknot-ts/flow";
const a = expose({}); const b = expose({}); const module = composeModule({ providers: { a, b } });
const choose = (item) => item.includeOnly([a]);
runApplication(defineApplication({ modules: [choose(module)] }));`,
  });
  const target = (await staticTargets(root)).find((item) => item.application.id.startsWith("static:app:"));
  assert.ok(target);
  const inputs = (target.graph.inputs ?? [])
    .map((id) => target.graph.definitions.find((node) => node.id === id)?.names)
    .flat();
  assert.ok(inputs.includes("a"), JSON.stringify(target.graph));
  assert.ok(!inputs.includes("b"), JSON.stringify(inputs));
});

test("review: OpenKnot paths aliases can expose composition roots", async (t) => {
  const root = await workspace(t, "studio-review-paths-");
  await files(root, {
    "tsconfig.json": JSON.stringify({
      compilerOptions: {
        baseUrl: ".",
        paths: { "@openknot-ts/flow": ["./wrapper.ts"] },
        module: "NodeNext",
        moduleResolution: "NodeNext",
      },
    }),
    "wrapper.ts": `export { provideFlow as custom } from "@openknot-ts/flow/wire";`,
    "main.ts": `import { custom } from "@openknot-ts/flow"; export const entry = custom([]);`,
  });
  const targets = await staticTargets(root);
  assert.ok(
    targets.some((target) => target.application.name === "entry"),
    JSON.stringify(targets.map((target) => target.application)),
  );
  await writeFile(join(root, "wrapper.ts"), "export function custom(_entries: unknown[]) { return []; }");
  assert.deepEqual(await staticTargets(root), []);
});

test("review: selection mutations before includeOnly remain unresolved", async (t) => {
  const root = await workspace(t, "studio-review-before-selection-");
  await files(root, {
    "main.ts": `import { runApplication, defineApplication, composeModule } from "@openknot-ts/wire";
import { expose } from "@openknot-ts/flow";
const a = expose({}); const b = expose({}); const selected = [a]; selected.push(b);
const module = composeModule({ providers: { a, b } }).includeOnly(selected);
runApplication(defineApplication({ modules: [module] }));`,
  });
  const target = (await staticTargets(root)).find((item) => item.application.id.startsWith("static:app:"));
  assert.ok(target);
  assert.equal(target.graph.inputs?.length, 0);
  assert.ok(target.graph.problems.some((problem) => problem.includes("selected")));
});

test("review2: includeOnly resolves a module returned by a factory", async (t) => {
  const root = await workspace(t, "studio-review-factory-");
  await files(root, {
    "main.ts": `import { runApplication, defineApplication, composeModule } from "@openknot-ts/wire"; import { expose } from "@openknot-ts/flow"; const a = expose({}); const b = expose({}); const make = () => composeModule({ providers: { a, b } }); const chosen = make().includeOnly([a]); runApplication(defineApplication({ modules: [chosen] }));`,
  });
  const graph = (await pick(root, "static:app:", "main.ts")).graph;
  assert.deepEqual(
    graph.inputs?.map((id) => graph.definitions.find((n) => n.id === id)?.names[0]),
    ["a"],
  );
});

test("review2: nested wrappers snapshot the selection at their outer invocation", async (t) => {
  const root = await workspace(t, "studio-review-wrapper-time-");
  await files(root, {
    "main.ts": `import { runApplication, defineApplication, composeModule } from "@openknot-ts/wire"; import { expose } from "@openknot-ts/flow"; const a = expose({}); const b = expose({}); const source = composeModule({ providers: { a, b } }); const selected = [a]; const inner = (m) => m.includeOnly(selected); const outer = (m) => inner(m); const chosen = outer(source); selected.push(b); runApplication(defineApplication({ modules: [chosen] }));`,
  });
  const graph = (await pick(root, "static:app:", "main.ts")).graph;
  assert.deepEqual(
    graph.inputs?.map((id) => graph.definitions.find((n) => n.id === id)?.names[0]),
    ["a"],
  );
});

test("review2: type-only star exports do not start apps after refresh", async (t) => {
  const root = await workspace(t, "studio-review-star-");
  await files(root, {
    "barrel.ts": `export * from "@openknot-ts/wire";`,
    "main.ts": `import { runApplication, defineApplication } from "./barrel.js"; runApplication(defineApplication({}));`,
  });
  const before = await staticTargets(root, undefined, null);
  assert.ok(before.some((t) => t.application.id.startsWith("static:app:")));
  await writeFile(join(root, "barrel.ts"), `export type * from "@openknot-ts/wire";`);
  const after = await staticTargets(root, undefined, null);
  assert.ok(!after.some((t) => t.application.id.startsWith("static:app:")));
});

test("review2: type-only imports do not execute mutation modules", async (t) => {
  const root = await workspace(t, "studio-review-type-import-");
  await files(root, {
    "ports.ts": `import { expose } from "@openknot-ts/flow"; export const ports = { endpoint: expose({}) };`,
    "mutate.ts": `import { ports } from "./ports.js"; ports.endpoint = null as never; export type T = string;`,
    "main.ts": `import type { T } from "./mutate.js"; import { ports } from "./ports.js"; import { runApplication, defineApplication } from "@openknot-ts/wire"; runApplication(defineApplication({ inputs: [ports.endpoint] }));`,
  });
  const graph = (await pick(root, "static:app:", "main.ts")).graph;
  assert.equal(graph.inputs?.length, 1, JSON.stringify(graph));
});

test("review2: namespace composition omits type-only exports", async (t) => {
  const root = await workspace(t, "studio-review-type-export-");
  await files(root, {
    "ports.ts": `import { expose } from "@openknot-ts/flow"; const privatePort = expose({}); export type { privatePort }; export const endpoint = expose({});`,
    "main.ts": `import { provideFlow } from "@openknot-ts/flow/wire"; import * as ports from "./ports.js"; export const flow = provideFlow([ports]);`,
  });
  const graph = (await pick(root, "static:flow:", "main.ts")).graph;
  assert.ok(graph.definitions.some((n) => n.names.includes("endpoint")));
  assert.ok(!graph.definitions.some((n) => n.names.includes("privatePort")));
  assert.ok(!(await staticTargets(root)).some((target) => target.application.name === "privatePort"));
});

test("review2: CommonJS deleted exports are absent from Flow and picker", async (t) => {
  const root = await workspace(t, "studio-review-cjs-delete-");
  await files(root, {
    "ports.cts": `import { expose } from "@openknot-ts/flow"; exports.endpoint = expose({}); delete exports.endpoint;`,
    "main.ts": `import { provideFlow } from "@openknot-ts/flow/wire"; import * as ports from "./ports.cjs"; export const flow = provideFlow([ports]);`,
  });
  const targets = await staticTargets(root);
  const flow = targets.find((t) => t.application.file === "main.ts");
  assert.ok(flow);
  assert.ok(!flow.graph.definitions.some((n) => n.names.includes("endpoint")));
  assert.ok(!targets.some((t) => t.application.name === "endpoint"));
});

test("review2: CommonJS endpoint belongs to its public Flow", async (t) => {
  const root = await workspace(t, "studio-review-cjs-member-");
  await files(root, {
    "ports.cts": `const { expose } = ${commonJsApi("flow")}; exports.endpoint = expose({ run() {} });`,
    "main.ts": `import { provideFlow } from "@openknot-ts/flow/wire"; import ports from "./ports.cts"; export const flow = provideFlow([ports]);`,
  });
  assert.equal(commonJsExportTypes(join(root, "ports.cts")).endpoint, "object");
  const targets = await staticTargets(root);
  const flow = targets.find((t) => t.application.file === "main.ts");
  assert.ok(flow);
  assert.ok(flow.graph.definitions.some((n) => n.names.includes("endpoint")));
  assert.ok(!targets.some((t) => t.application.name === "endpoint"));
});

test("review2: nested selection mutations before the outer call remain unresolved", async (t) => {
  const root = await workspace(t, "studio-review-wrapper-before-");
  await files(root, {
    "main.ts": `import { runApplication, defineApplication, composeModule } from "@openknot-ts/wire"; import { expose } from "@openknot-ts/flow";
const a = expose({}); const b = expose({}); const source = composeModule({ providers: { a, b } }); const selected = [a];
const inner = (m) => m.includeOnly(selected); const outer = (m) => inner(m); selected.push(b); const chosen = outer(source);
runApplication(defineApplication({ modules: [chosen] }));`,
  });
  const graph = (await pick(root, "static:app:", "main.ts")).graph;
  assert.equal(graph.inputs?.length, 0);
  assert.ok(graph.problems.some((problem) => problem.includes("selected")));
});

test("MCP discovers a NodeNext CTS startup through a symlinked Wire require export", async (t) => {
  const root = await workspace(t, "studio-cts-mcp-");
  const wireLink = join(root, "node_modules/@openknot-ts/wire");
  const wire = join(root, "packages/wire");
  await files(root, {
    "tsconfig.json": JSON.stringify({ compilerOptions: { module: "NodeNext", moduleResolution: "NodeNext" } }),
    "packages/wire/package.json": packageManifest({
      name: "@openknot-ts/wire",
      type: "module",
      exports: {
        ".": {
          import: { types: "./import.d.ts", default: "./import.js" },
          require: { types: "./require.d.cts", default: "./require.cjs" },
        },
      },
    }),
    "packages/wire/import.d.ts": "export declare const unrelated: number;",
    "packages/wire/import.js": "export const unrelated = 1;",
    "packages/wire/require.d.cts":
      "export declare function defineApplication(options: object): object; export declare function runApplication(app: object): void;",
    "packages/wire/require.cjs": "exports.defineApplication = (options) => options; exports.runApplication = () => {};",
    "main.cts": `const { defineApplication, runApplication } = require("@openknot-ts/wire"); runApplication(defineApplication({ modules: [] }));`,
  });
  await rm(wireLink);
  await symlink(wire, wireLink);

  const { client, errors } = await connectStudio({ command: process.execPath, args: [serverPath], cwd: root });
  try {
    const result = await client.callTool({ name: "graph" });
    assert.notEqual(result.isError, true);
    const graph = graphSchema.parse(result.structuredContent);
    assert.deepEqual(
      graph.applications.map(({ file }) => file),
      ["main.cts"],
    );
    assert.match(graph.applications[0]!.id, /^static:app:/);
    assert.equal(graph.selectedApplicationId, graph.applications[0]!.id);
    assert.ok(graph.descriptionGraph);
    assert.deepEqual(errors, []);
  } finally {
    await client.close();
  }
});

test("MCP follows re-exported Wire declarations in the NodeNext require project", async (t) => {
  const root = await workspace(t, "studio-cts-reexport-mcp-");
  const wireLink = join(root, "node_modules/@openknot-ts/wire");
  const wire = join(root, "packages/wire");
  await files(root, {
    "tsconfig.json": JSON.stringify({
      compilerOptions: { module: "NodeNext", moduleResolution: "NodeNext" },
      files: ["main.cts"],
    }),
    "packages/wire/package.json": packageManifest({
      name: "@openknot-ts/wire",
      type: "module",
      exports: { ".": { require: { types: "./require.d.cts", default: "./require.cjs" } } },
    }),
    "packages/wire/require.d.cts": 'export { defineApplication, runApplication } from "./impl.cjs";',
    "packages/wire/require.cjs": 'module.exports = require("./impl.cjs");',
    "packages/wire/impl.d.cts":
      "export declare function defineApplication(options: object): object; export declare function runApplication(app: object): void;",
    "packages/wire/impl.cjs":
      "exports.defineApplication = (options) => options; exports.runApplication = () => console.log('started');",
    "main.cts":
      'const { defineApplication, runApplication } = require("@openknot-ts/wire"); runApplication(defineApplication({ modules: [] }));',
  });
  await rm(wireLink);
  await symlink(wire, wireLink);
  const { stdout } = await run(process.execPath, ["main.cts"], { cwd: root });
  assert.equal(stdout.trim(), "started");
  const { client, errors } = await connectStudio({ command: process.execPath, args: [serverPath], cwd: root });
  try {
    const result = await client.callTool({ name: "graph" });
    assert.notEqual(result.isError, true, JSON.stringify(result.content));
    const graph = graphSchema.parse(result.structuredContent);
    assert.deepEqual(
      graph.applications.map(({ file }) => file),
      ["main.cts"],
    );
    assert.match(graph.selectedApplicationId ?? "", /^static:app:/);
    assert.ok(graph.descriptionGraph);
    assert.deepEqual(errors, []);
    const barrel = 'const impl = require("./impl.cjs"); ';
    const source = join(wire, "forward.cts");
    await writeFile(source, 'export { defineApplication, runApplication } from "./impl.cjs";');
    await run(process.execPath, [tsc, "--ignoreConfig", "--module", "NodeNext", "--noCheck", source]);
    const emitted = await readFile(join(wire, "forward.cjs"), "utf8");
    assert.match(emitted, /Object\.defineProperty\(exports, "runApplication"/);
    const launch = barrel + "const launch = impl.runApplication; ";
    for (const [form, code] of [
      ["module alias", barrel + "module.exports = impl;"],
      [
        "member assignment",
        barrel +
          "exports.runApplication = impl.runApplication;" +
          "exports.defineApplication = impl.defineApplication;",
      ],
      [
        "object replacement",
        launch + "module.exports = { runApplication: launch, defineApplication: impl.defineApplication };",
      ],
      [
        "Object.assign",
        launch + "Object.assign(exports, { runApplication: launch, defineApplication: impl.defineApplication });",
      ],
      [
        "descriptor method",
        launch +
          'exports.defineApplication = impl.defineApplication; Object.defineProperty(exports, "runApplication", { get() { return launch; } });',
      ],
      [
        "object literal getter",
        launch +
          "module.exports = { get runApplication() { return launch; }, defineApplication: impl.defineApplication };",
      ],
      [
        "assign replacement",
        launch +
          "module.exports = Object.assign({}, { runApplication: launch, defineApplication: impl.defineApplication });",
      ],
      [
        "data descriptor",
        launch +
          'exports.defineApplication = impl.defineApplication; Object.defineProperty(exports, "runApplication", { value: launch });',
      ],
      [
        "paired descriptor",
        launch +
          'exports.defineApplication = impl.defineApplication; Object.defineProperty(exports, "runApplication", { get: () => launch, set(value) {} }); exports.runApplication = undefined;',
      ],
      ["emitted getter", emitted],
      [
        "member alias",
        barrel +
          "const start = impl.runApplication; exports.runApplication = start; exports.defineApplication = impl.defineApplication;",
      ],
      [
        "destructured alias",
        barrel +
          "const { runApplication: start } = impl; exports.runApplication = start; exports.defineApplication = impl.defineApplication;",
      ],
      [
        "arrow getter",
        barrel +
          'exports.defineApplication = impl.defineApplication; Object.defineProperty(exports, "runApplication", { get: () => impl.runApplication, enumerable: true });',
      ],
      [
        "non-configurable getter",
        barrel +
          'exports.defineApplication = impl.defineApplication; Object.defineProperty(exports, "runApplication", { enumerable: true, get: function () { return impl.runApplication; } }); delete exports.runApplication;',
      ],
    ] as const) {
      await t.test(form, async () => {
        await writeFile(join(wire, "require.cjs"), code);
        assert.equal((await run(process.execPath, ["main.cts"], { cwd: root })).stdout.trim(), "started");
        const result = await client.callTool({ name: "graph" });
        assert.notEqual(result.isError, true, JSON.stringify(result.content));
        const refreshed = graphSchema.parse(result.structuredContent);
        assert.deepEqual(
          refreshed.applications.map(({ file }) => file),
          ["main.cts"],
          form,
        );
      });
    }
    await t.test("template require with a type-only Wire import", async () => {
      await writeFile(
        join(root, "main.cts"),
        'import type { runApplication } from "@openknot-ts/wire"; const wire = require(`@openknot-ts/wire`); wire.runApplication({});',
      );
      await writeFile(join(wire, "require.cjs"), emitted);
      assert.equal((await run(process.execPath, ["main.cts"], { cwd: root })).stdout.trim(), "started");
      const refreshed = graphSchema.parse((await client.callTool({ name: "graph" })).structuredContent);
      assert.deepEqual(
        refreshed.applications.map(({ file }) => file),
        ["main.cts"],
      );
      await writeFile(
        join(root, "main.cts"),
        'const { defineApplication, runApplication } = require("@openknot-ts/wire"); runApplication(defineApplication({ modules: [] }));',
      );
    });
    await writeFile(
      join(wire, "require.cjs"),
      'module.exports = require("./impl.cjs"); delete module.exports.runApplication;',
    );
    const deleted = graphSchema.parse((await client.callTool({ name: "graph" })).structuredContent);
    assert.deepEqual(deleted.applications, []);
    for (const code of [
      'module.exports = require("./impl.cjs"); const { exports: out } = module; delete out.runApplication;',
      'module.exports = require("./impl.cjs"); let { exports: out } = module; delete out.runApplication;',
      'module.exports = require("./impl.cjs"); const mod = module; const { exports: out } = mod; delete out.runApplication;',
      barrel + "delete impl.runApplication; exports.runApplication = impl.runApplication;",
      emitted + '\ndelete require("./impl.cjs").runApplication;',
      emitted + "\ndelete exports.runApplication;",
    ]) {
      await writeFile(join(wire, "require.cjs"), code);
      await assert.rejects(run(process.execPath, ["main.cts"], { cwd: root }), /TypeError/);
      const refreshed = graphSchema.parse((await client.callTool({ name: "graph" })).structuredContent);
      assert.deepEqual(refreshed.applications, [], code);
    }
    await writeFile(join(wire, "require.cjs"), 'module.exports = require("./impl.cjs");');
    await writeFile(join(wire, "impl.cjs"), 'module.exports = require("./require.cjs");');
    const cycle = graphSchema.parse((await client.callTool({ name: "graph" })).structuredContent);
    assert.deepEqual(cycle.applications, []);
  } finally {
    await client.close();
  }
});

test("App inputs follow the defineApplication options", async (t) => {
  const root = await workspace(t, "studio-application-options-");
  await files(root, {
    "app.mts": `import { defineApplication } from "@openknot-ts/wire";
import { expose } from "@openknot-ts/flow";
import { provideFlow } from "@openknot-ts/flow/wire";
export const active = expose({ run() {} });
export const inactive = expose({ run() {} });
export const app = defineApplication({ inputs: [active], unused: provideFlow([inactive]) });`,
    "main.mts": `import { runApplication } from "@openknot-ts/wire"; import { app } from "./app.mts"; runApplication(app);`,
  });
  const { graph } = await pick(root, "static:app:", "main.mts");
  assert.deepEqual(
    graph.definitions.filter(({ id }) => graph.inputs?.includes(id)).flatMap(({ names }) => names),
    ["active"],
  );
  assert.ok(!graph.definitions.some(({ names }) => names.includes("inactive")));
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
      assert.ok(!graph.definitions.some(({ names }) => names.includes("inactive")));
      if (unresolved) {
        assert.ok(graph.problems.some((problem) => problem.includes("get providers")));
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
      assert.ok(graph.problems.some((problem) => problem.includes("invalid export 'default'")));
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
  const listed = await staticTargets(root, undefined, null);
  assert.deepEqual(
    listed.map(({ application }) => application.name),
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
    listed.map(({ application }) => application.name),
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
        .map(({ application }) => application.name),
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
  test(`a CommonJS ${form} removes the endpoint from the picker and App`, async (t) => {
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
    const flow = await pick(root, "static:flow:", "ports.cts");
    const before = (await pick(root, "static:app:", "main.ts")).graph;
    assert.ok(before.definitions.some((node) => before.inputs?.includes(node.id) && node.names.includes("endpoint")));

    await writeFile(join(root, "ports.cts"), `${source} ${deletion}`);
    assert.equal(commonJsExportTypes(join(root, "ports.cts")).endpoint, undefined);
    const picker = await staticTargets(root, undefined, null);
    const { graph } = await pick(root, "static:app:", "main.ts");
    assert.deepEqual(
      {
        picker: picker
          .filter(({ application }) => application.file === flow.application.file)
          .map(({ application }) => application.name),
        app: graph.definitions.filter((node) => node.names.includes("endpoint")).map((node) => node.names[0]),
        inputs: graph.inputs,
      },
      { picker: [], app: [], inputs: [] },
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
  assert.deepEqual(
    graph.definitions.filter((node) => node.kind === "expose").flatMap((node) => node.names),
    ["active"],
  );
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

test("CommonJS destructuring aliases control the final exports in picker and App", async (t) => {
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
      const listed = await staticTargets(root, undefined, null);
      assert.deepEqual(
        listed.filter(({ application }) => application.file === "ports.cts").map(({ application }) => application.name),
        ["kept"],
      );
      const { graph } = await pick(root, "static:app:", "main.mts");
      assert.deepEqual(
        graph.definitions.filter(({ id }) => graph.inputs?.includes(id)).flatMap(({ names }) => names),
        form === "object" ? [] : ["kept"],
      );
      if (form === "object") {
        assert.ok(graph.problems.some((problem) => problem.includes("invalid export 'endpoint'")));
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
        graph.problems.some((problem) => problem.includes("cannot be resolved")),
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
      const listed = await staticTargets(root, undefined, null);
      assert.deepEqual(
        listed.filter(({ application }) => application.file === "ports.cts").map(({ application }) => application.name),
        ["kept"],
      );
      const { graph } = await pick(root, "static:app:", "main.mts");
      assert.equal(
        graph.problems.some((problem) => problem.includes("cannot be resolved")),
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
        assert.deepEqual(
          graph.definitions.filter(({ kind }) => kind === "expose").flatMap(({ names }) => names),
          ["kept"],
        );
      }
      const { graph } = await pick(root, "static:app:", "main.mts");
      assert.equal(
        graph.problems.some((problem) => problem.includes("alias.endpoint")),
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
        graph.problems.some((problem) => problem.includes(known ? "invalid export 'bad'" : "cannot be resolved")),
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
        graph.problems.some((message) => message.includes(problem)),
        JSON.stringify(graph.problems),
      );
    });
  }
});

test("MCP composition follows evaluated module inputs", async (t) => {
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
    await t.test(fixture.name, async (subtest) => {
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
      const { client, errors } = await connectStudio({ command: process.execPath, args: [serverPath], cwd: root });
      try {
        const result = graphSchema.parse((await client.callTool({ name: "graph" })).structuredContent);
        assert.match(result.selectedApplicationId ?? "", /^static:app:/);
        const graph = result.descriptionGraph as Graph | undefined;
        assert.ok(graph);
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
            graph.problems.join("\n").replace("does not accept guard", "does not accept a guard"),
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
});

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
    const result = graphSchema.parse((await client.callTool({ name: "graph" })).structuredContent);
    assert.deepEqual(
      result.applications.map(({ name }) => name),
      ["localFlow", "localBehavior"],
    );
    assert.match(result.selectedApplicationId ?? "", /^static:flow:/);
    const behavior = result.applications[1]!;
    const selected = graphSchema.parse(
      (await client.callTool({ name: "graph", arguments: { applicationId: behavior.id } })).structuredContent,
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
  for (const file of ["callback.mts", "destructured.mts"]) {
    const input = await pick(root, "static:flow:", file);
    assert.equal(input.application.name, "input");
    assert.ok(input.graph.definitions.some(({ kind }) => kind === "expose"));
    const action = await pick(root, "static:behavior:", file);
    assert.equal(action.application.name, "action");
    assert.ok(action.graph.definitions.some(({ kind }) => kind === "operation"));
  }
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

test("review: the picker follows Wire through an installed package re-export", async (t) => {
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
    const result = graphSchema.parse((await client.callTool({ name: "graph" })).structuredContent);
    assert.deepEqual(
      result.applications.map(({ file }) => file),
      ["main.mts"],
    );
    assert.match(result.selectedApplicationId ?? "", /^static:app:/);
    assert.equal(result.selectedApplicationId, result.applications[0]!.id);
    const graph = result.descriptionGraph as Graph | undefined;
    assert.equal(graph?.app?.kind, "app");
    assert.deepEqual(graph?.app?.sections, [{ name: "inputs", entries: [] }]);
    assert.deepEqual(errors, []);
  } finally {
    await client.close();
  }
});

test("the picker follows an installed CommonJS export through import equals", async (t) => {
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
  const { client } = await connectStudio({ command: process.execPath, args: [serverPath], cwd: root });
  try {
    const result = graphSchema.parse((await client.callTool({ name: "graph" })).structuredContent);
    assert.deepEqual(
      result.applications.map(({ file }) => file),
      ["main.cts", "untyped.cts"],
    );
    assert.equal(result.selectedApplicationId, result.applications[0]?.id);
    assert.equal((result.descriptionGraph as Graph | undefined)?.app?.kind, "app");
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
  const { graph } = await pick(root, "static:flow:", "main.mts");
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
  assert.ok(!graph.definitions.some((node) => node.names.includes("old")));
  assert.match(graph.problems.join("\n"), /cannot be resolved statically.*JSON\.parse/);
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
  assert.ok(!targets[0]?.graph.problems.some((problem) => problem.includes("cannot be resolved")));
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
      .filter(({ application }) => application.id.startsWith("static:flow:"))
      .map(({ application }) => application.file),
    ["main.mts"],
  );
  const { graph } = targets.find(({ application }) => application.file === "main.mts")!;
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
  assert.match(graph.problems.join("\n"), /cannot be resolved statically.*JSON\.parse/);
});
