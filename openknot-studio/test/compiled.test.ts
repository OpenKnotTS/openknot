import { refreshedDeclaration } from "../src/graph.ts";
import type { GraphNode } from "../src/graph.ts";
import { connectStudio } from "./fixtures/studio.ts";
import { commonJsExportTypes, connectStudioIn, moduleManifest } from "./fixtures/workspace.ts";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { pathToFileURL, fileURLToPath } from "node:url";
import { promisify } from "node:util";

const root = fileURLToPath(new URL("../..", import.meta.url));
const tsc = fileURLToPath(new URL("../node_modules/typescript/bin/tsc", import.meta.url));
const run = promisify(execFile);

/**
 * How long a call of `studio_graph` may take before the test gives up on it. The tool analyses the real example packages in full, which
 * takes about half a minute on an idle machine and about twice that under load, and says nothing of its progress, so the 60 s that
 * the SDK allows a request by default is arbitrary for it: this is the guard against a call that hangs.
 */
const analysisTimeout = 300_000;

type Application = { id: string; kind: string; file: string };
type Described = { definitions: GraphNode[]; problems: string[] };

/**
 * The graph of the container that a launch starts, which is the graph of its own DI: a container is listed by a Flow that it
 * wires, and the picker lists no launch. The Flows to look in are those of the workspace under `within`.
 */
async function graphOf(file: string, cwd?: string, within = ""): Promise<Described> {
  const { client } = cwd ? await connectStudioIn(cwd) : await connectStudio();
  try {
    const listed = await client.callTool({ name: "studio_graph" }, undefined, { timeout: analysisTimeout });
    assert.equal(listed.isError, undefined, JSON.stringify(listed.content));
    const flows = (listed.structuredContent as { applications: Application[] }).applications.filter(
      (item) => item.kind === "flow" && item.file.startsWith(within),
    );
    for (const flow of flows) {
      const containers = await client.callTool(
        { name: "studio_containers", arguments: { applicationId: flow.id } },
        undefined,
        { timeout: analysisTimeout },
      );
      assert.equal(containers.isError, undefined, JSON.stringify(containers.content));
      const container = (
        containers.structuredContent as { containers: { id: string; file: string }[] }
      ).containers.find((item) => item.file === file);
      if (container) {
        const read = await client.callTool(
          { name: "studio_container", arguments: { applicationId: flow.id, containerId: container.id } },
          undefined,
          { timeout: analysisTimeout },
        );
        assert.equal(read.isError, undefined, JSON.stringify(read.content));
        return read.structuredContent as Described;
      }
    }
    assert.fail(`${file} is a container of a Flow of the workspace`);
  } finally {
    await client.close();
  }
}

/** The line a node's location names must be the declaration the node is named after. */
async function declaredAt(node: GraphNode, name: string) {
  assert.ok(node.location, `${name} has a location`);
  const lines = (await readFile(node.location.file, "utf8")).split("\n");
  assert.match(lines[node.location.line - 1] ?? "", new RegExp(`\\b${name}\\b`));
  assert.equal(node.location.uri, `${pathToFileURL(node.location.file)}#L${node.location.line}`);
}

function locationWithoutBody(node: GraphNode | undefined) {
  assert.ok(node?.location);
  const { body, ...location } = node.location;
  assert.ok(body);
  return location;
}

/** The manifest of an application that uses the framework and the library of the test, as pnpm requires of it. */
const appManifest = JSON.stringify({
  type: "module",
  dependencies: { "@openknot-ts/wire": "*", "@openknot-ts/flow": "*", "studio-compiled-lib": "*" },
});

