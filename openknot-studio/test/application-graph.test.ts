import { graphResult, graphSchema, selectionSchema, withApplicationGraphs } from "../src/application-graph.ts";
import { analysisSnapshot } from "../src/commonjs-snapshot.ts";
import { nodeName } from "../src/graph.ts";
import type { Graph } from "../src/graph.ts";
import { inspectSelection } from "../src/plan-analysis.ts";
import { graphLines, planContext } from "../src/plan.ts";
import { sourceFiles, withStaticTargets } from "../src/static-graph.ts";
import { targetIndex } from "../src/target-index.ts";
import { texts } from "../src/texts/index.ts";
import { applicationGraph, flowGraph } from "./fixtures/containers.ts";
import type { ContainerGraph } from "./fixtures/containers.ts";
import { unusedNames } from "./fixtures/graph.ts";
import { packagePath } from "./fixtures/packages.ts";
import { declarationOf, packageManifest, packageUsing } from "./fixtures/workspace.ts";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import { chmod, mkdir, mkdtemp, rm, symlink, unlink, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { test } from "node:test";
import type { TestContext } from "node:test";
import { isDeepStrictEqual } from "node:util";

const packages = {
  wire: packagePath("wire"),
  core: new URL("../../openknot", import.meta.url).pathname,
  flow: packagePath("flow"),
  behavior: packagePath("behavior"),
};
const definition = "export const application = defineApplication({ modules: [] });\n";

/** Runs `after` when a function of a builtin module has answered, with what it was asked and what it answers, until the test is done. */
function afterCall<T extends object, K extends keyof T>(
  t: TestContext,
  module: T,
  name: K,
  after: (asked: unknown, answer: unknown) => unknown,
) {
  const original = module[name] as (...args: unknown[]) => unknown;
  module[name] = ((...args: unknown[]) => after(args[0], original(...args))) as T[K];
  // The code under test names the export, which is the replaced one once the builtin exports are synced.
  syncBuiltinESMExports();
  t.after(() => {
    module[name] = original as T[K];
    syncBuiltinESMExports();
  });
}

test("discovery tolerates files and directories removed during a scan", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "studio-changing-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, "node_modules/@openknot-ts"), { recursive: true });
  await symlink(packages.wire, join(root, "node_modules/@openknot-ts/wire"));
  await symlink(packages.flow, join(root, "node_modules/@openknot-ts/flow"));
  await writeFile(
    join(root, "stable.ts"),
    'import { expose } from "@openknot-ts/flow";\nimport { defineApplication, runApplication } from "@openknot-ts/wire";\nexport const endpoint = expose({});\nexport const stable = defineApplication({ inputs: [endpoint] }); runApplication(stable);',
  );
  const directory = join(root, "directory");
  const file = join(root, "file.ts");
  await mkdir(directory);
  await writeFile(join(directory, "inner.ts"), "export const value = 1;");
  await writeFile(file, "export const value = 1;");
  // Both are removed when the scan has listed them, and has read neither.
  afterCall(t, fs.promises, "readdir", async (listed, answer) => {
    const entries = await answer;
    if (listed === root) {
      await Promise.all([directory, file].map((path) => rm(path, { recursive: true })));
    }
    return entries;
  });

  const { containers } = await flowGraph(root);

  assert.equal(containers.length, 1);
  assert.ok(!fs.existsSync(directory) && !fs.existsSync(file), "both were removed during the scan");
});

test("a file that is removed right after it is read is skipped by the index and by the snapshot, not an error of either", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "studio-vanished-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(join(root, "package.json"), '{"type":"module"}');
  await writeFile(join(root, "b.ts"), "export const b = 1;\n");
  const a = join(root, "a.ts");
  const text = 'import { b } from "./b.ts";\nexport const a = b;\n';
  afterCall(t, fs, "readFileSync", (path, data) => {
    if (path === a) {
      fs.rmSync(a, { force: true });
    }
    return data;
  });

  await writeFile(a, text);
  assert.doesNotThrow(() => targetIndex([a]));
  await writeFile(a, text);
  const { close } = analysisSnapshot([a]);
  close();
});

