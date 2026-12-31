import { targetIndex } from "../src/target-index.ts";
import { applicationGraph } from "./fixtures/containers.ts";
import { moduleManifest, staticTargets, temporaryWorkspace } from "./fixtures/workspace.ts";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";

/** What the index says about the files that can lead to a target. */
function roots(files: string[]) {
  const { openFiles, possibleRoots } = targetIndex(files);
  return { openFiles, possibleRoots };
}

test("moduleSuffixes keeps the resolved startup wrapper in the index", async (t) => {
  const root = await temporaryWorkspace(t, "studio-index-suffix-");
  await writeFile(join(root, "package.json"), moduleManifest);
  await writeFile(
    join(root, "tsconfig.base.json"),
    JSON.stringify({
      compilerOptions: { module: "NodeNext", moduleResolution: "NodeNext", moduleSuffixes: [".native", ""] },
    }),
  );
  await writeFile(join(root, "tsconfig.json"), '{"extends":"./tsconfig.base.json"}');
  const main = join(root, "main.ts");
  const start = join(root, "start.native.ts");
  const fallback = join(root, "start.ts");
  const unrelated = join(root, "unrelated.ts");
  await writeFile(main, 'import { start } from "./start.js"; start();');
  await writeFile(
    start,
    'import { runApplication, defineApplication } from "@openknot-ts/wire"; export const start = () => runApplication(defineApplication({}));',
  );
  await writeFile(fallback, "export const start = () => {};");
  await writeFile(unrelated, 'import { resource } from "@openknot-ts/wire"; export const unused = resource({});');
  // The file that loads OpenKnot and declares no root is opened, and is no root.
  assert.deepEqual(roots([main, start, fallback, unrelated]), {
    openFiles: [main, start, unrelated],
    possibleRoots: [main, start],
  });
  const targets = await staticTargets(root);
  assert.ok(
    targets.some(({ application }) => application.file === "main.ts" && application.id.startsWith("static:app:")),
  );
  // Launches stay discoverable for container analysis without becoming top-level picker targets.
  assert.deepEqual((await applicationGraph(root)).structuredContent.applications, []);
});

test("only files that reach a root API of OpenKnot become candidate roots, and those that load OpenKnot are opened", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "studio-index-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, "node_modules/@openknot-ts"), { recursive: true });
  await mkdir(join(root, "node_modules/external"), { recursive: true });
  await mkdir(join(root, "packages/shared/src"), { recursive: true });
  await symlink(join(root, "packages/shared"), join(root, "node_modules/shared"));
  await writeFile(
    join(root, "packages/shared/package.json"),
    JSON.stringify({ name: "shared", exports: { ".": "./src/index.ts", "./*.ts": "./src/*.ts" } }),
  );
  const write = async (name: string, code: string) => {
    await writeFile(join(root, name), code);
    return join(root, name);
  };
  const main = await write(
    "main.ts",
    'import { runApplication } from "@openknot-ts/wire";\nimport { ports } from "./ports.ts";\nrunApplication(ports);',
  );
  const ports = await write(
    "ports.ts",
    'import { resource } from "@openknot-ts/wire";\nexport const ports = resource({ initialize() {} });',
  );
  const wrapper = await write(
    "wrapper.ts",
    'import { runApplication as run } from "@openknot-ts/wire";\nexport const start = (app: unknown) => run(app);',
  );
  const consumer = await write("consumer.ts", 'import { start } from "./wrapper.ts";\nstart({});');
  const packaged = await write(
    "packages/shared/src/index.ts",
    'import { runApplication } from "@openknot-ts/wire";\nexport const start = (app: unknown) => runApplication(app);',
  );
  const viaPackage = await write("via-package.ts", 'import { start } from "shared";\nexport const again = start;');
  const packageResource = await write("packages/shared/src/resource.ts", 'export { ports } from "../../../ports.ts";');
  const viaSubpath = await write("via-subpath.ts", 'export { ports } from "shared/resource.ts";');
  const viaType = await write("via-type.ts", 'export type * from "shared";');
  const typesOnly = await write(
    "types-only.ts",
    'import type { Provider } from "@openknot-ts/wire";\nexport type Shape = Provider<unknown, never, "unit", {}>;',
  );
  const scoped = await write(
    "scoped.ts",
    'import { gateway } from "@openknot-ts/acme-gateway";\nexport const router = gateway({ requirements: {} });',
  );
  const scopedTypes = await write(
    "scoped-types.ts",
    'import type { gateway } from "@openknot-ts/acme-gateway";\nexport type Gateway = typeof gateway;',
  );
  const unrelated: string[] = [];
  for (let i = 0; i < 20; i++) {
    unrelated.push(
      await write(
        `unrelated${i}.ts`,
        `import { resource } from "@openknot-ts/wire";\nimport { z } from "external";\nexport const item${i} = resource({ initialize() { z(${i}); } });`,
      ),
    );
  }
  const files = [
    main,
    ports,
    wrapper,
    consumer,
    packaged,
    viaPackage,
    packageResource,
    viaSubpath,
    viaType,
    typesOnly,
    scoped,
    scopedTypes,
    ...unrelated,
  ];
  const { openFiles, possibleRoots } = targetIndex(files);
  // What loads a package of the OpenKnot scope is opened, whatever it declares, and what only takes its types is not.
  assert.deepEqual(
    new Set(openFiles),
    new Set([main, ports, wrapper, consumer, packaged, viaPackage, scoped, ...unrelated]),
  );
  assert.deepEqual(new Set(possibleRoots), new Set([main, wrapper, consumer, packaged, viaPackage]));
});