test("modular nodes come from compiled workspace packages and resolve to their TypeScript declarations", async () => {
  const dist = join(root, "example/modular/app/flow/dist/exposures.js");
  assert.ok(
    existsSync(dist) && existsSync(`${dist}.map`),
    "build the modular example first: pnpm --filter @modular/container... build",
  );
  const graph = await graphOf("example/modular/container/src/serve.ts", undefined, "example/modular/");
  const node = graph.definitions.find((item) => item.names.includes("createRoleExposure"));
  assert.ok(node);
  assert.equal(node.location?.file, join(root, "example/modular/app/flow/src/exposures.ts"));
  await declaredAt(node, "createRoleExposure");
  for (const name of ["unitOfWork", "readers", "writers"]) {
    const part = graph.definitions.find(
      (item) => item.location?.declaration === JSON.stringify(["[]", "storage", name]),
    );
    assert.ok(part, `storage.${name} has its own location`);
    assert.equal(part.location?.file, join(root, "example/modular/plugs/io/src/drizzle.ts"));
    await declaredAt(part, name);
  }
  const located = graph.definitions.filter((item) => item.location);
  assert.ok(located.length > 0);
  for (const item of located) {
    assert.ok(!item.location!.file.endsWith(".js") && !item.location!.file.endsWith(".d.ts"), item.location!.file);
  }
});

test("quick-start nodes resolve to a verifiable declaration", async () => {
  const graph = await graphOf("example/quick-start/src/index.ts", undefined, "example/quick-start/");
  const node = graph.definitions.find((item) => item.names.includes("createRoleExposure"));
  assert.ok(node);
  assert.equal(node.location?.file, join(root, "example/quick-start/src/app/flow/exposures.ts"));
  await declaredAt(node, "createRoleExposure");
});