async function project(
  t: { after(callback: () => Promise<void>): void },
  files: Record<string, string>,
  linked: (keyof typeof packages)[] = ["wire"],
) {
  const root = await mkdtemp(join(tmpdir(), "studio-graph-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, "node_modules", "@openknot-ts"), { recursive: true });
  for (const name of linked) {
    await symlink(packages[name], join(root, "node_modules", "@openknot-ts", name));
  }
  await writeFile(
    join(root, "package.json"),
    JSON.stringify({
      type: "module",
      dependencies: Object.fromEntries(linked.map((name) => [`@openknot-ts/${name}`, "*"])),
    }),
  );
  for (const [file, source] of Object.entries(files)) {
    await mkdir(join(root, file, ".."), { recursive: true });
    await writeFile(join(root, file), source);
  }
  return root;
}

const structured = async (result: ReturnType<typeof applicationGraph>) =>
  graphSchema.parse((await result).structuredContent);

test("App knot names an input as the graph does", async (t) => {
  const root = await project(
    t,
    {
      "app.ts": `import { defineApplication, runApplication } from "@openknot-ts/wire";
import { expose } from "@openknot-ts/flow";
const named = expose({ run() {} });
runApplication(defineApplication({ inputs: [named, expose({ run() {} })] }));`,
    },
    ["wire", "flow"],
  );
  const graph = (await flowGraph(root)).containers[0]?.graph;
  assert.ok(graph);
  const entries = graph.app?.sections?.find((section) => section.name === "inputs")?.entries;
  assert.equal(entries?.length, 2);
  assert.deepEqual(
    entries?.map((entry) => entry.name),
    entries?.map((entry) => nodeName(graph.definitions.find((node) => node.id === entry.id)!)),
  );
  assert.equal(entries?.[0]?.name, "named");
  assert.equal(entries?.[1]?.name, texts.graph.unnamed("expose"));
});

test("a factory that is called twice is one subject of the Plan: one line, with the name of each call, and no name is a reference", async (t) => {
  const root = await project(
    t,
    {
      "app.ts": `import { defineApplication, runApplication } from "@openknot-ts/wire";
import { expose, query } from "@openknot-ts/flow";
const membership = (permission: string) => query()({ run() { return permission; } });
const organizations = expose({ handler: membership("organization") });
const departments = expose({ handler: membership("department") });
runApplication(defineApplication({ inputs: [organizations, departments] }));`,
    },
    ["wire", "flow"],
  );
  const graph = (await structured(applicationGraph(root))).descriptionGraph as Graph;
  // The graph has a node for each call, and neither has a declaration or a name of its own.
  const twins = graph.definitions.filter(({ kind }) => kind === "query");
  assert.equal(twins.length, 2);
  assert.deepEqual(twins.map(nodeName), [texts.graph.unnamed("query"), texts.graph.unnamed("query")]);
  const lines = graphLines(planContext(graph), []).map((line) => line.split(" "));
  // A line starts with the reference of the node, its kind and its name; a name of two words is a JSON string.
  const queries = lines.filter(([, kind]) => kind === "query");
  assert.equal(queries.length, 1);
  const names = ['membership("organization")', 'membership("department")'];
  assert.ok(queries[0]!.join(" ").includes(JSON.stringify(names.join(", "))));
  // The page shows a knot for each call, and the chat finds the one line by the name of either.
  for (const name of names) {
    const [line] = graphLines(planContext(graph), [], [name]);
    assert.equal(line?.split(" ")[0], queries[0]![0]);
  }
  // Both exposures lead to the one line.
  assert.deepEqual(
    lines.filter(([, kind]) => kind === "expose").map((line) => line.find((word) => word.startsWith("handler:"))),
    [`handler:${queries[0]![0]}`, `handler:${queries[0]![0]}`],
  );
});

test("the graph of an application and the compiler's view of the same snapshot come from one analysis", async (t) => {
  const root = await project(
    t,
    {
      "app.ts": `import { defineApplication, runApplication } from "@openknot-ts/wire";
import { expose } from "@openknot-ts/flow";
const named = expose({ run() {} });
runApplication(defineApplication({ inputs: [named] }));`,
    },
    ["wire", "flow"],
  );
  const alone = await structured(applicationGraph(root));
  const together = await withStaticTargets(root, undefined, (targets, describe, _importers, inspect) => ({
    structured: graphResult(root, undefined, targets, describe).structuredContent,
    source: inspect.sourceFile(join(root, "app.ts"))?.text,
  }));

  assert.deepEqual(together.structured, alone);
  assert.match(together.source ?? "", /const named = expose/);
});

test("App knot lists direct inputs and omits a rejected Flow selection", async (t) => {
  const root = await project(t, {
    "app.ts": `import { defineApplication, runApplication } from "@openknot-ts/wire";
import { provideFlow } from "@openknot-ts/flow/wire";
import { expose } from "@openknot-ts/flow";
const endpoint = expose({}); const one = expose({}); const foreign = expose({});
runApplication(defineApplication({ modules: [endpoint, provideFlow([one]).includeOnly([one, foreign])] }));`,
  });
  await symlink(packagePath("flow"), join(root, "node_modules/@openknot-ts/flow"));
  const graph = (await flowGraph(root)).containers[0]?.graph;
  assert.ok(graph);
  assert.deepEqual(
    graph.app?.sections?.[0]?.entries.map((entry) => entry.name),
    ["endpoint"],
  );
  // The selection is rejected whole: both exposures are declared, and nothing in the target wires them.
  assert.deepEqual(unusedNames(graph), ["one", "foreign"]);
});

test("startup resolves definitions through re-exports and ignores unrelated names", async (t) => {
  const root = await project(
    t,
    {
      "api.ts": 'export { defineApplication as make } from "@openknot-ts/wire";',
      "app.ts":
        'import { make as create } from "./api.js"; import { runApplication } from "@openknot-ts/wire"; import { expose } from "@openknot-ts/flow"; export const endpoint = expose({}); export const app = create({ inputs: [endpoint] }); runApplication(app);',
      "other.ts": "const defineApplication = (_: unknown) => ({}); export const fake = defineApplication({});",
    },
    ["wire", "flow"],
  );
  const result = await structured(applicationGraph(root));
  assert.equal(result.applications.length, 1);
  assert.equal(result.applications[0]!.kind, "flow");
  const { containers } = await flowGraph(root);
  assert.equal(containers.length, 1);
  assert.match(containers[0]!.id, /^static:app:/);
});

test("an unresolved OpenKnot import is not evidence of a container", async (t) => {
  // The package declares OpenKnot, and the file is read: it launches an application when OpenKnot is there to be found.
  const app =
    'import { defineApplication, runApplication } from "@openknot-ts/wire"; import { expose } from "@openknot-ts/flow"; const endpoint = expose({}); const app = defineApplication({ inputs: [endpoint] }); runApplication(app);';
  const manifest = JSON.stringify({
    type: "module",
    dependencies: { "@openknot-ts/wire": "*", "@openknot-ts/flow": "*" },
  });
  const unlinked = await project(t, { "package.json": manifest, "app.ts": app }, []);
  assert.deepEqual(
    (await sourceFiles(unlinked)).map((file) => relative(unlinked, file)),
    ["app.ts"],
  );
  assert.deepEqual((await structured(applicationGraph(unlinked))).applications, []);
  const linked = await project(t, { "package.json": manifest, "app.ts": app }, ["wire", "flow"]);
  const result = await structured(applicationGraph(linked));
  assert.equal(result.applications.length, 1);
  assert.equal((await flowGraph(linked)).containers.length, 1);
});

test("tsconfig extends without paths opens 1,000 disconnected resources as nodes and takes none of them as a root", async (t) => {
  const root = await project(
    t,
    {
      "tsconfig.base.json": JSON.stringify({ compilerOptions: { module: "nodenext", moduleResolution: "nodenext" } }),
      "tsconfig.json": JSON.stringify({ extends: "./tsconfig.base.json", include: ["**/*.ts"] }),
      "helper.ts": "export const value = 1;",
      "app.ts":
        'import { defineApplication, runApplication, unit } from "@openknot-ts/wire"; import { value } from "./helper.js"; const service = unit({ factory: () => value }); const app = defineApplication({ inputs: [service] }); runApplication(app);',
      "flow.ts": 'import { expose } from "@openknot-ts/flow"; export const endpoint = expose({});',
      "behavior.ts": 'import { operation } from "@openknot-ts/behavior"; export const op = operation({});',
    },
    ["wire", "flow", "behavior"],
  );
  const beforeIndex = targetIndex(await sourceFiles(root));
  const affected = () => withApplicationGraphs(root, ["helper.ts"], (_targets, found) => found);
  const beforeAffected = await affected();
  const before = await structured(applicationGraph(root));
  assert.deepEqual(
    before.applications.map((app) => app.kind),
    ["flow"],
  );
  assert.ok((before.descriptionGraph as Graph).definitions.some((node) => node.names.includes("service")));
  await mkdir(join(root, "unrelated"));
  await writeFile(
    join(root, "unrelated/first.ts"),
    'import { value } from "../helper.js"; export const first = value + 1;',
  );
  await writeFile(
    join(root, "unrelated/second.ts"),
    'import { first } from "./first.js"; export const second = first + 1;',
  );
  await Promise.all(
    Array.from({ length: 1000 }, (_, index) =>
      writeFile(
        join(root, "unrelated", `${index}.ts`),
        `import { resource } from "@openknot-ts/wire"; export const item = resource({ initialize: () => ${index} });`,
      ),
    ),
  );
  const indexed = targetIndex(await sourceFiles(root));
  // The resources load OpenKnot, so they are opened, and none of them is a root.
  const resources = Array.from({ length: 1000 }, (_, index) => join(root, "unrelated", `${index}.ts`));
  assert.deepEqual(new Set(indexed.openFiles), new Set([...beforeIndex.openFiles, ...resources]));
  assert.deepEqual(indexed.possibleRoots, beforeIndex.possibleRoots);
  assert.ok(indexed.openFiles.includes(join(root, "helper.ts")));
  // A change to a file is a change to what imports it, and to the targets that have its package: the App, by the file that declares
  // it, and the package, by the manifest that names it. The resources import nothing that changes, and so are no part of it.
  const manifest = join(root, "package.json");
  const importing = [join(root, "helper.ts"), join(root, "app.ts"), manifest];
  assert.deepEqual(beforeAffected, new Set(importing));
  assert.deepEqual(
    await affected(),
    new Set([...importing, join(root, "unrelated/first.ts"), join(root, "unrelated/second.ts")]),
  );
  const after = await structured(applicationGraph(root));
  assert.deepEqual(after.applications, before.applications);
  const reached = (before.descriptionGraph as Graph).definitions;
  assert.equal((after.descriptionGraph as Graph).definitions.length, reached.length + 1000);
  assert.deepEqual((after.descriptionGraph as Graph).definitions.slice(0, reached.length), reached);
  // The package declares an exposure and an operation: it is one Flow, with both.
  const id = after.applications[0]!.id;
  const selected = await structured(applicationGraph(root, id));
  assert.equal(selected.selectedApplicationId, id);
  for (const name of ["endpoint", "op"]) {
    assert.ok((selected.descriptionGraph as Graph).definitions.some((node) => node.names.includes(name)));
  }
});

test("a package target that is gone is an unknown application, as any target is", async (t) => {
  const root = await project(t, {
    "lib/package.json": packageManifest({ name: "lib" }),
    "lib/ports.ts": 'import { expose } from "@openknot-ts/flow"; export const endpoint = expose({});',
  });
  await symlink(packagePath("flow"), join(root, "node_modules/@openknot-ts/flow"));
  const listed = await structured(applicationGraph(root));
  assert.deepEqual(
    listed.applications.map(({ id }) => id),
    ["static:package:lib/package.json:module"],
  );
  // A selection that was saved with a package that is not there now is told by the message that every missing target has.
  const gone = await applicationGraph(root, "static:package:gone/package.json:module");
  assert.deepEqual(gone.content, [{ type: "text", text: texts.server.unknownApplication }]);
  assert.equal((gone.structuredContent as { selectionMissing?: true }).selectionMissing, true);
});

test("a startup excludes the old wrapper-created definition ID and top-level launch selection", async (t) => {
  const root = await project(
    t,
    {
      "app.ts":
        'import { defineApplication, runApplication } from "@openknot-ts/wire"; import { expose } from "@openknot-ts/flow"; const endpoint = expose({}); const make = () => defineApplication({ inputs: [endpoint] }); export const app = make(); runApplication(app);',
    },
    ["wire", "flow"],
  );
  const result = await structured(applicationGraph(root));
  assert.equal(result.applications.length, 1);
  assert.equal(result.applications[0]!.kind, "flow");
  const container = (await flowGraph(root)).containers?.[0];
  assert.ok(container);
  assert.match(container.id, /^static:app:/);
  const definition = await structured(applicationGraph(root, "app.ts:app"));
  assert.equal(definition.selectionMissing, true);
  const appId = await structured(applicationGraph(root, container.id));
  assert.equal(appId.selectionMissing, true);
});

test("inherited tsconfig paths and barrels lead to a startup wrapper and its dependencies", async (t) => {
  const root = await project(
    t,
    {
      "tsconfig.json": JSON.stringify({
        extends: ["./config/compiler.json", "./config/aliases.json"],
        include: ["**/*.ts"],
      }),
      "config/compiler.json": JSON.stringify({
        compilerOptions: {
          module: "nodenext",
          moduleResolution: "nodenext",
        },
      }),
      "config/aliases.json": JSON.stringify({ compilerOptions: { paths: { "@local/*": ["../src/*"] } } }),
      "src/wrapper.ts":
        'import { defineApplication, runApplication } from "@openknot-ts/wire"; import { endpoint } from "@local/ports.js"; import { service } from "@local/resource.js"; export const start = () => runApplication(defineApplication({ inputs: [endpoint], modules: [service] }));',
      "src/ports.ts": 'import { expose } from "@openknot-ts/flow"; export const endpoint = expose({});',
      "src/resource.ts":
        'import { resource } from "@openknot-ts/wire"; export const service = resource({ initialize() {} });',
      "src/barrel.ts": 'export { start as launch } from "./wrapper.js";',
      "main.ts": 'import { launch } from "@local/barrel.js"; launch();',
      "unrelated.ts":
        'import { resource } from "@openknot-ts/wire"; export const unused = resource({ initialize() {} });',
    },
    ["wire", "flow"],
  );
  const index = targetIndex(await sourceFiles(root));
  assert.deepEqual(index.possibleRoots.map((file) => file.slice(root.length + 1)).sort(), [
    "main.ts",
    "src/barrel.ts",
    "src/ports.ts",
    "src/wrapper.ts",
  ]);
  assert.ok(index.openFiles.includes(join(root, "src/resource.ts")));
  // What loads OpenKnot and declares no root is opened all the same, and is no root.
  assert.ok(index.openFiles.includes(join(root, "unrelated.ts")));
  const { containers } = await flowGraph(root);
  assert.ok(containers.some((container) => container.id.startsWith("static:app:") && container.file === "main.ts"));
  assert.ok(containers[0]!.graph.definitions.some((node) => node.names.includes("service")));
});

test("ambient declarations remain available to the selected Flow and its container", async (t) => {
  const root = await project(
    t,
    {
      "tsconfig.json": JSON.stringify({
        compilerOptions: { module: "nodenext", moduleResolution: "nodenext" },
        include: ["*.ts"],
      }),
      "globals.ts": "export {}; declare global { const settings: number; }",
      "app.ts":
        'import { defineApplication, runApplication, unit } from "@openknot-ts/wire"; import { expose } from "@openknot-ts/flow"; const endpoint = expose({}); const service = unit({ factory: () => settings }); runApplication(defineApplication({ inputs: [endpoint], modules: [service] }));',
    },
    ["wire", "flow"],
  );
  const indexed = targetIndex(await sourceFiles(root));
  assert.ok(indexed.openFiles.includes(join(root, "globals.ts")));
  const result = await structured(applicationGraph(root));
  assert.ok(result.descriptionGraph);
  assert.equal(result.applications[0]?.kind, "flow");
  assert.equal((await flowGraph(root)).containers.length, 1);
});

test("a startup is listed as a container while an unstarted definition is omitted", async (t) => {
  const root = await project(
    t,
    {
      "ports.ts": 'import { expose } from "@openknot-ts/flow";\nexport const endpoint = expose({});\n',
      "a-script/run.ts":
        'import { defineApplication, runApplication } from "@openknot-ts/wire";\nimport { endpoint } from "../ports.ts";\nconst application = defineApplication({ inputs: [endpoint] });\nawait runApplication(application);\n',
      "b-project/application.ts":
        'import { defineApplication } from "@openknot-ts/wire";\nimport { endpoint } from "../ports.ts";\nexport const application = defineApplication({ inputs: [endpoint] });\n',
    },
    ["wire", "flow"],
  );
  const result = await structured(applicationGraph(root));
  assert.equal(result.applications.length, 1);
  assert.equal(result.applications[0]?.kind, "flow");
  const { containers } = await flowGraph(root);
  assert.equal(containers.length, 1);
  assert.match(containers[0]!.id, /^static:app:a-script\/run\.ts:/);
  assert.equal(containers[0]!.name, "application · (module)");
  assert.deepEqual(containers[0]!.graph.problems, []);
});

test("automatic selection follows source order and an empty ID is missing", async (t) => {
  const root = await project(
    t,
    {
      "main.ts":
        'import { expose } from "@openknot-ts/flow";\nimport { provideFlow } from "@openknot-ts/flow/wire";\nexport const first = provideFlow([expose({})]);\nexport const second = provideFlow([expose({})]);',
    },
    ["wire", "flow"],
  );
  const result = await structured(applicationGraph(root));
  assert.equal(result.applications.length, 2);
  assert.equal(result.selectedApplicationId, result.applications[0]?.id);
  assert.equal(result.applications[0]?.line, 3);
  assert.ok(result.descriptionGraph);
  const empty = await structured(applicationGraph(root, ""));
  const missing = await structured(applicationGraph(root, "missing"));
  assert.deepEqual(empty, missing);
  assert.equal(empty.selectionMissing, true);
});

test("without applications the result is still valid structured content", async (t) => {
  const root = await project(t, { "readme.ts": "export const nothing = 1;\n" });
  const result = await applicationGraph(root);
  assert.deepEqual(graphSchema.parse(result.structuredContent), { applications: [] });
  assert.deepEqual(result.content, [{ type: "text", text: "No OpenKnot applications found." }]);
});

test("an application that depends only on the core package is described with the core package", async (t) => {
  const root = await project(
    t,
    {
      "core-app/application.ts": `import { defineApplication, runApplication } from "@openknot-ts/core";\nimport { expose } from "@openknot-ts/core/flow";\nconst endpoint = expose({});\nexport const application = defineApplication({ inputs: [endpoint] });\nrunApplication(application);`,
    },
    ["core"],
  );
  const result = await structured(applicationGraph(root));
  assert.ok(result.descriptionGraph);
  assert.equal((await flowGraph(root)).containers.length, 1);
});

test("an unstarted definition does not execute or create a target", async (t) => {
  const root = await project(t, {
    "application.ts": `import { defineApplication } from "@openknot-ts/wire";
import { writeFileSync } from "node:fs";
writeFileSync(new URL("./executed", import.meta.url), "executed");
${definition}`,
  });
  const { existsSync } = await import("node:fs");
  const result = await structured(applicationGraph(root));
  assert.equal(result.selectedApplicationId, undefined);
  assert.equal(result.applications.length, 0);
  assert.equal(existsSync(join(root, "executed")), false);
  const explicit = await structured(applicationGraph(root, "application.ts:application"));
  assert.equal(explicit.selectionMissing, true);
  assert.equal(existsSync(join(root, "executed")), false);
});

test("refresh re-reads source additions, removals and type-only dependency changes", async (t) => {
  const root = await project(
    t,
    {
      "api.ts": 'export { provideFlow as makeFlow } from "@openknot-ts/flow/wire";',
      "app.ts":
        'import { makeFlow } from "./api.js"; import { expose } from "@openknot-ts/flow"; const endpoint = expose({}); export const flow = makeFlow([endpoint]);',
    },
    ["wire", "flow"],
  );
  const initial = await structured(applicationGraph(root));
  assert.equal(initial.applications.length, 1);
  const id = initial.selectedApplicationId!;
  assert.ok(id);
  const graphNames = (data: typeof initial) =>
    (data.descriptionGraph as { definitions: { names: string[] }[] }).definitions.flatMap((node) => node.names);
  assert.ok(graphNames(initial).includes("endpoint"));
  const extra = join(root, "extra.ts");
  await writeFile(
    extra,
    'import { provideFlow } from "@openknot-ts/flow/wire"; import { expose } from "@openknot-ts/flow"; export const extraFlow = provideFlow([expose({})]);',
  );
  assert.equal((await structured(applicationGraph(root, id))).applications.length, 2);
  await rm(extra);
  assert.equal((await structured(applicationGraph(root, id))).applications.length, 1);
  await writeFile(join(root, "api.ts"), 'export type { provideFlow as makeFlow } from "@openknot-ts/flow/wire";');
  assert.equal((await structured(applicationGraph(root, id))).selectionMissing, true);
  await writeFile(join(root, "api.ts"), 'export { provideFlow as makeFlow } from "@openknot-ts/flow/wire";');
  await writeFile(
    join(root, "app.ts"),
    'import { makeFlow } from "./api.js"; import { expose } from "@openknot-ts/flow"; const replacement = expose({}); export const flow = makeFlow([replacement]);',
  );
  const refreshed = await structured(applicationGraph(root, id));
  assert.equal(refreshed.selectedApplicationId, id);
  assert.ok(graphNames(refreshed).includes("replacement"));
  assert.ok(!graphNames(refreshed).includes("endpoint"));
});

test("the source files of a Git checkout are the files that Git sees, and elsewhere the files of the directory", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "studio-git-files-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const git = (...args: string[]) => execFileSync("git", args, { cwd: root, stdio: "pipe" });
  const files = async () => (await sourceFiles(root)).map((file) => relative(root, file)).sort();
  await mkdir(join(root, "src"));
  for (const name of ["tracked.ts", "gone.ts", "ignored.ts", "src/untracked.ts"]) {
    await writeFile(join(root, name), "export {};\n");
  }
  assert.deepEqual(await files(), ["gone.ts", "ignored.ts", "src/untracked.ts", "tracked.ts"]);
  git("init", "--quiet");
  await writeFile(join(root, ".gitignore"), "ignored.ts\n");
  git("add", "tracked.ts", "gone.ts", ".gitignore");
  await unlink(join(root, "gone.ts"));
  // A tracked file that is gone, and a file that Git ignores, are not in a snapshot of the checkout.
  assert.deepEqual(await files(), ["src/untracked.ts", "tracked.ts"]);

  // A folder whose files are tracked may be a file now.
  await mkdir(join(root, "folder"));
  await writeFile(join(root, "folder", "file.ts"), "export {};\n");
  git("add", "folder/file.ts");
  await rm(join(root, "folder"), { recursive: true });
  await writeFile(join(root, "folder"), "");
  assert.deepEqual(await files(), ["src/untracked.ts", "tracked.ts"]);
});

test("only the packages of the checkout that can involve OpenKnot are scanned, in a Git checkout and in a plain folder", async (t) => {
  const manifest = (name: string, fields: Record<string, Record<string, string>> = {}) =>
    JSON.stringify({ name, type: "module", ...fields });
  const code = "export const value = 1;\n";
  const layout: Record<string, string> = {
    "package.json": manifest("workspace-root"),
    "packages/direct/package.json": manifest("@acme/direct", { dependencies: { "@openknot-ts/wire": "workspace:*" } }),
    "packages/direct/src/app.ts": code,
    // Through another package of the checkout that depends on OpenKnot, whatever kind of dependency it is.
    "packages/through/package.json": manifest("@acme/through", { devDependencies: { "@acme/direct": "workspace:*" } }),
    "packages/through/src/index.ts": code,
    "packages/further/package.json": manifest("@acme/further", {
      optionalDependencies: { "@acme/through": "workspace:*" },
    }),
    "packages/further/src/index.ts": code,
    "packages/peer/package.json": manifest("@acme/peer", { peerDependencies: { "@openknot-ts/flow": "^1" } }),
    "packages/peer/src/index.ts": code,
    // A package of OpenKnot is one that involves it.
    "packages/framework/package.json": manifest("@openknot-ts/wire"),
    "packages/framework/src/index.ts": code,
    "packages/unrelated/package.json": manifest("@acme/unrelated", { dependencies: { zod: "^4" } }),
    "packages/unrelated/src/big.ts": code.repeat(20_000),
    "packages/unrelated/src/other.ts": code,
    // Nor does a package that only another unrelated package depends on.
    "packages/user/package.json": manifest("@acme/user", { dependencies: { "@acme/unrelated": "workspace:*" } }),
    "packages/user/src/index.ts": code,
  };
  const scanned = [
    "packages/direct/src/app.ts",
    "packages/framework/src/index.ts",
    "packages/further/src/index.ts",
    "packages/peer/src/index.ts",
    "packages/through/src/index.ts",
  ];
  for (const checkout of [false, true]) {
    const root = await mkdtemp(join(tmpdir(), "studio-scope-"));
    t.after(() => rm(root, { recursive: true, force: true }));
    for (const [file, text] of Object.entries(layout)) {
      await mkdir(join(root, file, ".."), { recursive: true });
      await writeFile(join(root, file), text);
    }
    if (checkout) {
      execFileSync("git", ["init", "--quiet"], { cwd: root });
    }

    const files = (await sourceFiles(root)).map((file) => relative(root, file)).sort();
    assert.deepEqual(files, scanned, checkout ? "checkout" : "plain folder");

    // Nothing of the other packages is read by the analysis that the tool makes, and the files above are.
    const read = fs.readFileSync;
    const reads: string[] = [];
    fs.readFileSync = ((path: string, ...rest: unknown[]) => {
      reads.push(String(path));
      return (read as (...args: unknown[]) => unknown)(path, ...rest);
    }) as typeof fs.readFileSync;
    syncBuiltinESMExports();
    try {
      await applicationGraph(root);
    } finally {
      fs.readFileSync = read;
      syncBuiltinESMExports();
    }
    const readFiles = new Set(reads.map((path) => relative(root, path)));
    for (const file of scanned) {
      assert.ok(readFiles.has(file), `${file} was read`);
    }
    for (const file of [
      "packages/unrelated/src/big.ts",
      "packages/unrelated/src/other.ts",
      "packages/user/src/index.ts",
    ]) {
      assert.ok(!readFiles.has(file), `${file} was not read`);
    }
  }
});

/** The applications that the tool finds in a checkout of these files, by the file that each is in. */
async function applicationFiles(t: TestContext, files: Record<string, string>) {
  const root = await project(t, files, ["wire", "flow"]);
  return (await structured(applicationGraph(root))).applications.map((application) => application.file).sort();
}
const launch =
  'import { expose } from "@openknot-ts/flow";\nimport { provideFlow } from "@openknot-ts/flow/wire";\nexport const flow = provideFlow([expose({})]);\n';
const declares = (name: string, ...dependencies: string[]) =>
  JSON.stringify({ name, type: "module", dependencies: Object.fromEntries(dependencies.map((item) => [item, "*"])) });

test("a manifest above a file that declares OpenKnot puts the file in scope, whatever package is nearest to it", async (t) => {
  // The root declares it, and the package between the root and the file does not.
  assert.deepEqual(
    await applicationFiles(t, {
      "package.json": declares("mono", "@openknot-ts/wire"),
      "packages/api/package.json": '{"name":"@acme/api"}',
      "packages/api/src/main.ts": launch,
    }),
    ["packages/api/src/main.ts"],
  );
  // A manifest with only a `type`, below the package that declares it, is not a package that cuts the file out.
  assert.deepEqual(
    await applicationFiles(t, {
      "package.json": declares("mono"),
      "packages/api/package.json": declares("@acme/api", "@openknot-ts/wire"),
      "packages/api/src/esm/package.json": '{"type":"module"}',
      "packages/api/src/esm/main.ts": launch,
    }),
    ["packages/api/src/esm/main.ts"],
  );
  // Nor is a CommonJS one: the files of the package are all in scope.
  const root = await project(t, {
    "package.json": declares("mono"),
    "packages/api/package.json": declares("@acme/api", "@openknot-ts/wire"),
    "packages/api/src/cjs/package.json": '{"type":"commonjs"}',
    "packages/api/src/cjs/other.cts": launch,
  });
  assert.deepEqual(
    (await sourceFiles(root)).map((file) => relative(root, file)),
    ["packages/api/src/cjs/other.cts"],
  );
  // A package of the checkout with nothing to do with OpenKnot beside the application does not drop it.
  assert.deepEqual(
    await applicationFiles(t, {
      "package.json": declares("app", "@openknot-ts/wire"),
      "app.ts": launch,
      "tools/package.json": '{"name":"tools"}',
      "tools/script.ts": "export {};\n",
    }),
    ["app.ts"],
  );
});

test("a manifest that is no manifest above a file of the checkout is not read", async (t) => {
  const files = {
    "package.json": declares("app", "@openknot-ts/wire"),
    "app.ts": launch,
    // The package has no source file, and what it holds is not JSON.
    "packages/empty/package.json": "{ not json",
    "packages/empty/readme.md": "Nothing to analyse.\n",
    // A template that is no JSON until it is filled in, and a fixture of a test that is no JSON on purpose.
    "templates/starter/package.json": '{ "name": "{{name}}", {{#if x}}"private": true{{/if}} }',
    "app/test/fixtures/bad/package.json": "not json",
    "app/test/fixtures/bad/index.ts": "export {};\n",
  };
  assert.deepEqual(await applicationFiles(t, files), ["app.ts"]);
  // Above a file, a manifest that is not JSON is an error that names it.
  await assert.rejects(
    applicationFiles(t, { ...files, "packages/empty/main.ts": "export {};\n" }),
    /packages\/empty\/package\.json is not valid JSON/,
  );
});

test("a package is told by its name where several have it, and a manifest with no name declares OpenKnot but is depended on by no one", async (t) => {
  const code = "export {};\n";
  const scanned = async (layout: Record<string, string>) => {
    const root = await mkdtemp(join(tmpdir(), "studio-scope-names-"));
    t.after(() => rm(root, { recursive: true, force: true }));
    for (const [file, text] of Object.entries(layout)) {
      await mkdir(join(root, file, ".."), { recursive: true });
      await writeFile(join(root, file), text);
    }
    return (await sourceFiles(root)).map((file) => relative(root, file)).sort();
  };
  // Two packages are named alike, and only one declares OpenKnot: what depends on the name is in scope, whichever is first.
  for (const [first, second] of [
    ["a", "b"],
    ["b", "a"],
  ] as const) {
    assert.deepEqual(
      await scanned({
        [`packages/${first}/package.json`]: declares("@acme/lib", "@openknot-ts/flow"),
        [`packages/${first}/index.ts`]: code,
        [`packages/${second}/package.json`]: declares("@acme/lib"),
        [`packages/${second}/index.ts`]: code,
        "packages/user/package.json": declares("@acme/user", "@acme/lib"),
        "packages/user/index.ts": code,
        "packages/other/package.json": declares("@acme/other", "@acme/missing"),
        "packages/other/index.ts": code,
      }),
      [`packages/${first}/index.ts`, "packages/user/index.ts"],
    );
  }
  // A manifest with no name declares OpenKnot by what it depends on, and nothing can be said to depend on it.
  assert.deepEqual(
    await scanned({
      "packages/anonymous/package.json": JSON.stringify({ dependencies: { "@openknot-ts/wire": "*" } }),
      "packages/anonymous/index.ts": code,
      "packages/plain/package.json": JSON.stringify({ dependencies: { "": "*", undefined: "*" } }),
      "packages/plain/index.ts": code,
    }),
    ["packages/anonymous/index.ts"],
  );
});

/** The files in scope of a folder of a layout that is made in a new folder, with a Git checkout at its top or none. */
async function scopeOf(t: TestContext, layout: Record<string, string>, folder = ".", checkout = false) {
  const top = await mkdtemp(join(tmpdir(), "studio-scope-above-"));
  t.after(() => rm(top, { recursive: true, force: true }));
  for (const [file, text] of Object.entries(layout)) {
    await mkdir(join(top, file, ".."), { recursive: true });
    await writeFile(join(top, file), text.replaceAll("__TOP__", top));
  }
  if (checkout) {
    execFileSync("git", ["init", "--quiet"], { cwd: top });
  }
  const root = join(top, folder);
  return { root, files: (await sourceFiles(root)).map((file) => relative(root, file)).sort() };
}

test("the manifests above the folder where Studio runs count up to the top of the checkout, and in no folder that is not in one", async (t) => {
  const layout = {
    "package.json": declares("mono", "@openknot-ts/wire"),
    "packages/api/package.json": '{"name":"@acme/api"}',
    "packages/api/src/main.ts": launch,
  };
  // In a checkout the project is the checkout: its top declares OpenKnot for what is under it.
  for (const folder of [".", "packages/api", "packages/api/src"]) {
    assert.ok(
      (await scopeOf(t, layout, folder, true)).files.some((file) => file.endsWith("main.ts")),
      `${folder} in a checkout`,
    );
  }
  // Elsewhere the project is the folder: a manifest above it is of something else.
  assert.deepEqual((await scopeOf(t, layout, "packages/api")).files, []);
  assert.deepEqual((await scopeOf(t, layout, "packages/api/src")).files, ["main.ts"]);
  // The tool finds the application from the folder of the package, as it does from the top.
  const { root } = await scopeOf(t, layout, "packages/api", true);
  await mkdir(join(root, "node_modules/@openknot-ts"), { recursive: true });
  await symlink(packages.wire, join(root, "node_modules/@openknot-ts/wire"));
  await symlink(packages.flow, join(root, "node_modules/@openknot-ts/flow"));
  assert.equal((await structured(applicationGraph(root))).applications.length, 1);
});

/** A layout in a new folder with OpenKnot linked at its top, where the tool is asked for the applications of a folder. */
async function applicationsIn(
  t: TestContext,
  layout: Record<string, string>,
  folder: string,
  checkout = false,
  through = false,
) {
  const top = await mkdtemp(join(tmpdir(), "studio-scope-tool-"));
  t.after(() => rm(top, { recursive: true, force: true }));
  await mkdir(join(top, "node_modules/@openknot-ts"), { recursive: true });
  await symlink(packages.wire, join(top, "node_modules/@openknot-ts/wire"));
  await symlink(packages.flow, join(top, "node_modules/@openknot-ts/flow"));
  for (const [file, text] of Object.entries(layout)) {
    await mkdir(join(top, file, ".."), { recursive: true });
    if (text.startsWith("->")) {
      await symlink(join(top, text.slice(2)), join(top, file));
    } else {
      await writeFile(join(top, file), text);
    }
  }
  if (checkout) {
    execFileSync("git", ["init", "--quiet"], { cwd: top });
  }
  // The checkout may be reached through a link of its own.
  const entrance = through ? `${top}-link` : top;
  if (through) {
    await symlink(top, entrance);
    t.after(() => rm(entrance, { force: true }));
  }
  return (await structured(applicationGraph(join(entrance, folder)))).applications.length;
}

test("what is not the project does not decide what is read: a stray manifest, one that is not JSON, one that is a folder", async (t) => {
  // A scratch folder under a folder with the manifest of another project, which does not declare OpenKnot.
  assert.equal(await applicationsIn(t, { "package.json": '{"name":"home"}', "scratch/app.ts": launch }, "scratch"), 1);
  // An empty manifest, and a folder that is named as a manifest, above a project that declares OpenKnot.
  const project = {
    "proj/package.json": declares("proj", "@openknot-ts/wire"),
    "proj/app.ts": launch,
  };
  assert.equal(await applicationsIn(t, { "package.json": "", ...project }, "proj"), 1);
  assert.equal(await applicationsIn(t, { "package.json/x": "", ...project }, "proj"), 1);
});

test("a folder that is reached through a link is in the checkout that the folder is in", async (t) => {
  const layout = {
    "package.json": declares("mono", "@openknot-ts/wire"),
    "packages/api/package.json": '{"name":"@acme/api"}',
    "packages/api/src/main.ts": launch,
    "a/b/link": "->packages/api",
  };
  // The link is deeper than the folder that it leads to, and the top of the checkout is where the folder is.
  assert.equal(await applicationsIn(t, layout, "a/b/link", true), 1);
  assert.equal(await applicationsIn(t, layout, "packages/api", true), 1);
});

test("a package that a workspace path names is that package, from the folder of the manifest", async (t) => {
  const layout = {
    "package.json": '{"name":"mono"}',
    "packages/core/package.json": JSON.stringify({
      name: "@acme/core",
      type: "module",
      exports: "./src/index.ts",
      dependencies: { "@openknot-ts/flow": "*" },
    }),
    "packages/core/src/index.ts":
      'export { expose } from "@openknot-ts/flow";\nexport { provideFlow } from "@openknot-ts/flow/wire";\n',
    "packages/api/package.json": JSON.stringify({ name: "@acme/api", dependencies: { engine: "workspace:../core" } }),
    "packages/api/src/main.ts":
      'import { expose, provideFlow } from "engine"; export const flow = provideFlow([expose({})]);',
    "node_modules/engine": "->packages/core",
  };
  assert.equal(await applicationsIn(t, layout, ".", true), 1);
});

test("a workspace path that a manifest above the folder declares is found from a folder that is reached through a link", async (t) => {
  const manifestOf = (declared: boolean) =>
    JSON.stringify({
      name: "mono",
      ...(declared ? { dependencies: { "@acme/core": "workspace:./packages/core" } } : {}),
    });
  const layout = (declared: boolean) => ({
    "package.json": manifestOf(declared),
    "packages/core/package.json": packageManifest({ name: "@acme/core" }),
    "packages/core/index.ts": "export {};\n",
    "packages/api/package.json": '{"type":"module"}',
    "packages/api/src/main.ts": launch,
    pkgs: "->packages",
  });
  for (const [declared, expected] of [
    [true, 1],
    [false, 0],
  ] as const) {
    // Through a link inside the checkout, and through a link to the checkout (and not through any, as the control).
    assert.equal(await applicationsIn(t, layout(declared), "pkgs", true), expected, `pkgs ${declared}`);
    assert.equal(await applicationsIn(t, layout(declared), "packages", true), expected, `packages ${declared}`);
    assert.equal(await applicationsIn(t, layout(declared), "packages", true, true), expected, `link ${declared}`);
  }
});

test("a manifest above the top of the checkout does not count, and one that is not on a chain is not read", async (t) => {
  const outside = await mkdtemp(join(tmpdir(), "studio-scope-outside-"));
  t.after(() => rm(outside, { recursive: true, force: true }));
  // The folder above the checkout declares OpenKnot, and the checkout is in it: its files do not have it.
  await writeFile(join(outside, "package.json"), declares("outer", "@openknot-ts/wire"));
  const top = join(outside, "checkout");
  await mkdir(join(top, "packages/api/src"), { recursive: true });
  await writeFile(join(top, "package.json"), '{"name":"inner"}');
  await writeFile(join(top, "packages/api/src/main.ts"), launch);
  execFileSync("git", ["init", "--quiet"], { cwd: top });
  assert.deepEqual(await sourceFiles(join(top, "packages/api")), []);
  // A manifest beside the folder, and one under it that holds no source, are not read.
  await mkdir(join(top, "packages/beside"), { recursive: true });
  await writeFile(join(top, "packages/beside/package.json"), "{ not json");
  await writeFile(join(top, "package.json"), declares("inner", "@openknot-ts/wire"));
  assert.deepEqual(
    (await sourceFiles(join(top, "packages/api"))).map((file) => relative(top, file)),
    ["packages/api/src/main.ts"],
  );
  // One above the folder is on the chain of its files, and is an error that names it when it is not JSON.
  await writeFile(join(top, "packages/api/package.json"), "{ not json");
  await assert.rejects(sourceFiles(join(top, "packages/api")), /packages\/api\/package\.json is not valid JSON/);
});

test("a dependency is the package that its specifier names: npm: and workspace: aliases, scoped names included", async (t) => {
  const code = "export {};\n";
  const manifest = (name: string, dependencies: Record<string, string>) => JSON.stringify({ name, dependencies });
  const core = {
    "packages/core/package.json": declares("@acme/core", "@openknot-ts/wire"),
    "packages/core/index.ts": code,
    "packages/plain/package.json": declares("@acme/plain"),
    "packages/plain/index.ts": code,
    "packages/@acme/inner/package.json": declares("@acme/inner", "@openknot-ts/flow"),
    "packages/@acme/inner/index.ts": code,
    "packages/@acme/plain/package.json": declares("@acme/other"),
    "packages/@acme/plain/index.ts": code,
  };
  const scoped = async (dependencies: Record<string, string>) =>
    (
      await scopeOf(t, {
        ...core,
        "package.json": '{"name":"mono"}',
        "packages/user/package.json": manifest("@acme/user", dependencies),
        "packages/user/index.ts": code,
      })
    ).files.includes("packages/user/index.ts");
  // npm: names the package of the registry, whatever the key, and a version is optional.
  assert.equal(await scoped({ engine: "npm:@openknot-ts/wire@^1.2.3" }), true);
  assert.equal(await scoped({ engine: "npm:@openknot-ts/flow" }), true);
  assert.equal(await scoped({ flow: "npm:@openknot-ts/flow@*" }), true);
  assert.equal(await scoped({ engine: "npm:left-pad@1.0.0" }), false);
  assert.equal(await scoped({ engine: "npm:@acme/core@1" }), false);
  // A key that is of OpenKnot is not, when what it names is another package.
  assert.equal(await scoped({ "@openknot-ts/wire": "npm:left-pad@1" }), false);
  // workspace:name@range is the package of the checkout with the name, and any other range the package of the key.
  assert.equal(await scoped({ engine: "workspace:@acme/core@*" }), true);
  assert.equal(await scoped({ engine: "workspace:@acme/core@^1.0.0" }), true);
  assert.equal(await scoped({ "@acme/core": "workspace:*" }), true);
  assert.equal(await scoped({ "@acme/core": "workspace:^1" }), true);
  assert.equal(await scoped({ "@acme/core": "workspace:~" }), true);
  assert.equal(await scoped({ "@acme/plain": "workspace:*" }), false);
  assert.equal(await scoped({ engine: "workspace:@acme/plain@*" }), false);
  // The key is not the package that a workspace alias names.
  assert.equal(await scoped({ "@acme/core": "workspace:@acme/plain@*" }), false);
  assert.equal(await scoped({ engine: "workspace:@acme/missing@*" }), false);
  // An alias to a package of the checkout whose name has no scope, and a plain range, are told the same.
  assert.equal(await scoped({ "@acme/core": "^1.0.0" }), true);
  // workspace: and a path is the package in that folder, from the folder of the manifest, whatever the key is.
  assert.equal(await scoped({ engine: "workspace:../core" }), true);
  assert.equal(await scoped({ engine: "workspace:./../core" }), true);
  assert.equal(await scoped({ "@acme/plain": "workspace:../core" }), true);
  assert.equal(await scoped({ "@acme/core": "workspace:../plain" }), false);
  assert.equal(await scoped({ engine: "workspace:../@acme/inner" }), true);
  assert.equal(await scoped({ engine: "workspace:../missing" }), false);
  // An absolute path is not one that pnpm reads in its local resolver: the package is the one of the key.
  assert.equal(await scoped({ engine: "workspace:__TOP__/packages/core" }), false);
  assert.equal(await scoped({ "@acme/core": "workspace:__TOP__/packages/plain" }), true);
  // A path is not a name: an `@` in it is a part of the folder.
  assert.equal(await scoped({ engine: "workspace:../@acme/plain" }), false);
});

test("a Git checkout that Git cannot read is an error, not a directory to walk", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "studio-git-corrupt-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  execFileSync("git", ["init", "--quiet"], { cwd: root });
  await writeFile(join(root, ".gitignore"), "gen/\n");
  await mkdir(join(root, "gen"));
  await writeFile(join(root, "gen/g.ts"), "export {};\n");
  await writeFile(join(root, "kept.ts"), "export {};\n");
  await writeFile(join(root, ".git/index"), "garbage");
  await assert.rejects(sourceFiles(root), /index file smaller than expected/);
});