test("review: OpenKnot specifiers respect tsconfig paths", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "studio-index-paths-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(
    join(root, "tsconfig.json"),
    JSON.stringify({ compilerOptions: { paths: { "@openknot-ts/flow": ["./local.ts"] } } }),
  );
  const local = join(root, "local.ts");
  const consumer = join(root, "main.ts");
  await writeFile(local, 'import { expose } from "@openknot-ts/flow/wire"; export const custom = expose;');
  await writeFile(consumer, 'import { custom } from "@openknot-ts/flow"; export const entry = custom({});');
  assert.ok(targetIndex([local, consumer]).possibleRoots.includes(consumer));
});

test("a file takes the paths of the configuration that lists it, which another one may only refer to", async (t) => {
  for (const [solution, reference] of [
    ["tsconfig.json", "./tsconfig.app.json"],
    ["tsconfig.json", "./app"],
    ["jsconfig.json", "./tsconfig.app.json"],
  ] as const) {
    const root = await mkdtemp(join(tmpdir(), "studio-index-references-"));
    t.after(() => rm(root, { recursive: true, force: true }));
    const config = reference === "./app" ? "app/tsconfig.json" : "tsconfig.app.json";
    const base = reference === "./app" ? ".." : ".";
    const sources = {
      [solution]: `{ "files": [], /* a solution */ "references": [{ "path": "./other" }, { "path": "${reference}" }], } // end`,
      "other/tsconfig.json": '{ "compilerOptions": { "composite": true, "paths": { "@/*": ["./*"] } }, "files": [] }',
      [config]: JSON.stringify({
        compilerOptions: { composite: true, paths: { "@/*": [`${base}/src/*`] } },
        include: [`${base}/src`],
      }),
      "src/start.ts":
        'import { runApplication } from "@openknot-ts/wire";\nexport const start = () => runApplication({});',
      "src/main.ts": 'import { start } from "@/start";\nstart();',
    };
    for (const [name, code] of Object.entries(sources)) {
      await mkdir(dirname(join(root, name)), { recursive: true });
      await writeFile(join(root, name), code);
    }
    const main = join(root, "src/main.ts");
    assert.ok(
      targetIndex([main, join(root, "src/start.ts")]).possibleRoots.includes(main),
      `${solution}, ${reference}`,
    );
  }
});

test("public OpenKnot APIs can be imported from local package sources", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "studio-index-local-api-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, "src"));
  await writeFile(join(root, "package.json"), JSON.stringify({ name: "@openknot-ts/behavior" }));
  await writeFile(
    join(root, "tsconfig.json"),
    JSON.stringify({ compilerOptions: { paths: { "@local/behavior": ["./src/index.ts"] } } }),
  );
  const entry = join(root, "src/index.ts");
  const example = join(root, "example.ts");
  const alias = join(root, "alias.ts");
  const typeOnly = join(root, "type-only.ts");
  await writeFile(entry, "export function model() {}");
  await writeFile(example, 'import { model } from "./src/index.js"; export const Role = model();');
  await writeFile(alias, 'import { model as create } from "@local/behavior"; export const Role = create();');
  await writeFile(typeOnly, 'import type { model } from "./src/index.js"; export type Model = typeof model;');
  const found = { openFiles: [entry, example, alias], possibleRoots: [example, alias] };
  assert.deepEqual(roots([entry, example, alias, typeOnly]), found);

  // A manifest that has no name says how the files below it are loaded: they are of the package all the same.
  await writeFile(join(root, "src/package.json"), JSON.stringify({ type: "module" }));
  assert.deepEqual(roots([entry, example, alias, typeOnly]), found);
});

test("a defineApplication definition alone is no possible root", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "studio-index-definition-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const app = join(root, "app.ts");
  await writeFile(
    app,
    'import { defineApplication } from "@openknot-ts/wire"; export const app = defineApplication({});',
  );
  const importer = join(root, "importer.ts");
  await writeFile(importer, 'import { app } from "./app.ts"; export const again = app;');
  assert.deepEqual(roots([app, importer]), { openFiles: [app], possibleRoots: [] });
  assert.deepEqual(await staticTargets(root), []);
});

/** A package that has the files that are given, each written under the folder of its name. */
async function packages(root: string, layout: Record<string, Record<string, string>>) {
  const paths: Record<string, string> = {};
  for (const [folder, sources] of Object.entries(layout)) {
    await mkdir(join(root, folder), { recursive: true });
    await writeFile(join(root, folder, "package.json"), "{}");
    for (const [name, code] of Object.entries(sources)) {
      paths[`${folder}/${name}`] = join(root, folder, `${name}.ts`);
      await writeFile(paths[`${folder}/${name}`]!, code);
    }
  }
  return paths;
}