test("a compiled workspace package is located through its source map and follows its source without a rebuild", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "studio-compiled-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const lib = join(dir, "lib");
  const app = join(dir, "app");
  const source = join(lib, "src/index.ts");
  await mkdir(join(lib, "src"), { recursive: true });
  await mkdir(join(lib, "node_modules/@openknot-ts"), { recursive: true });
  await mkdir(join(app, "node_modules"), { recursive: true });
  await symlink(join(root, "openknot-wire"), join(lib, "node_modules/@openknot-ts/wire"));
  await symlink(lib, join(app, "node_modules/studio-compiled-lib"));
  await writeFile(join(dir, "package.json"), moduleManifest);
  await writeFile(
    join(lib, "package.json"),
    JSON.stringify({
      name: "studio-compiled-lib",
      type: "module",
      dependencies: { "@openknot-ts/wire": "*" },
      exports: { ".": { types: "./dist/index.d.ts", import: "./dist/index.js" } },
    }),
  );
  const config = (sourceMap: boolean) =>
    JSON.stringify({
      extends: join(root, "tsconfig.base.json"),
      compilerOptions: {
        noEmit: false,
        incremental: false,
        rootDir: "src",
        outDir: "dist",
        sourceMap,
        declaration: true,
        types: [],
      },
      include: ["src"],
    });
  const build = async (sourceMap = true) => {
    await rm(join(lib, "dist"), { recursive: true, force: true });
    await writeFile(join(lib, "tsconfig.json"), config(sourceMap));
    await run(process.execPath, [tsc, "-p", join(lib, "tsconfig.json")]);
  };
  const declaration =
    'export const storage = ({ "readers": { ["value"]: unit({ factory: () => 1 }) } } satisfies Record<string, unknown>);\n';
  const header =
    '#!/usr/bin/env node\nimport { unit } from "@openknot-ts/wire";\nconst Symbol = 1; void Symbol; const globalThis = 2; void globalThis; function before(): void {} /}/.test("}"); void before;\n';
  await writeFile(source, header + declaration);
  await writeFile(join(app, "package.json"), appManifest);
  await writeFile(
    join(app, "application.ts"),
    'import { runApplication, defineApplication, composeModule, unit } from "@openknot-ts/wire";\nimport { expose } from "@openknot-ts/flow";\nimport { storage } from "studio-compiled-lib";\nconst endpoint = expose({ run() {} });\nconst consumer = unit({ requirements: { left: storage.readers.value }, factory: () => 1 });\nexport const application = defineApplication({ inputs: [endpoint], modules: [composeModule({ providers: { consumer } })] }); runApplication(application);\n',
  );
  await mkdir(join(app, "node_modules/@openknot-ts"), { recursive: true });
  await symlink(join(root, "openknot-wire"), join(app, "node_modules/@openknot-ts/wire"));
  await symlink(join(root, "openknot-flow"), join(app, "node_modules/@openknot-ts/flow"));
  await build();
  const file = relative(dir, join(app, "application.ts"));
  const target = (graph: Described) => {
    const consumer = graph.definitions.find((item) => item.dependencies.some((edge) => edge.name === "left"));
    assert.ok(consumer);
    const node = graph.definitions.find(
      (item) => item.id === consumer.dependencies.find((edge) => edge.name === "left")!.id,
    );
    assert.ok(node);
    return node;
  };

  const first = target(await graphOf(file, dir));
  assert.deepEqual(locationWithoutBody(first), {
    file: source,
    line: 4,
    declaration: JSON.stringify(["[]", "storage", "readers", "value"]),
    name: "value",
    uri: `${pathToFileURL(source)}#L4`,
    source: '["value"]: unit({ factory: () => 1 })',
    // An entry of an object is only itself: from its key to the end of its call.
    endLine: 4,
    offset: header.length + declaration.indexOf('["value"]'),
    endOffset: header.length + declaration.indexOf("unit(") + "unit({ factory: () => 1 })".length,
    definition: {
      offset: header.length + declaration.indexOf("unit("),
      endOffset: header.length + declaration.indexOf("unit(") + "unit({ factory: () => 1 })".length,
    },
  });
  await declaredAt(first, "value");

  // A declaration that no map can confirm is not guessed: the edge stays open and the Problems say which one.
  const unconfirmed = (graph: Described) => {
    const consumer = graph.definitions.find((item) => item.dependencies.some((edge) => edge.name === "left"));
    assert.ok(consumer);
    assert.equal(consumer.dependencies.find((edge) => edge.name === "left")!.id, undefined);
    // The container holds the node of the library, as its package declares it, and nothing wires it: the edge to it stays open.
    const library = graph.definitions.find((item) => item.names.includes("value"));
    assert.ok(library);
    assert.ok(graph.definitions.every(({ dependencies }) => dependencies.every(({ id }) => id !== library.id)));
    assert.ok(graph.problems.some((problem) => problem.includes("storage.readers.value")));
  };

  // The package is not rebuilt yet: the map only names the module, which is read as it is now.
  await sleep(50);
  await writeFile(source, `${header}\n\n${declaration}`);
  const moved = target(await graphOf(file, dir));
  assert.deepEqual(locationWithoutBody(moved), {
    file: source,
    line: 6,
    declaration: JSON.stringify(["[]", "storage", "readers", "value"]),
    name: "value",
    uri: `${pathToFileURL(source)}#L6`,
    source: '["value"]: unit({ factory: () => 1 })',
    endLine: 6,
    offset: header.length + 2 + declaration.indexOf('["value"]'),
    endOffset: header.length + 2 + declaration.indexOf("unit(") + "unit({ factory: () => 1 })".length,
    definition: {
      offset: header.length + 2 + declaration.indexOf("unit("),
      endOffset: header.length + 2 + declaration.indexOf("unit(") + "unit({ factory: () => 1 })".length,
    },
  });
  await declaredAt(moved, "value");
  const selected = refreshedDeclaration(first, { definitions: [moved], problems: [] });
  assert.equal(selected, moved);

  await build();
  assert.equal(locationWithoutBody(target(await graphOf(file, dir))).line, 6);

  // Without a source map there is nothing to document a position.
  await build(false);
  unconfirmed(await graphOf(file, dir));
});

