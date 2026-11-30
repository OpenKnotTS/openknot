import { applicationGraph, graphSchema, withApplicationGraph } from "../src/application-graph.ts";
import { analysisSnapshot } from "../src/commonjs-snapshot.ts";
import { nodeName } from "../src/graph.ts";
import type { Graph } from "../src/graph.ts";
import { sourceFiles } from "../src/static-graph.ts";
import { targetIndex } from "../src/target-index.ts";
import { packageManifest } from "./fixtures/workspace.ts";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import { chmod, mkdir, mkdtemp, rm, symlink, unlink, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { test } from "node:test";
import type { TestContext } from "node:test";

const packages = {
  wire: new URL("../../openknot-wire", import.meta.url).pathname,
  core: new URL("../../openknot", import.meta.url).pathname,
  flow: new URL("../../openknot-flow", import.meta.url).pathname,
  behavior: new URL("../../openknot-behavior", import.meta.url).pathname,
};
const definition = "export const application = defineApplication({ modules: [] });\n";

test("discovery tolerates files and directories removed during a scan", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "studio-changing-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, "node_modules/@openknot-ts"), { recursive: true });
  await symlink(packages.wire, join(root, "node_modules/@openknot-ts/wire"));
  await writeFile(
    join(root, "stable.ts"),
    'import { defineApplication, runApplication } from "@openknot-ts/wire";\nexport const stable = defineApplication({ modules: [] }); runApplication(stable);',
  );
  let running = true;
  const churn = (async () => {
    while (running) {
      const dir = join(root, "changing");
      await mkdir(dir, { recursive: true });
      await writeFile(join(dir, "file.ts"), "export const value = 1;");
      await rm(dir, { recursive: true, force: true });
    }
  })();
  try {
    for (let index = 0; index < 100; index++) {
      const result = await applicationGraph(root);
      assert.ok(result.structuredContent.applications.some((app) => app.id.startsWith("static:app:")));
    }
  } finally {
    running = false;
    await churn;
  }
});