test("a directory that cannot be read is an error, in a Git checkout as in a plain folder", async (t) => {
  for (const checkout of [false, true]) {
    const root = await mkdtemp(join(tmpdir(), "studio-unreadable-"));
    t.after(async () => {
      await chmod(join(root, "closed"), 0o755);
      await rm(root, { recursive: true, force: true });
    });
    await mkdir(join(root, "closed"));
    await writeFile(join(root, "closed/a.ts"), "export {};\n");
    await writeFile(join(root, "open.ts"), "export {};\n");
    if (checkout) {
      execFileSync("git", ["init", "--quiet"], { cwd: root });
      execFileSync("git", ["add", "."], { cwd: root });
    }
    await chmod(join(root, "closed"), 0);
    await assert.rejects(sourceFiles(root), /EACCES/, checkout ? "checkout" : "plain folder");
  }
});

test("a manifest that cannot be read is an error that names it, and no manifest is no package", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "studio-manifest-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(join(root, "main.ts"), "export {};\n");
  await writeFile(join(root, "package.json"), '{ "name": ');
  await assert.rejects(applicationGraph(root), /package\.json/);
  await writeFile(join(root, "package.json"), "[]");
  await assert.rejects(applicationGraph(root), /package\.json/);
  // No manifest is no package; the workspace is read as it is.
  await rm(join(root, "package.json"));
  await applicationGraph(root);
});