test("compiled CTS and MTS members resolve through their source maps", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "studio-compiled-formats-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await mkdir(join(dir, "node_modules/@openknot-ts"), { recursive: true });
  await symlink(join(root, "openknot-wire"), join(dir, "node_modules/@openknot-ts/wire"));
  await symlink(join(root, "openknot-flow"), join(dir, "node_modules/@openknot-ts/flow"));
  await writeFile(join(dir, "package.json"), moduleManifest);
  await writeFile(
    join(dir, "tsconfig.json"),
    JSON.stringify({
      extends: join(root, "tsconfig.base.json"),
      compilerOptions: {
        noEmit: false,
        incremental: false,
        outDir: "dist",
        rootDir: "src",
        verbatimModuleSyntax: false,
        sourceMap: true,
        types: [],
      },
      include: ["src"],
    }),
  );
  await mkdir(join(dir, "src"));
  for (const ext of ["cts", "mts"]) {
    await writeFile(
      join(dir, `src/data.${ext}`),
      `import { unit } from ${JSON.stringify(join(root, "openknot-wire/dist/index.js"))};\nconst original = unit({ factory: () => 2 });\nconst first = (original as typeof original);\nexport const storage = { readers: { value: unit({ factory: () => 1 }), alias: (first satisfies typeof original), ...{ 123: unit({ factory: () => 3 }) } } };\n`,
    );
  }
  await run(process.execPath, [tsc, "-p", join(dir, "tsconfig.json")]);
  const cjsFile = join(dir, "dist/data.cjs");
  const cjs = await readFile(cjsFile, "utf8");
  assert.ok(cjs.startsWith('"use strict";'));
  await writeFile(
    cjsFile,
    '"custom";' +
      cjs.replace(
        '"use strict";',
        '"use strict";if ((function(){return this})() !== undefined) throw Error("strict mode lost");',
      ),
  );
  // Node loads the edited module: a lost directive prologue or a failing top level stops it here.
  assert.deepEqual(commonJsExportTypes(cjsFile), { storage: "object" });
  await writeFile(
    join(dir, "application.ts"),
    'import { runApplication, defineApplication, composeModule, unit } from "@openknot-ts/wire";\nimport { expose } from "@openknot-ts/flow";\nimport { storage as cjs } from "./dist/data.cjs";\nimport { storage as esm } from "./dist/data.mjs";\nconst endpoint = expose({ run() {} });\nconst consumer = unit({ requirements: { cjs: cjs.readers.value, esm: esm.readers.value, cjsAlias: cjs.readers.alias, esmAlias: esm.readers.alias, cjsNumeric: cjs.readers[123], esmNumeric: esm.readers[123] }, factory: () => 1 });\nexport const application = defineApplication({ inputs: [endpoint], modules: [composeModule({ providers: { consumer } })] }); runApplication(application);\n',
  );
  const graph = await graphOf(relative(dir, join(dir, "application.ts")), dir);
  const consumer = graph.definitions.find((node) => node.dependencies.some((edge) => edge.name === "cjs"));
  assert.ok(consumer);
  for (const [name, ext] of [
    ["cjs", "cts"],
    ["esm", "mts"],
  ]) {
    const id: number | undefined = consumer.dependencies.find((edge) => edge.name === name)?.id;
    const node: GraphNode | undefined = graph.definitions.find((item) => item.id === id);
    assert.equal(node?.location?.file, join(dir, `src/data.${ext}`));
    assert.equal(node?.location?.line, 4);
    assert.equal(node?.location?.declaration, JSON.stringify(["[]", "storage", "readers", "value"]));
    const aliasId: number | undefined = consumer.dependencies.find((edge) => edge.name === `${name}Alias`)?.id;
    const alias: GraphNode | undefined = graph.definitions.find((item) => item.id === aliasId);
    assert.equal(alias?.location?.file, join(dir, `src/data.${ext}`));
    assert.equal(alias?.location?.line, 2);
    assert.equal(alias?.location?.declaration, JSON.stringify(["[]", "original"]));
    const numericId: number | undefined = consumer.dependencies.find((edge) => edge.name === `${name}Numeric`)?.id;
    const numeric: GraphNode | undefined = graph.definitions.find((item) => item.id === numericId);
    assert.equal(numeric?.location?.file, join(dir, `src/data.${ext}`));
    assert.equal(numeric?.location?.declaration, JSON.stringify(["[]", "storage", "readers", "123"]));
  }
  const updated = await readFile(cjsFile, "utf8");
  await writeFile(
    cjsFile,
    updated.replace("//# sourceMappingURL=", "exports.storage.readers.value = {};\n//# sourceMappingURL="),
  );
  const changed = await graphOf(relative(dir, join(dir, "application.ts")), dir);
  const changedConsumer = changed.definitions.find((node) => node.dependencies.some((edge) => edge.name === "cjs"));
  assert.equal(changedConsumer?.dependencies.find((edge) => edge.name === "cjs")?.id, undefined);
  const mapFile = `${cjsFile}.map`;
  const map = JSON.parse(await readFile(mapFile, "utf8"));
  await writeFile(cjsFile, updated);
  // The map only names the module: its positions are not read.
  await writeFile(mapFile, JSON.stringify({ ...map, mappings: "" }));
  const unpositioned = await graphOf(relative(dir, join(dir, "application.ts")), dir);
  const located = unpositioned.definitions.find((node) => node.dependencies.some((edge) => edge.name === "cjs"));
  assert.notEqual(located?.dependencies.find((edge) => edge.name === "cjs")?.id, undefined);
  // A map that names no module leaves the declaration open.
  await writeFile(mapFile, JSON.stringify({ ...map, sources: [] }));
  const unmapped = await graphOf(relative(dir, join(dir, "application.ts")), dir);
  const unmappedConsumer = unmapped.definitions.find((node) => node.dependencies.some((edge) => edge.name === "cjs"));
  assert.equal(unmappedConsumer?.dependencies.find((edge) => edge.name === "cjs")?.id, undefined);
});