test("a file that is removed right after it is read is skipped by the index and by the snapshot, not an error of either", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "studio-vanished-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(join(root, "package.json"), '{"type":"module"}');
  await writeFile(join(root, "b.ts"), "export const b = 1;\n");
  const a = join(root, "a.ts");
  const text = 'import { b } from "./b.ts";\nexport const a = b;\n';
  // The file is removed as soon as it is read, which is what a workspace that changes during a scan does. The code
  // under test names `readFileSync` of `node:fs`, which a builtin export that is synced again can be made to remove.
  const read = fs.readFileSync;
  fs.readFileSync = ((path: string, ...rest: unknown[]) => {
    const data = (read as (...args: unknown[]) => unknown)(path, ...rest);
    if (path === a) {
      fs.rmSync(a, { force: true });
    }
    return data;
  }) as typeof fs.readFileSync;
  syncBuiltinESMExports();
  t.after(() => {
    fs.readFileSync = read;
    syncBuiltinESMExports();
  });

  await writeFile(a, text);
  assert.doesNotThrow(() => targetIndex([a]));
  await writeFile(a, text);
  const { api, snapshot } = analysisSnapshot([a]);
  snapshot.dispose();
  api.close();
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

test("App card names an input as the graph does", async (t) => {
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
  const result = await structured(applicationGraph(root));
  const graph = result.descriptionGraph as Graph;
  const entries = graph.app?.sections?.find((section) => section.name === "inputs")?.entries;
  assert.equal(entries?.length, 2);
  assert.deepEqual(
    entries?.map((entry) => entry.name),
    entries?.map((entry) => nodeName(graph.definitions.find((node) => node.id === entry.id)!)),
  );
  assert.equal(entries?.[0]?.name, "named");
  assert.match(entries?.[1]?.name ?? "", /^expose #\d+$/);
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
  const together = await withApplicationGraph(root, undefined, undefined, (result, inspect) => ({
    structured: result.structuredContent,
    source: inspect.sourceFile(join(root, "app.ts"))?.text,
  }));

  assert.deepEqual(together.structured, alone);
  assert.match(together.source ?? "", /const named = expose/);
});

test("App card lists direct inputs and omits a rejected Flow selection", async (t) => {
  const root = await project(t, {
    "app.ts": `import { defineApplication, runApplication } from "@openknot-ts/wire";
import { provideFlow } from "@openknot-ts/flow/wire";
import { expose } from "@openknot-ts/flow";
const endpoint = expose({}); const one = expose({}); const foreign = expose({});
runApplication(defineApplication({ modules: [endpoint, provideFlow([one]).includeOnly([one, foreign])] }));`,
  });
  await symlink(new URL("../../openknot-flow", import.meta.url).pathname, join(root, "node_modules/@openknot-ts/flow"));
  const result = await structured(applicationGraph(root));
  const graph = result.descriptionGraph as Graph;
  assert.deepEqual(
    graph.app?.sections?.[0]?.entries.map((entry) => entry.name),
    ["endpoint"],
  );
  assert.equal(
    graph.definitions.some((node) => node.names.includes("one") || node.names.includes("foreign")),
    false,
  );
});

test("startup resolves definitions through re-exports and ignores unrelated names", async (t) => {
  const root = await project(t, {
    "api.ts": 'export { defineApplication as make } from "@openknot-ts/wire";',
    "app.ts":
      'import { make as create } from "./api.js"; import { runApplication } from "@openknot-ts/wire"; export const app = create({ modules: [] }); runApplication(app);',
    "other.ts": "const defineApplication = (_: unknown) => ({}); export const fake = defineApplication({});",
  });
  const result = await structured(applicationGraph(root));
  assert.equal(result.applications.length, 1);
  assert.match(result.applications[0]!.id, /^static:app:/);
  assert.ok(result.descriptionGraph);
});

test("an unresolved OpenKnot import is not evidence of a container", async (t) => {
  // The package declares OpenKnot, and the file is read: it launches an application when OpenKnot is there to be found.
  const app =
    'import { defineApplication, runApplication } from "@openknot-ts/wire"; const app = defineApplication({ modules: [] }); runApplication(app);';
  const manifest = JSON.stringify({ type: "module", dependencies: { "@openknot-ts/wire": "*" } });
  const unlinked = await project(t, { "package.json": manifest, "app.ts": app }, []);
  assert.deepEqual(
    (await sourceFiles(unlinked)).map((file) => relative(unlinked, file)),
    ["app.ts"],
  );
  assert.deepEqual((await structured(applicationGraph(unlinked))).applications, []);
  const linked = await project(t, { "package.json": manifest, "app.ts": app });
  assert.equal((await structured(applicationGraph(linked))).applications.length, 1);
});

test("tsconfig extends without paths keeps 1,000 disconnected resources out of discovery", async (t) => {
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
  const before = await structured(applicationGraph(root));
  assert.deepEqual(
    before.applications.map((app) => app.kind),
    ["app", "flow", "behavior"],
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
  assert.deepEqual(indexed.openFiles, beforeIndex.openFiles);
  assert.deepEqual(indexed.possibleRoots, beforeIndex.possibleRoots);
  assert.ok(indexed.openFiles.includes(join(root, "helper.ts")));
  const helper = join(root, "helper.ts");
  assert.deepEqual(beforeIndex.importers([helper]), new Set([helper, join(root, "app.ts")]));
  assert.deepEqual(
    indexed.importers([helper]),
    new Set([helper, join(root, "app.ts"), join(root, "unrelated/first.ts"), join(root, "unrelated/second.ts")]),
  );
  const after = await structured(applicationGraph(root));
  assert.deepEqual(after.applications, before.applications);
  assert.deepEqual(after.descriptionGraph, before.descriptionGraph);
  for (const [index, name] of [
    [1, "endpoint"],
    [2, "op"],
  ] as const) {
    const id = after.applications[index]!.id;
    const selected = await structured(applicationGraph(root, id));
    assert.equal(selected.selectedApplicationId, id);
    assert.ok((selected.descriptionGraph as Graph).definitions.some((node) => node.names.includes(name)));
  }
});

test("a startup excludes the old wrapper-created definition ID", async (t) => {
  const root = await project(t, {
    "app.ts":
      'import { defineApplication, runApplication } from "@openknot-ts/wire"; const make = () => defineApplication({ modules: [] }); export const app = make(); runApplication(app);',
  });
  const result = await structured(applicationGraph(root));
  assert.equal(result.applications.length, 1);
  assert.match(result.applications[0]!.id, /^static:app:/);
  const definition = await structured(applicationGraph(root, "app.ts:app"));
  assert.equal(definition.selectionMissing, true);
});

test("inherited tsconfig paths and barrels lead to a startup wrapper and its dependencies", async (t) => {
  const root = await project(t, {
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
      'import { defineApplication, runApplication } from "@openknot-ts/wire"; import { service } from "@local/resource.js"; export const start = () => runApplication(defineApplication({ inputs: [service] }));',
    "src/resource.ts":
      'import { resource } from "@openknot-ts/wire"; export const service = resource({ initialize() {} });',
    "src/barrel.ts": 'export { start as launch } from "./wrapper.js";',
    "main.ts": 'import { launch } from "@local/barrel.js"; launch();',
    "unrelated.ts":
      'import { resource } from "@openknot-ts/wire"; export const unused = resource({ initialize() {} });',
  });
  const index = targetIndex(await sourceFiles(root));
  assert.deepEqual(index.possibleRoots.map((file) => file.slice(root.length + 1)).sort(), [
    "main.ts",
    "src/barrel.ts",
    "src/wrapper.ts",
  ]);
  assert.ok(index.openFiles.includes(join(root, "src/resource.ts")));
  assert.ok(!index.openFiles.includes(join(root, "unrelated.ts")));
  const result = await structured(applicationGraph(root));
  assert.ok(result.applications.some((app) => app.id.startsWith("static:app:") && app.file === "main.ts"));
  assert.ok((result.descriptionGraph as Graph).definitions.some((node) => node.names.includes("service")));
});

test("ambient declarations remain available to the selected App", async (t) => {
  const root = await project(t, {
    "tsconfig.json": JSON.stringify({
      compilerOptions: { module: "nodenext", moduleResolution: "nodenext" },
      include: ["*.ts"],
    }),
    "globals.ts": "export {}; declare global { const settings: number; }",
    "app.ts":
      'import { defineApplication, runApplication, unit } from "@openknot-ts/wire"; const service = unit({ factory: () => settings }); runApplication(defineApplication({ inputs: [service] }));',
  });
  const indexed = targetIndex(await sourceFiles(root));
  assert.ok(indexed.openFiles.includes(join(root, "globals.ts")));
  const result = await structured(applicationGraph(root));
  assert.ok(result.descriptionGraph);
  assert.match(result.selectedApplicationId!, /^static:app:/);
});

test("a startup is listed while an unstarted definition is omitted", async (t) => {
  const root = await project(t, {
    "a-script/run.ts":
      'import { defineApplication, runApplication } from "@openknot-ts/wire";\nconst application = defineApplication({ modules: [] });\nawait runApplication(application);\n',
    "b-project/application.ts": `import { defineApplication } from "@openknot-ts/wire";\n${definition}`,
  });
  const result = await structured(applicationGraph(root));
  assert.match(result.applications[0]?.id ?? "", /^static:app:a-script\/run\.ts:/);
  assert.deepEqual(
    { kind: result.applications[0]?.kind, name: result.applications[0]?.name },
    { kind: "app", name: "application" },
  );
  assert.equal(result.applications.length, 1);
  assert.equal(result.selectedApplicationId, result.applications[0]?.id);
  assert.ok(result.descriptionGraph);
  assert.deepEqual((result.descriptionGraph as Graph).problems, []);
});

test("automatic selection follows source order and an empty ID is missing", async (t) => {
  const root = await project(t, {
    "main.ts":
      'import { runApplication, defineApplication } from "@openknot-ts/wire";\nrunApplication(defineApplication({ name: "first" }));\nrunApplication(defineApplication({ name: "second" }));',
  });
  const result = await structured(applicationGraph(root));
  assert.equal(result.applications.length, 2);
  assert.equal(result.selectedApplicationId, result.applications[0]?.id);
  assert.equal(result.applications[0]?.line, 2);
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
      "core-app/application.ts": `import { defineApplication, runApplication } from "@openknot-ts/core";\n${definition}\nrunApplication(application);`,
    },
    ["core"],
  );
  const result = await structured(applicationGraph(root));
  assert.ok(result.descriptionGraph);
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
  const root = await project(t, {
    "api.ts": 'export { runApplication as start } from "@openknot-ts/wire";',
    "app.ts":
      'import { start } from "./api.js"; import { defineApplication, unit, composeModule } from "@openknot-ts/wire"; const service = unit({ factory: () => 1 }); const app = defineApplication({ modules: [composeModule({ providers: { service } })] }); start(app);',
  });
  const initial = await structured(applicationGraph(root));
  assert.equal(initial.applications.length, 1);
  const id = initial.selectedApplicationId!;
  assert.ok(id);
  const graphNames = (data: typeof initial) =>
    (data.descriptionGraph as { definitions: { names: string[] }[] }).definitions.flatMap((node) => node.names);
  assert.ok(graphNames(initial).includes("service"));
  const extra = join(root, "extra.ts");
  await writeFile(
    extra,
    'import { runApplication, defineApplication } from "@openknot-ts/wire"; runApplication(defineApplication({}));',
  );
  assert.equal((await structured(applicationGraph(root, id))).applications.length, 2);
  await rm(extra);
  assert.equal((await structured(applicationGraph(root, id))).applications.length, 1);
  await writeFile(join(root, "api.ts"), 'export type { runApplication as start } from "@openknot-ts/wire";');
  assert.equal((await structured(applicationGraph(root, id))).selectionMissing, true);
  await writeFile(join(root, "api.ts"), 'export { runApplication as start } from "@openknot-ts/wire";');
  await writeFile(
    join(root, "app.ts"),
    'import { start } from "./api.js"; import { defineApplication, unit, composeModule } from "@openknot-ts/wire"; const replacement = unit({ factory: () => 2 }); const app = defineApplication({ modules: [composeModule({ providers: { replacement } })] }); start(app);',
  );
  const refreshed = await structured(applicationGraph(root, id));
  assert.equal(refreshed.selectedApplicationId, id);
  assert.ok(graphNames(refreshed).includes("replacement"));
  assert.ok(!graphNames(refreshed).includes("service"));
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
  const root = await project(t, files);
  return (await structured(applicationGraph(root))).applications.map((application) => application.file).sort();
}
const launch =
  'import { defineApplication, runApplication } from "@openknot-ts/wire";\nrunApplication(defineApplication({ modules: [] }));\n';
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
      dependencies: { "@openknot-ts/wire": "*" },
    }),
    "packages/core/src/index.ts": 'export { defineApplication, runApplication } from "@openknot-ts/wire";\n',
    "packages/api/package.json": JSON.stringify({ name: "@acme/api", dependencies: { engine: "workspace:../core" } }),
    "packages/api/src/main.ts":
      'import { defineApplication, runApplication } from "engine"; runApplication(defineApplication({ modules: [] }));',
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