test("catalogue lists Flow and Behavior targets without App, and Behavior has no containers", async (t) => {
  const root = await project(
    t,
    {
      "packages/domain/package.json": packageManifest({ name: "@acme/domain", type: "module" }),
      "packages/domain/src/ops.ts":
        'import { model, operation } from "@openknot-ts/behavior";\nexport const Role = model()({});\nexport const createRole = operation({ models: { Role }, run() {} });\n',
      "packages/flow/package.json": packageManifest({ name: "@acme/flow", type: "module" }),
      "packages/flow/src/index.ts": `import { command, expose } from "@openknot-ts/flow";
import { provideFlow } from "@openknot-ts/flow/wire";
import { createRole } from "../../domain/src/ops.ts";
export const createHandler = command()({ requirements: { createRole }, run() {} });
export const createExposure = expose({ handler: createHandler });
export const roleFlow = provideFlow([createExposure]);`,
      "packages/app/package.json": packageManifest({ name: "@acme/app", type: "module" }),
      "packages/app/src/main.ts": `import { defineApplication, runApplication } from "@openknot-ts/wire";
import { roleFlow } from "../../flow/src/index.ts";
const server = defineApplication({ modules: [roleFlow] });
runApplication(server);`,
    },
    ["wire", "flow", "behavior"],
  );
  const first = await structured(applicationGraph(root));
  assert.deepEqual(
    first.applications.map(({ kind, name }) => [kind, name]),
    [
      ["flow", "flow"],
      ["behavior", "domain"],
    ],
  );
  assert.equal(first.selectedApplicationId, first.applications[0]!.id);
  const { containers: listedContainers } = await flowGraph(root, first.applications[0]!.id);
  assert.equal(listedContainers.length, 1);
  const container = listedContainers[0]!;
  assert.equal(container.name, "server · (module)");
  assert.equal(container.file, "packages/app/src/main.ts");
  assert.equal(container.line, 4);
  assert.equal(container.launch.name, "server · (module)");
  assert.equal(container.ambiguous, undefined);
  assert.ok(container.graph.app);
  // Top-level App selection is rejected.
  const rejected = await structured(applicationGraph(root, container.id));
  assert.equal(rejected.selectionMissing, true);
  // A Behavior target lists no containers.
  const behaviorResult = await structured(applicationGraph(root, first.applications[1]!.id));
  assert.equal(behaviorResult.kind, "behavior");
  assert.deepEqual((await flowGraph(root, first.applications[1]!.id)).containers, []);
});