test("a directly loaded CTS module retains CommonJS and its declaration location", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "studio-direct-cts-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await mkdir(join(dir, "node_modules/@openknot-ts"), { recursive: true });
  await symlink(join(root, "openknot-wire"), join(dir, "node_modules/@openknot-ts/wire"));
  await symlink(join(root, "openknot-flow"), join(dir, "node_modules/@openknot-ts/flow"));
  await writeFile(join(dir, "package.json"), moduleManifest);
  const source = join(dir, "storage.cts");
  await writeFile(
    source,
    `"custom"; "use strict"; if ((function(){return this})() !== undefined) throw Error("strict mode lost");\nconst { unit } = require(${JSON.stringify(join(root, "openknot-wire/dist/index.js"))});\nconst storage = { value: unit({ factory: () => 1 }) }; function crash() { throw new Error("direct failure"); } storage.crash = crash;\nmodule.exports = storage;\n`,
  );
  // Node loads the module directly as CommonJS: a lost directive prologue or a failing top level stops it here.
  assert.deepEqual(commonJsExportTypes(source), { value: "object", crash: "function" });
  await writeFile(
    join(dir, "application.ts"),
    'import { runApplication, defineApplication, composeModule, unit } from "@openknot-ts/wire";\nimport { expose } from "@openknot-ts/flow";\nimport storage from "./storage.cts";\nconst endpoint = expose({ run() {} });\nconst consumer = unit({ requirements: { chosen: storage.value }, factory: () => 1 });\nexport const application = defineApplication({ inputs: [endpoint], modules: [composeModule({ providers: { consumer } })] }); runApplication(application);\n',
  );
  const graph = await graphOf(relative(dir, join(dir, "application.ts")), dir);
  const consumer = graph.definitions.find((node) => node.dependencies.some((edge) => edge.name === "chosen"));
  const chosen = graph.definitions.find(
    (node) => node.id === consumer?.dependencies.find((edge) => edge.name === "chosen")?.id,
  );
  assert.equal(chosen?.location?.file, source);
  assert.equal(chosen?.location?.line, 3);
  assert.equal(chosen?.location?.declaration, JSON.stringify(["[]", "storage", "value"]));
});

