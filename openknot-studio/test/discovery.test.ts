import { files, pick, run, tsc, workspace } from "./fixtures/discovery.ts";
import { assertUnconnected, connected, declared } from "./fixtures/graph.ts";
import {
  commonJsApi,
  commonJsExportTypes,
  moduleManifest,
  packageManifest,
  staticTargets,
} from "./fixtures/workspace.ts";
import assert from "node:assert/strict";
import { mkdtemp, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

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
  // The package is the target, whichever file declares what.
  const targets = await staticTargets(root);
  assert.deepEqual(targets.map((target) => `${target.application.file}:${target.application.name}`).sort(), [
    `package.json:${basename(root)}`,
  ]);
  const graph = targets[0]!.graph;
  assert.ok(graph.definitions.some((node) => node.names.includes("first")));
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
  const graph = (await pick(root, "static:package:", "package.json")).graph;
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
  assert.ok(!graph.problems.some(({ message }) => message.includes("make()")));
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
  // The package declares exposures, so it is one Flow, whatever else it declares; the standalone operation is a target beside it.
  const flow = await pick(root, "static:package:", "package.json");
  assert.deepEqual(
    flow.graph.definitions
      .filter((node) => node.kind === "expose")
      .flatMap((node) => node.names)
      .sort(),
    ["one", "two"],
  );
  // The composition is a node of its own, next to the operations that it groups.
  assert.deepEqual(flow.graph.definitions.flatMap((node) => node.names).sort(), [
    "actions",
    "defaultUnitOfWork",
    "endpoints",
    "first",
    "one",
    "second",
    "two",
  ]);
  assert.deepEqual(
    flow.graph.definitions
      .filter((node) => node.kind === "operation")
      .flatMap((node) => node.names)
      .sort(),
    ["first", "second"],
  );
  assert.deepEqual((await staticTargets(root)).map((target) => target.application.id).sort(), [
    "static:behavior:script.ts:run:1",
    "static:package:package.json:module",
  ]);
  const direct = await pick(root, "static:behavior:", "script.ts");
  // The standalone operation, and the two that the package declares in the other module, which nothing connects.
  assert.equal(direct.graph.definitions.filter((node) => node.kind === "operation").length, 3);
  assertUnconnected(direct.graph, "first");
  assertUnconnected(direct.graph, "second");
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
      graph.problems.some(({ message }) => message.includes("implementation")),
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
        .filter((node) => node.kind !== "unit-of-work" && connected(target.graph, node))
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
    assert.equal(declared(graph, valid)?.connected, false);
    assert.ok(
      graph.problems.some(({ message }) => message.includes(invalid)),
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
  // A package is one target, which the handler is a node of: the package of the folder, and the one that has no manifest of its own.
  const listed = (await staticTargets(root, undefined, null))
    .map((target) => `${target.application.file}:${target.application.name}`)
    .sort();
  assert.deepEqual(listed, [`package.json:${basename(root)}`, "pkg/package.json:reached"]);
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
  assert.equal(declared(graph, "clock")?.node.binding, "unknown");
  assertUnconnected(graph, "clock");
  assert.ok(graph.problems.some(({ message }) => message.includes("clock")));
  assert.ok(!graph.problems.some(({ message }) => message.includes("compose")));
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
  assert.ok(stale.problems.some(({ message }) => message.includes("part")));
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
    ["static:package:", "package.json"],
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
  const behavior = (await pick(root, "static:package:", "package.json")).graph;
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
  assert.ok(graph.problems.some(({ message }) => message.includes("ports")));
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
  assert.ok(graph.problems.some(({ message }) => message.includes("opts")));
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
  assert.ok(graph.problems.some(({ message }) => message.includes("opts")));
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
  const graph = (await pick(root, "static:package:", "package.json")).graph;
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
  // The private exposure is a node of the package, which is the one Flow: no file of it is a target.
  const listed = await staticTargets(root, undefined, null);
  assert.deepEqual(
    listed.map((target) => target.application.id),
    ["static:package:package.json:module"],
  );
  const graph = (await pick(root, "static:package:", "package.json")).graph;
  assert.deepEqual(
    graph.definitions
      .filter((node) => node.kind === "expose")
      .flatMap((node) => node.names)
      .sort(),
    // The second `hidden` is the one that the other module declares, a node of the package beside the first.
    ["endpoint", "hidden", "hidden"],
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
  assert.ok(graph.problems.some(({ message }) => message.includes("ns.options")));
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
  const graph = (await pick(root, "static:package:", "package.json")).graph;
  const handlers = graph.definitions.filter((node) => node.kind === "command");
  assert.equal(handlers.length, 2);
  const dependencies = handlers.map(
    (node) =>
      graph.definitions.find((item) => item.id === node.dependencies.find((edge) => edge.name === "action")?.id)
        ?.names[0],
  );
  // Each handler has the operation that its own call is given, which the package declares and the root walk names so.
  assert.deepEqual(new Set(dependencies), new Set(["first", "second"]));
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
  for (const { graph } of targets) {
    assert.ok(!declared(graph, "stale")?.connected);
  }
});