test("a Flow activated by two launches lists both containers with their own inputs and plugs, and omits non-activating launches", async (t) => {
  const root = await project(
    t,
    {
      "packages/flow/package.json": packageManifest({ name: "@acme/flow", type: "module" }),
      "packages/flow/src/index.ts": `import { command, expose, publisher } from "@openknot-ts/flow";
import { provideFlow } from "@openknot-ts/flow/wire";
export const events = publisher<string>();
const createHandler = command()({ requirements: { events }, run() {} });
const readHandler = command()({ run() {} });
export const createEp = expose({ handler: createHandler });
export const readEp = expose({ handler: readHandler });
export const roleFlow = provideFlow([createEp, readEp]);`,
      "packages/other/package.json": packageManifest({ name: "@acme/other", type: "module" }),
      "packages/other/src/index.ts": `import { expose } from "@openknot-ts/flow";
import { provideFlow } from "@openknot-ts/flow/wire";
export const healthEp = expose({});
export const healthFlow = provideFlow([healthEp]);`,
      "packages/http-app/package.json": packageManifest({ name: "@acme/http-app", type: "module" }),
      "packages/http-app/src/main.ts": `import { defineApplication, plug, providePlugs, runApplication } from "@openknot-ts/wire";
import { createEp, events, roleFlow } from "../../flow/src/index.ts";
const httpPlug = plug({ port: events, bind: () => () => {} });
const httpApp = defineApplication({ modules: [roleFlow.includeOnly([createEp]), providePlugs([httpPlug])] });
runApplication(httpApp);`,
      "packages/worker-app/package.json": packageManifest({ name: "@acme/worker-app", type: "module" }),
      "packages/worker-app/src/main.ts": `import { defineApplication, plug, providePlugs, runApplication } from "@openknot-ts/wire";
import { readEp, roleFlow } from "../../flow/src/index.ts";
const workerPlug = plug({ port: readEp, bind: () => ({}) });
const workerApp = defineApplication({ modules: [roleFlow.includeOnly([readEp]), providePlugs([workerPlug])] });
runApplication(workerApp);`,
      "packages/importer-app/package.json": packageManifest({ name: "@acme/importer-app", type: "module" }),
      "packages/importer-app/src/main.ts": `import { defineApplication, runApplication } from "@openknot-ts/wire";
import { roleFlow } from "../../flow/src/index.ts";
import { healthFlow } from "../../other/src/index.ts";
void roleFlow;
const unrelatedApp = defineApplication({ modules: [healthFlow] });
runApplication(unrelatedApp);`,
    },
    ["wire", "flow"],
  );
  const listed = await structured(applicationGraph(root));
  const roleTarget = listed.applications.find((target) => declarationOf(target) === "roleFlow")!;
  const healthTarget = listed.applications.find((target) => declarationOf(target) === "healthFlow")!;
  assert.ok(roleTarget && healthTarget);

  const roleGraph = await flowGraph(root, roleTarget.id);
  assert.deepEqual(
    roleGraph.containers.map(({ name, file, ambiguous }) => ({ name, file, ambiguous })),
    [
      { name: "httpApp · (module)", file: "packages/http-app/src/main.ts", ambiguous: undefined },
      { name: "workerApp · (module)", file: "packages/worker-app/src/main.ts", ambiguous: undefined },
    ],
  );
  const [httpContainer, workerContainer] = roleGraph.containers;
  const activeInputs = (container: ContainerGraph) =>
    (container.graph.inputs ?? []).map((id) => nodeName(container.graph.definitions.find((node) => node.id === id)!));
  assert.deepEqual(activeInputs(httpContainer!), ["createEp"]);
  assert.deepEqual(activeInputs(workerContainer!), ["readEp"]);
  assert.ok(httpContainer!.graph.definitions.some((node) => node.kind === "plug" && node.names.includes("httpPlug")));
  assert.ok(
    !httpContainer!.graph.definitions.some((node) => node.kind === "plug" && node.names.includes("workerPlug")),
  );
  assert.ok(
    workerContainer!.graph.definitions.some((node) => node.kind === "plug" && node.names.includes("workerPlug")),
  );
  assert.ok(
    !workerContainer!.graph.definitions.some((node) => node.kind === "plug" && node.names.includes("httpPlug")),
  );

  const healthGraph = await flowGraph(root, healthTarget.id);
  assert.deepEqual(
    healthGraph.containers.map(({ name }) => name),
    ["unrelatedApp · (module)"],
  );
});