test("a source map comment inside a string literal does not hide the trailing map that locates the declaration", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "studio-compiled-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const lib = join(dir, "lib");
  const app = join(dir, "app");
  const source = join(lib, "src/index.ts");
  await mkdir(join(lib, "src"), { recursive: true });
  await mkdir(join(lib, "node_modules/@openknot-ts"), { recursive: true });
  await mkdir(join(app, "node_modules/@openknot-ts"), { recursive: true });
  await symlink(join(root, "openknot-wire"), join(lib, "node_modules/@openknot-ts/wire"));
  await symlink(join(root, "openknot-wire"), join(app, "node_modules/@openknot-ts/wire"));
  await symlink(join(root, "openknot-flow"), join(app, "node_modules/@openknot-ts/flow"));
  await symlink(lib, join(app, "node_modules/studio-compiled-lib"));
  await writeFile(join(dir, "package.json"), moduleManifest);
  await writeFile(join(app, "package.json"), appManifest);
  await writeFile(
    join(lib, "package.json"),
    JSON.stringify({
      name: "studio-compiled-lib",
      type: "module",
      dependencies: { "@openknot-ts/wire": "*" },
      exports: { ".": { types: "./dist/index.d.ts", import: "./dist/index.js" } },
    }),
  );
  await writeFile(
    join(lib, "tsconfig.json"),
    JSON.stringify({
      extends: join(root, "tsconfig.base.json"),
      compilerOptions: {
        noEmit: false,
        incremental: false,
        rootDir: "src",
        outDir: "dist",
        sourceMap: true,
        declaration: true,
        types: [],
      },
      include: ["src"],
    }),
  );
  const valueDeclaration = "export const value = unit({ factory: () => 1 });";
  const text = `import { unit } from "@openknot-ts/wire";\nexport const footer = "//# sourceMappingURL=placeholder.map";\n${valueDeclaration}\n`;
  await writeFile(source, text);
  await run(process.execPath, [tsc, "-p", join(lib, "tsconfig.json")]);
  await writeFile(
    join(app, "application.ts"),
    'import { runApplication, defineApplication, composeModule, unit } from "@openknot-ts/wire";\nimport { expose } from "@openknot-ts/flow";\nimport { footer, value } from "studio-compiled-lib";\nvoid footer;\nconst endpoint = expose({ run() {} });\nconst consumer = unit({ requirements: { left: value }, factory: () => 1 });\nexport const application = defineApplication({ inputs: [endpoint], modules: [composeModule({ providers: { consumer } })] }); runApplication(application);\n',
  );
  const graph = await graphOf(relative(dir, join(app, "application.ts")), dir);
  const consumer = graph.definitions.find((item) => item.dependencies.some((edge) => edge.name === "left"));
  assert.ok(consumer);
  const node = graph.definitions.find(
    (item) => item.id === consumer.dependencies.find((edge) => edge.name === "left")!.id,
  );
  assert.ok(node);
  assert.deepEqual(locationWithoutBody(node), {
    file: source,
    line: 3,
    declaration: JSON.stringify(["[]", "value"]),
    name: "value",
    uri: `${pathToFileURL(source)}#L3`,
    source: "value = unit({ factory: () => 1 })",
    // The declaration is its statement: from `export` to the `;`.
    endLine: 3,
    offset: text.indexOf(valueDeclaration),
    endOffset: text.indexOf(valueDeclaration) + valueDeclaration.length,
    definition: {
      offset: text.indexOf("unit(", text.indexOf(valueDeclaration)),
      endOffset: text.indexOf(valueDeclaration) + valueDeclaration.length - 1,
    },
  });
  await declaredAt(node, "value");
});