test("the importers of a file are the files that import it at runtime, directly or not, and itself", async (t) => {
  const root = await temporaryWorkspace(t, "studio-index-importers-");
  const {
    "shared/shared": shared,
    "middle/middle": middle,
    "top/top": top,
    "types/types": typeOnly,
    "other/other": other,
  } = await packages(root, {
    shared: { shared: "export const value = 1;" },
    middle: { middle: 'import { value } from "../shared/shared.ts"; export const next = value;' },
    top: { top: 'import { next } from "../middle/middle.ts"; export const last = next;' },
    types: { types: 'import type { value } from "../shared/shared.ts"; export type Alias = typeof value;' },
    other: { other: "export const unrelated = 1;" },
  });
  const { importers } = targetIndex([shared!, middle!, top!, typeOnly!, other!]);
  assert.deepEqual([...importers([shared!])].sort(), [shared!, middle!, top!].sort());
  assert.deepEqual([...importers([other!])], [other!]);
});

test("a type-only import of a package does not hide what an import of it beside it can lead to", async (t) => {
  const root = await temporaryWorkspace(t, "studio-index-type-first-");
  const installed = join(root, "node_modules/launcher");
  await mkdir(installed, { recursive: true });
  await writeFile(
    join(installed, "package.json"),
    JSON.stringify({ name: "launcher", type: "module", main: "index.js" }),
  );
  await writeFile(join(installed, "index.js"), 'export { runApplication as start } from "@openknot-ts/wire";');
  const types = join(root, "a.ts");
  const main = join(root, "b.ts");
  await writeFile(types, 'import type { start } from "launcher"; export type Start = typeof start;');
  await writeFile(main, 'import { start } from "launcher"; start({});');
  for (const files of [
    [types, main],
    [main, types],
  ]) {
    assert.deepEqual(targetIndex(files).possibleRoots, [main], files.join());
  }
});

test("a parenthesized require reaches the startup wrapper even when the same module supplies types", async (t) => {
  const root = await temporaryWorkspace(t, "studio-index-require-");
  const start = join(root, "start.ts");
  const main = join(root, "main.ts");
  const types = join(root, "types.ts");
  await writeFile(
    start,
    'import { runApplication, defineApplication } from "@openknot-ts/wire"; export const start = () => runApplication(defineApplication({}));',
  );
  await writeFile(
    main,
    'import type { start } from "./start.ts"; export const launch: typeof start = require(("./start.ts")).start;',
  );
  await writeFile(types, 'import { type start } from "./start.ts"; export type Launch = typeof start;');
  const { possibleRoots, importers } = targetIndex([main, types, start]);
  assert.deepEqual(possibleRoots, [main, start]);
  assert.deepEqual(importers([start]), new Set([start, main]));
});

test("an indexed helper reaches runtime consumers through JavaScript barrels in either discovery order", async (t) => {
  const root = await temporaryWorkspace(t, "studio-index-js-barrels-");
  const {
    "shared/attach": attach,
    "pkg/ep": exposure,
    "pkg/other": other,
    "pkg/types": types,
  } = await packages(root, {
    shared: { attach: "export const attach = (access: unknown) => ({ access });" },
    pkg: {
      ep: 'export { attach as ep } from "../shared/barrel.js";',
      other: 'export { attach as other } from "../shared/relay.js";',
      types: 'import type { attach } from "../shared/barrel.js"; export type Attach = typeof attach;',
    },
  });
  const barrel = join(root, "shared/barrel.js");
  const relay = join(root, "shared/relay.js");
  await writeFile(barrel, 'import "./relay.js"; import { attach } from "./attach.ts"; export { attach };');
  await writeFile(relay, 'export { attach } from "./barrel.js";');

  const consumers = [exposure!, other!];
  for (const order of [consumers, [other!, exposure!]]) {
    const { importers } = targetIndex([...order, attach!, types!]);
    assert.deepEqual(importers([attach!]), new Set([attach!, barrel, relay, ...consumers]));
  }
});

test("a pattern of a configuration or of a package takes a name as it is written, whatever is in it", async (t) => {
  for (const name of ["$$ports", "ports$&"]) {
    for (const specifier of [`@/${name}`, `#lib/${name}`]) {
      const root = await temporaryWorkspace(t, "studio-pattern-");
      await writeFile(
        join(root, "package.json"),
        JSON.stringify({ type: "module", imports: { "#lib/*": { types: "./src/*.ts", default: "./dist/*.js" } } }),
      );
      await writeFile(join(root, "tsconfig.json"), '{ "compilerOptions": { "paths": { "@/*": ["./src/*"] } } }');
      await mkdir(join(root, "src"));
      const ports = join(root, "src", `${name}.ts`);
      const main = join(root, "main.ts");
      await writeFile(ports, 'export { runApplication } from "@openknot-ts/wire";');
      await writeFile(main, `import { runApplication } from "${specifier}"; runApplication({});`);
      assert.deepEqual(roots([ports, main]).possibleRoots, [ports, main], specifier);
    }
  }
});