test("a launch whose Flow selection cannot be decided is listed with ambiguous, while one that wires nothing of the Flow or cannot be followed is not listed", async (t) => {
  const root = await project(
    t,
    {
      "flow.ts": `import { expose } from "@openknot-ts/flow";
import { provideFlow } from "@openknot-ts/flow/wire";
export const ep = expose({});
export const mainFlow = provideFlow([ep]);`,
      "dynamic-when.ts": `import { defineApplication, runApplication } from "@openknot-ts/wire";
import { mainFlow } from "./flow.ts";
declare const enabled: boolean;
const dynamicWhenApp = defineApplication({ modules: [mainFlow.when(enabled)] });
runApplication(dynamicWhenApp);`,
      "wrapper.ts": `import { defineApplication, runApplication } from "@openknot-ts/wire";
import { mainFlow } from "./flow.ts";
declare function wrap<T>(value: T): T;
const wrappedApp = defineApplication({ modules: [wrap(mainFlow)] });
runApplication(wrappedApp);`,
      "factory.ts": `import { defineApplication, runApplication } from "@openknot-ts/wire";
import { mainFlow } from "./flow.ts";
declare const flag: boolean;
function buildApp(on: boolean) {
  if (on) return defineApplication({ modules: [mainFlow] });
  return defineApplication({ modules: [] });
}
const factoryApp = buildApp(flag);
runApplication(factoryApp);`,
      "disabled.ts": `import { defineApplication, runApplication } from "@openknot-ts/wire";
import { mainFlow } from "./flow.ts";
const disabledApp = defineApplication({ modules: [mainFlow.when(false)] });
runApplication(disabledApp);`,
      "unrelated-dynamic.ts": `import { defineApplication, runApplication } from "@openknot-ts/wire";
import { mainFlow } from "./flow.ts";
void mainFlow;
declare const externalModules: readonly unknown[];
const unrelatedDynamicApp = defineApplication({ modules: externalModules });
runApplication(unrelatedDynamicApp);`,
    },
    ["wire", "flow"],
  );
  const byName = new Map((await flowGraph(root)).containers.map((container) => [container.name, container]));
  // A call that the analysis cannot follow (`wrap(mainFlow)`, and `buildApp(flag)` with two returns) puts no node in the launch,
  // and a list of modules that is not known names none of the Flow's.
  assert.deepEqual([...byName.keys()], ["dynamicWhenApp · (module)"]);
  assert.equal(byName.get("dynamicWhenApp · (module)")?.ambiguous, true);
});

test("a package that is a Flow lists the launches that wire any of its roots, a Behavior root among them", async (t) => {
  const root = await project(
    t,
    {
      "packages/mixed/package.json": packageManifest({ name: "@acme/mixed", type: "module" }),
      "packages/mixed/src/index.ts": `import { expose } from "@openknot-ts/flow";
import { operation } from "@openknot-ts/behavior";
export const sharedOp = operation({});
export const mixedEp = expose({});`,
      "packages/other/package.json": packageManifest({ name: "@acme/other", type: "module" }),
      "packages/other/src/index.ts": `import { command, expose } from "@openknot-ts/flow";
import { sharedOp } from "../../mixed/src/index.ts";
export const otherEp = expose({ handler: command()({ requirements: { sharedOp }, run() {} }) });`,
      "packages/launch/package.json": packageManifest({ name: "@acme/launch", type: "module" }),
      "packages/launch/src/mixed.ts": `import { defineApplication, runApplication } from "@openknot-ts/wire";
import { mixedEp } from "../../mixed/src/index.ts";
const mixedApp = defineApplication({ inputs: [mixedEp] });
runApplication(mixedApp);`,
      "packages/launch/src/other.ts": `import { defineApplication, runApplication } from "@openknot-ts/wire";
import { otherEp } from "../../other/src/index.ts";
const otherApp = defineApplication({ inputs: [otherEp] });
runApplication(otherApp);`,
    },
    ["wire", "flow", "behavior"],
  );
  const listed = await structured(applicationGraph(root));
  const mixedTarget = listed.applications.find(({ name }) => name === "mixed")!;
  const otherTarget = listed.applications.find(({ name }) => name === "other")!;
  assert.ok(mixedTarget && otherTarget);
  const mixedGraph = await flowGraph(root, mixedTarget.id);
  assert.deepEqual(
    mixedGraph.containers.map(({ name }) => name),
    ["mixedApp · (module)", "otherApp · (module)"],
  );
  const otherGraph = await flowGraph(root, otherTarget.id);
  assert.deepEqual(
    otherGraph.containers.map(({ name }) => name),
    ["otherApp · (module)"],
  );
});

const mainFlowSource = {
  "flow.ts": `import { expose } from "@openknot-ts/flow";
import { provideFlow } from "@openknot-ts/flow/wire";
export const ep = expose({});
export const mainFlow = provideFlow([ep]);`,
};

/** The containers that the Flow of a project has, by the declaration of the Flow. */
async function containersOf(root: string, flow: string) {
  const listed = await structured(applicationGraph(root));
  const target = listed.applications.find((target) => declarationOf(target) === flow)!;
  assert.ok(target);
  return (await flowGraph(root, target.id)).containers ?? [];
}

test("a launch that gives the Flow's node as an input is a container of the Flow, which the launch reaches", async (t) => {
  const root = await project(
    t,
    {
      ...mainFlowSource,
      "input.ts": `import { defineApplication, runApplication } from "@openknot-ts/wire";
import { ep } from "./flow.ts";
runApplication(defineApplication({ inputs: [ep] }));`,
    },
    ["wire", "flow"],
  );
  const containers = await containersOf(root, "mainFlow");
  assert.deepEqual(
    containers.map(({ file, ambiguous }) => ({ file, ambiguous })),
    [{ file: "input.ts", ambiguous: undefined }],
  );
  const { graph } = containers[0]!;
  assert.deepEqual(
    (graph.inputs ?? []).map((id) => nodeName(graph.definitions.find((node) => node.id === id)!)),
    ["ep"],
  );
  assert.ok(!graph.unused?.includes(graph.inputs![0]!));
});