test("compiled initializers that only pick among bindings do not create a value", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "studio-compiled-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const lib = join(dir, "lib");
  const app = join(dir, "app");
  const source = join(lib, "src/index.ts");
  await mkdir(join(lib, "src"), { recursive: true });
  await mkdir(join(lib, "node_modules/@openknot-ts"), { recursive: true });
  await mkdir(join(app, "node_modules/@openknot-ts"), { recursive: true });
  await symlink(join(root, "openknot-wire"), join(lib, "node_modules/@openknot-ts/wire"));
  await symlink(join(root, "openknot-wire"), join(app, "node_modules/@openknot-ts/wire"));
  await symlink(join(root, "openknot-flow"), join(app, "node_modules/@openknot-ts/flow"));
  await symlink(lib, join(app, "node_modules/studio-compiled-lib"));
  await writeFile(join(dir, "package.json"), moduleManifest);
  await writeFile(join(app, "package.json"), appManifest);
  await writeFile(
    join(lib, "package.json"),
    JSON.stringify({
      name: "studio-compiled-lib",
      type: "module",
      dependencies: { "@openknot-ts/wire": "*" },
      exports: { ".": { types: "./dist/index.d.ts", import: "./dist/index.js" } },
    }),
  );
  await writeFile(
    join(lib, "tsconfig.json"),
    JSON.stringify({
      extends: join(root, "tsconfig.base.json"),
      compilerOptions: {
        noEmit: false,
        incremental: false,
        rootDir: "src",
        outDir: "dist",
        sourceMap: true,
        declaration: true,
        types: [],
      },
      include: ["src"],
    }),
  );
  const sharedDeclaration = "export const shared = unit({ factory: () => 1 });";
  const text = `import { unit } from "@openknot-ts/wire";\nconst flag = Math.random() > 2;\n${sharedDeclaration}\nexport const other = unit({ factory: () => 2 });\nexport const picked = flag ? shared : other;\nexport const fallback = shared ?? other;\nexport const holder = { held: flag ? shared : other, nested: { value: shared || other } };\n`;
  await writeFile(source, text);
  await run(process.execPath, [tsc, "-p", join(lib, "tsconfig.json")]);
  await writeFile(
    join(app, "application.ts"),
    'import { runApplication, defineApplication, composeModule, unit } from "@openknot-ts/wire";\nimport { expose } from "@openknot-ts/flow";\nimport { shared, picked, fallback, holder } from "studio-compiled-lib";\nconst endpoint = expose({ run() {} });\nconst consumer = unit({ requirements: { shared, picked, fallback, held: holder.held, nested: holder.nested.value }, factory: () => 1 });\nexport const application = defineApplication({ inputs: [endpoint], modules: [composeModule({ providers: { consumer } })] }); runApplication(application);\n',
  );
  const graph = await graphOf(relative(dir, join(app, "application.ts")), dir);
  const consumer = graph.definitions.find((item) => item.dependencies.some((edge) => edge.name === "picked"));
  assert.ok(consumer);
  const node = graph.definitions.find(
    (item) => item.id === consumer.dependencies.find((edge) => edge.name === "shared")!.id,
  );
  assert.deepEqual(locationWithoutBody(node), {
    file: source,
    line: 3,
    declaration: JSON.stringify(["[]", "shared"]),
    name: "shared",
    uri: `${pathToFileURL(source)}#L3`,
    source: "shared = unit({ factory: () => 1 })",
    endLine: 3,
    offset: text.indexOf(sharedDeclaration),
    endOffset: text.indexOf(sharedDeclaration) + sharedDeclaration.length,
    definition: {
      offset: text.indexOf("unit(", text.indexOf(sharedDeclaration)),
      endOffset: text.indexOf(sharedDeclaration) + sharedDeclaration.length - 1,
    },
  });
});