test("a launch whose list of Flow nodes is not known is an ambiguous container of the Flow", async (t) => {
  const root = await project(
    t,
    {
      ...mainFlowSource,
      "list.ts": `import { defineApplication, runApplication } from "@openknot-ts/wire";
import { mainFlow } from "./flow.ts";
declare const list: readonly any[];
runApplication(defineApplication({ modules: [mainFlow.includeOnly(list)] }));`,
    },
    ["wire", "flow"],
  );
  const containers = await containersOf(root, "mainFlow");
  assert.deepEqual(
    containers.map(({ file, ambiguous }) => ({ file, ambiguous })),
    [{ file: "list.ts", ambiguous: true }],
  );
});

test("a launch that may not run or that another launch repeats is a container by what it wires, and one that excludes by a list that is not known is ambiguous", async (t) => {
  const root = await project(
    t,
    {
      ...mainFlowSource,
      "conditional.ts": `import { defineApplication, runApplication } from "@openknot-ts/wire";
import { ep } from "./flow.ts";
declare const flag: boolean;
const conditionalApp = defineApplication({ inputs: [ep] });
if (flag) runApplication(conditionalApp);`,
      "exclude.ts": `import { defineApplication, runApplication } from "@openknot-ts/wire";
import { mainFlow } from "./flow.ts";
declare const list: readonly any[];
const excludeApp = defineApplication({ modules: [mainFlow.exclude(list)] });
runApplication(excludeApp);`,
      "twin.ts": `import { defineApplication, runApplication } from "@openknot-ts/wire";
import { ep } from "./flow.ts";
const twinApp = defineApplication({ inputs: [ep] });
runApplication(twinApp);
runApplication(twinApp);`,
      "exact.ts": `import { defineApplication, runApplication } from "@openknot-ts/wire";
import { ep } from "./flow.ts";
const exactApp = defineApplication({ inputs: [ep] });
runApplication(exactApp);`,
    },
    ["wire", "flow"],
  );
  const containers = await containersOf(root, "mainFlow");
  assert.deepEqual(
    containers.map(({ name, ambiguous }) => [name, ambiguous]),
    [
      ["conditionalApp · (module)", undefined],
      ["exactApp · (module)", undefined],
      ["excludeApp · (module)", true],
      ["twinApp · (module)", undefined],
      ["twinApp · (module) #2", undefined],
    ],
  );
  // What the launch may not do is a problem of its own graph, not of what it wires.
  const { problems } = containers[0]!.graph;
  const uncertain = problems.find(({ message }) => message === texts.analysis.controlFlow);
  assert.deepEqual(uncertain?.source, { file: join(root, containers[0]!.file), line: containers[0]!.line });
});

test("a launch that has the Flow's package and wires none of its nodes is not a container of the Flow", async (t) => {
  const root = await project(
    t,
    {
      "packages/flow/package.json": packageManifest({ name: "@acme/flow", type: "module" }),
      "packages/flow/src/index.ts": `import { expose } from "@openknot-ts/flow";
import { provideFlow } from "@openknot-ts/flow/wire";
export const ep = expose({});
export const mainFlow = provideFlow([ep]);`,
      "packages/other/package.json": packageManifest({ name: "@acme/other", type: "module" }),
      "packages/other/src/index.ts": `import { expose } from "@openknot-ts/flow";
export const otherEp = expose({});`,
      "packages/launch/package.json": packageUsing("@acme/launch", "@acme/flow", "@acme/other"),
      "packages/launch/src/main.ts": `import { defineApplication, runApplication } from "@openknot-ts/wire";
import { mainFlow } from "../../flow/src/index.ts";
import { otherEp } from "../../other/src/index.ts";
void mainFlow;
runApplication(defineApplication({ inputs: [otherEp] }));`,
    },
    ["wire", "flow"],
  );
  assert.deepEqual(await containersOf(root, "mainFlow"), []);
});

test("two Flows of one package each list only the launches that wire their own nodes", async (t) => {
  const flowSource = (name: string) => `import { expose } from "@openknot-ts/flow";
import { provideFlow } from "@openknot-ts/flow/wire";
export const ${name}Ep = expose({});
export const ${name}Flow = provideFlow([${name}Ep]);`;
  const launchSource = (name: string) => `import { defineApplication, runApplication } from "@openknot-ts/wire";
import { ${name}Flow } from "./${name}.ts";
const ${name}App = defineApplication({ modules: [${name}Flow] });
runApplication(${name}App);`;
  const root = await project(
    t,
    {
      "first.ts": flowSource("first"),
      "second.ts": flowSource("second"),
      "run-first.ts": launchSource("first"),
      "run-second.ts": launchSource("second"),
    },
    ["wire", "flow"],
  );
  assert.deepEqual(
    (await containersOf(root, "firstFlow")).map(({ name }) => name),
    ["firstApp · (module)"],
  );
  assert.deepEqual(
    (await containersOf(root, "secondFlow")).map(({ name }) => name),
    ["secondApp · (module)"],
  );
});

test("Flows that share what they depend on each list only their own launch, and a Flow composed of another package's roots lists the launch of those", async (t) => {
  const flow = (name: string) => `import { command, expose } from "@openknot-ts/flow";
import { shared } from "../shared/index.ts";
export const ${name}Ep = expose({ handler: command()({ requirements: { shared }, run() {} }) });`;
  const launch = (name: string) => `import { defineApplication, runApplication } from "@openknot-ts/wire";
import { ${name}Ep } from "../${name}/index.ts";
const ${name}App = defineApplication({ inputs: [${name}Ep] });
runApplication(${name}App);`;
  const root = await project(
    t,
    {
      "shared/package.json": packageManifest({ name: "@acme/shared", type: "module" }),
      "shared/index.ts": `import { operation } from "@openknot-ts/behavior";
export const shared = operation({ run() {} });`,
      "first/package.json": packageUsing("@acme/first", "@acme/shared"),
      "first/index.ts": flow("first"),
      "second/package.json": packageUsing("@acme/second", "@acme/shared"),
      "second/index.ts": flow("second"),
      "composed/package.json": packageUsing("@acme/composed", "@acme/first"),
      "composed/index.ts": `import { provideFlow } from "@openknot-ts/flow/wire";
import { firstEp } from "../first/index.ts";
export const composedFlow = provideFlow([firstEp]);`,
      "launch/package.json": packageUsing("@acme/launch", "@acme/first", "@acme/second"),
      "launch/first.ts": launch("first"),
      "launch/second.ts": launch("second"),
    },
    ["wire", "flow", "behavior"],
  );
  const { applications } = await structured(applicationGraph(root));
  const listed: Record<string, string[]> = {};
  for (const { id, name, kind } of applications) {
    if (kind === "flow") {
      listed[name] = (await flowGraph(root, id)).containers.map((container) => container.name);
    }
  }
  assert.deepEqual(listed, {
    composed: ["firstApp · (module)"],
    first: ["firstApp · (module)"],
    second: ["secondApp · (module)"],
  });
});

test("the nodes of a selection that cannot be decided are the unresolved ones of the graph, which nothing wires, and a launch that does not name the Flow's nodes in one is not its container", async (t) => {
  const root = await project(
    t,
    {
      ...mainFlowSource,
      "other.ts": `import { expose } from "@openknot-ts/flow";
import { provideFlow } from "@openknot-ts/flow/wire";
export const otherEp = expose({});
export const otherFlow = provideFlow([otherEp]);`,
      "list.ts": `import { defineApplication, runApplication } from "@openknot-ts/wire";
import { otherFlow } from "./other.ts";
declare const list: readonly any[];
const listApp = defineApplication({ modules: [otherFlow.includeOnly(list)] });
runApplication(listApp);`,
    },
    ["wire", "flow"],
  );
  const [other] = await containersOf(root, "otherFlow");
  assert.equal(other?.name, "listApp · (module)");
  assert.equal(other?.ambiguous, true);
  const { graph } = other!;
  const named = (ids: number[] = []) =>
    ids.map((id) => nodeName(graph.definitions.find((node) => node.id === id)!)).sort();
  assert.deepEqual(named(graph.unresolved), ["otherEp"]);
  assert.ok(graph.unresolved!.every((id) => graph.unused!.includes(id)));
  assert.deepEqual(await containersOf(root, "mainFlow"), []);
});

const otherFlowSource = `import { command, expose } from "@openknot-ts/flow";
import { provideFlow } from "@openknot-ts/flow/wire";
const dyn = command()({ get requirements() { return JSON.parse("{}"); }, run() {} });
export const oep = expose({ handler: dyn });
export const otherFlow = provideFlow([oep]);`;

test("a selection that excludes a Flow is decided whatever one of that Flow's nodes cannot resolve, and the problem stays in the graph", async (t) => {
  const root = await project(
    t,
    {
      "a/flow.ts": `import { expose } from "@openknot-ts/flow";
import { provideFlow } from "@openknot-ts/flow/wire";
export const ep = expose({});
export const mainFlow = provideFlow([ep]);`,
      "b/flow.ts": otherFlowSource,
      "launch.ts": `import { defineApplication, runApplication } from "@openknot-ts/wire";
import { mainFlow } from "./a/flow.ts";
import { otherFlow } from "./b/flow.ts";
runApplication(defineApplication({ modules: [mainFlow.exclude([otherFlow])] }));`,
      "direct.ts": `import { defineApplication, runApplication } from "@openknot-ts/wire";
import { otherFlow } from "./b/flow.ts";
runApplication(defineApplication({ modules: [otherFlow] }));`,
    },
    ["wire", "flow"],
  );
  const containers = await containersOf(root, "mainFlow");
  assert.deepEqual(
    containers.map(({ file, ambiguous }) => ({ file, ambiguous })),
    [{ file: "launch.ts", ambiguous: undefined }],
  );
  const { graph } = containers[0]!;
  assert.equal(graph.unresolved, undefined);
  assert.deepEqual(
    graph.definitions.filter(({ id }) => !graph.unused?.includes(id)).flatMap((node) => node.names),
    ["ep"],
  );
  const direct = (await containersOf(root, "otherFlow")).find(({ file }) => file === "direct.ts")!;
  assert.ok(direct.graph.problems.length > 0);
  for (const problem of direct.graph.problems) {
    assert.ok(
      graph.problems.some((one) => isDeepStrictEqual(one, problem)),
      problem.message,
    );
  }
});

test("a selection that is nested in an exclude list does not undecide the outer one, and the ids that it frees are not unresolved", async (t) => {
  const root = await project(
    t,
    {
      "a/flow.ts": `import { expose } from "@openknot-ts/flow";
import { provideFlow } from "@openknot-ts/flow/wire";
export const ep = expose({});
export const mainFlow = provideFlow([ep]);`,
      "b/flow.ts": otherFlowSource,
      "c/flow.ts": `import { expose } from "@openknot-ts/flow";
import { provideFlow } from "@openknot-ts/flow/wire";
export const tep = expose({});
export const thirdFlow = provideFlow([tep]);`,
      "launch.ts": `import { defineApplication, runApplication } from "@openknot-ts/wire";
import { mainFlow } from "./a/flow.ts";
import { otherFlow } from "./b/flow.ts";
import { thirdFlow } from "./c/flow.ts";
declare const flag: boolean;
runApplication(defineApplication({ modules: [mainFlow.exclude([otherFlow.when(flag)]), thirdFlow] }));`,
    },
    ["wire", "flow"],
  );
  for (const flow of ["mainFlow", "thirdFlow"]) {
    const containers = await containersOf(root, flow);
    assert.deepEqual(
      containers.map(({ file, ambiguous }) => ({ file, ambiguous })),
      [{ file: "launch.ts", ambiguous: undefined }],
      flow,
    );
    assert.equal(containers[0]!.graph.unresolved, undefined, flow);
  }
});

const rejectedFlowSource = `import { expose } from "@openknot-ts/flow";
import { provideFlow } from "@openknot-ts/flow/wire";
export const one = expose({});
export const foreign = expose({});
export const oneFlow = provideFlow([one]);
export const foreignFlow = provideFlow([foreign]);`;
const rejectedLaunchSource = `import { defineApplication, runApplication } from "@openknot-ts/wire";
import { foreign, one, oneFlow } from "./flow.ts";
runApplication(defineApplication({ modules: [oneFlow.includeOnly([one, foreign])] }));`;

test("an includeOnly that lists a node outside its module is an ambiguous container, and the nodes that are unresolved are the module's", async (t) => {
  const root = await project(t, { "flow.ts": rejectedFlowSource, "launch.ts": rejectedLaunchSource }, ["wire", "flow"]);
  const [container] = await containersOf(root, "oneFlow");
  assert.equal(container?.ambiguous, true);
  const { graph } = container!;
  assert.deepEqual(
    graph.definitions.filter(({ id }) => graph.unresolved?.includes(id)).flatMap((node) => node.names),
    ["one"],
  );
});

test("the Flow of a node that a rejected includeOnly lists is its own target, which the launch does not list, and the node is unused and not unresolved", async (t) => {
  const root = await project(t, { "flow.ts": rejectedFlowSource, "launch.ts": rejectedLaunchSource }, ["wire", "flow"]);
  assert.deepEqual(await containersOf(root, "foreignFlow"), []);
  const [container] = await containersOf(root, "oneFlow");
  const { graph } = container!;
  const foreign = graph.definitions.find((node) => node.names.includes("foreign"))!;
  assert.ok(graph.unused?.includes(foreign.id));
  assert.ok(!graph.unresolved?.includes(foreign.id));
});

test("an includeOnly of a node that has an unresolved property of its own is decided, and its launch is an exact container", async (t) => {
  const root = await project(
    t,
    {
      "flow.ts": `import { command, expose } from "@openknot-ts/flow";
import { provideFlow } from "@openknot-ts/flow/wire";
const dyn = command()({ get requirements() { return JSON.parse("{}"); }, run() {} });
export const oep = expose({ handler: dyn });
export const other = expose({});
export const mainFlow = provideFlow([oep, other]);`,
      "launch.ts": `import { defineApplication, runApplication } from "@openknot-ts/wire";
import { mainFlow, oep } from "./flow.ts";
runApplication(defineApplication({ modules: [mainFlow.includeOnly([oep])] }));`,
    },
    ["wire", "flow"],
  );
  const containers = await containersOf(root, "mainFlow");
  assert.deepEqual(
    containers.map(({ file, ambiguous }) => ({ file, ambiguous })),
    [{ file: "launch.ts", ambiguous: undefined }],
  );
  assert.equal(containers[0]!.graph.unresolved, undefined);
});

test("the ids that an undecided selection frees are not unresolved when another node takes them", async (t) => {
  const root = await project(
    t,
    {
      "a/flow.ts": `import { expose } from "@openknot-ts/flow";
import { provideFlow } from "@openknot-ts/flow/wire";
export const ep = expose({});
export const mainFlow = provideFlow([ep]);`,
      "b/flow.ts": otherFlowSource,
      "c/flow.ts": `import { expose } from "@openknot-ts/flow";
import { provideFlow } from "@openknot-ts/flow/wire";
export const tep = expose({});
export const thirdFlow = provideFlow([tep]);`,
      "launch.ts": `import { defineApplication, runApplication } from "@openknot-ts/wire";
import { mainFlow } from "./a/flow.ts";
import { otherFlow } from "./b/flow.ts";
import { thirdFlow } from "./c/flow.ts";
declare const flag: boolean;
declare const list: readonly any[];
runApplication(defineApplication({ modules: [mainFlow.exclude([otherFlow.when(flag), ...list]), thirdFlow] }));`,
    },
    ["wire", "flow"],
  );
  const [main] = await containersOf(root, "mainFlow");
  assert.equal(main?.ambiguous, true);
  const [third] = await containersOf(root, "thirdFlow");
  assert.equal(third?.ambiguous, undefined);
  const { graph } = third!;
  assert.deepEqual(
    graph.definitions.filter(({ id }) => graph.unresolved?.includes(id)).flatMap((node) => node.names),
    ["ep"],
  );
});

test("a selection is a target and, for a Flow, one of its containers: a launch beside it, or any other key, is refused", () => {
  const flow = { applicationId: "static:flow:a.ts:f:1" };
  assert.deepEqual(selectionSchema.parse(flow), flow);
  assert.deepEqual(selectionSchema.parse({ ...flow, container: "static:app:a.ts:x:hash:1" }), {
    ...flow,
    container: "static:app:a.ts:x:hash:1",
  });
  const launch = { file: "a.ts", anchor: "x", name: "app", text: "hash" };
  assert.equal(selectionSchema.safeParse({ ...flow, launch }).success, false);
  assert.equal(selectionSchema.safeParse({ ...flow, label: "a Flow" }).success, false);
});

test("a launch added above another does not change which container a stored selection names, and twins are told apart by their rank", async (t) => {
  const launches = (list: string) => `import { defineApplication, runApplication } from "@openknot-ts/wire";
import { ep } from "./flow.ts";
${list}`;
  const own = (name: string) => `const ${name} = defineApplication({ inputs: [ep] });\nrunApplication(${name});\n`;
  const before = await project(t, { ...mainFlowSource, "launch.ts": launches(own("users")) }, ["wire", "flow"]);
  const [users] = await containersOf(before, "mainFlow");
  assert.ok(users);
  const { applications } = (await applicationGraph(before)).structuredContent;
  const stored = {
    applicationId: applications.find((target) => declarationOf(target) === "mainFlow")!.id,
    container: users.id,
  };

  // Two launches are added above it, which would have moved it from the first place to the third.
  const after = await project(
    t,
    { ...mainFlowSource, "launch.ts": launches(`${own("audit")}${own("billing")}${own("users")}`) },
    ["wire", "flow"],
  );
  const named = await inspectSelection(after, stored);
  assert.deepEqual(named.graph.app?.names, ["users · (module)"]);
  assert.deepEqual(
    (await containersOf(after, "mainFlow")).map(({ name }) => name),
    ["audit · (module)", "billing · (module)", "users · (module)"],
  );

  // Twins say the same: they have each a rank among themselves, whatever is added elsewhere.
  const twins = (extra: string) =>
    `const twin = defineApplication({ inputs: [ep] });\n${extra}runApplication(twin);\nrunApplication(twin);\n`;
  const [first, second] = await Promise.all(
    [twins(""), twins(own("other"))].map(async (text) => {
      const root = await project(t, { ...mainFlowSource, "launch.ts": launches(text) }, ["wire", "flow"]);
      return (await containersOf(root, "mainFlow"))
        .filter(({ name }) => ["twin · (module)", "twin · (module) #2"].includes(name))
        .map(({ id }) => id);
    }),
  );
  assert.equal(first!.length, 2);
  assert.notEqual(first![0], first![1]);
  assert.deepEqual(second, first);
});

test("a container that a wrapper starts keeps its ID and its contents when a call of the wrapper is added above it", async (t) => {
  const flow = `import { expose } from "@openknot-ts/flow";
import { provideFlow } from "@openknot-ts/flow/wire";
export const usersEp = expose({});
export const auditEp = expose({});
export const billingEp = expose({});
export const mainFlow = provideFlow([usersEp, auditEp, billingEp]);`;
  const launches = (calls: string) => `import { defineApplication, runApplication } from "@openknot-ts/wire";
import { auditEp, billingEp, usersEp } from "./flow.ts";
const users = defineApplication({ inputs: [usersEp] });
const audit = defineApplication({ inputs: [auditEp] });
const billing = defineApplication({ inputs: [billingEp] });
const boot = (app: unknown) => runApplication(app);
${calls}`;
  const before = await project(t, { "flow.ts": flow, "launch.ts": launches("boot(users);\nboot(audit);\n") }, [
    "wire",
    "flow",
  ]);
  const [auditBefore] = (await containersOf(before, "mainFlow")).filter(({ name }) => name === "audit · (module)");
  assert.ok(auditBefore);
  const { applications } = (await applicationGraph(before)).structuredContent;
  const stored = {
    applicationId: applications.find((target) => declarationOf(target) === "mainFlow")!.id,
    container: auditBefore.id,
  };

  const after = await project(
    t,
    { "flow.ts": flow, "launch.ts": launches("boot(billing);\nboot(users);\nboot(audit);\n") },
    ["wire", "flow"],
  );
  const { graph } = await inspectSelection(after, stored);
  assert.deepEqual(graph.app?.names, ["audit · (module)"]);
  const wired = graph.definitions.filter(({ id }) => !graph.unused?.includes(id)).flatMap((node) => node.names);
  assert.ok(wired.includes("auditEp"));
  assert.ok(!wired.includes("usersEp") && !wired.includes("billingEp"));
});