test("compiled optional chains and assignments refer to their operands instead of creating the value", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "studio-compiled-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const lib = join(dir, "lib");
  const app = join(dir, "app");
  await mkdir(join(lib, "src"), { recursive: true });
  await mkdir(join(lib, "node_modules/@openknot-ts"), { recursive: true });
  await mkdir(join(app, "node_modules/@openknot-ts"), { recursive: true });
  await symlink(join(root, "openknot-wire"), join(lib, "node_modules/@openknot-ts/wire"));
  await symlink(join(root, "openknot-wire"), join(app, "node_modules/@openknot-ts/wire"));
  await symlink(join(root, "openknot-flow"), join(app, "node_modules/@openknot-ts/flow"));
  await symlink(lib, join(app, "node_modules/studio-compiled-lib"));
  await writeFile(join(dir, "package.json"), moduleManifest);
  await writeFile(join(app, "package.json"), appManifest);
  await writeFile(
    join(lib, "package.json"),
    JSON.stringify({
      name: "studio-compiled-lib",
      type: "module",
      dependencies: { "@openknot-ts/wire": "*" },
      exports: { ".": { types: "./dist/index.d.ts", import: "./dist/index.js" } },
    }),
  );
  await writeFile(
    join(lib, "tsconfig.json"),
    JSON.stringify({
      extends: join(root, "tsconfig.base.json"),
      compilerOptions: {
        noEmit: false,
        incremental: false,
        rootDir: "src",
        outDir: "dist",
        sourceMap: true,
        declaration: true,
        types: [],
      },
      include: ["src"],
    }),
  );
  await writeFile(
    join(lib, "src/index.ts"),
    [
      'import { unit } from "@openknot-ts/wire";',
      "const make = () => ({ a: unit({ factory: () => 1 }), b: unit({ factory: () => 2 }), c: unit({ factory: () => 3 }), d: unit({ factory: () => 4 }), e: unit({ factory: () => 5 }) });",
      "export const deps: ReturnType<typeof make> | undefined = make();",
      "let tmp = deps!.e;",
      "export const read = () => tmp;",
      "export const viaOptional = deps?.a;",
      "export const viaAssign = (tmp = deps!.b);",
      "export const viaNonNull = deps!.e;",
      "export const holder = { opt: deps?.c, assign: (tmp = deps!.d) };",
      "",
    ].join("\n"),
  );
  await run(process.execPath, [tsc, "-p", join(lib, "tsconfig.json")]);
  await writeFile(
    join(app, "application.ts"),
    'import { runApplication, defineApplication, composeModule, unit } from "@openknot-ts/wire";\nimport { expose } from "@openknot-ts/flow";\nimport { viaOptional, viaAssign, viaNonNull, holder } from "studio-compiled-lib";\nconst endpoint = expose({ run() {} });\nconst consumer = unit({ requirements: { viaOptional: viaOptional!, viaAssign, viaNonNull: viaNonNull!, opt: holder.opt!, assign: holder.assign }, factory: () => 1 });\nexport const application = defineApplication({ inputs: [endpoint], modules: [composeModule({ providers: { consumer } })] }); runApplication(application);\n',
  );
  const graph = await graphOf(relative(dir, join(app, "application.ts")), dir);
  const consumer = graph.definitions.find((item) => item.dependencies.some((edge) => edge.name === "viaOptional"));
  assert.ok(consumer);
  for (const name of ["viaOptional", "viaAssign", "viaNonNull", "opt", "assign"]) {
    const id: number = consumer.dependencies.find((edge) => edge.name === name)!.id!;
    const node: GraphNode | undefined = graph.definitions.find((item) => item.id === id);
    assert.ok(node, name);
    // The declaration that merely picks an operand is never the location: the value is created inside `make`.
    assert.equal(node.location?.file, join(lib, "src/index.ts"), name);
    assert.equal(node.location?.line, 2, name);
    assert.equal(node.location?.declaration, undefined, name);
  }
});
