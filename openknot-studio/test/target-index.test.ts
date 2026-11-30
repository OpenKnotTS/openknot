import { targetIndex } from "../src/target-index.ts";
import { moduleManifest, staticTargets, temporaryWorkspace } from "./fixtures/workspace.ts";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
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
  assert.deepEqual(roots([main, start, fallback, unrelated]), {
    openFiles: [main, start],
    possibleRoots: [main, start],
  });
  const targets = await staticTargets(root);
  assert.ok(
    targets.some(({ application }) => application.file === "main.ts" && application.id.startsWith("static:app:")),
  );
});

test("only files that reach a root API of OpenKnot are opened or become candidate roots", async (t) => {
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
    ...unrelated,
  ];
  const { openFiles, possibleRoots } = targetIndex(files);
  assert.deepEqual(new Set(openFiles), new Set([main, ports, wrapper, consumer, packaged, viaPackage]));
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
  assert.deepEqual(roots([entry, example, alias, typeOnly]), {
    openFiles: [entry, example, alias],
    possibleRoots: [example, alias],
  });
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
  assert.deepEqual(roots([app, importer]), { openFiles: [], possibleRoots: [] });
  assert.deepEqual(await staticTargets(root), []);
});

test("the importers of a file are the files that import it at runtime, directly or not, and itself", async (t) => {
  const root = await temporaryWorkspace(t, "studio-index-importers-");
  const [shared, middle, top, typeOnly, other] = ["shared", "middle", "top", "type-only", "other"].map((name) =>
    join(root, `${name}.ts`),
  );
  await writeFile(shared!, "export const value = 1;");
  await writeFile(middle!, 'import { value } from "./shared.ts"; export const next = value;');
  await writeFile(top!, 'import { next } from "./middle.ts"; export const last = next;');
  await writeFile(typeOnly!, 'import type { value } from "./shared.ts"; export type Alias = typeof value;');
  await writeFile(other!, "export const unrelated = 1;");
  const { importers } = targetIndex([shared!, middle!, top!, typeOnly!, other!]);
  assert.deepEqual([...importers([shared!])].sort(), [shared!, middle!, top!].sort());
  assert.deepEqual([...importers([other!])], [other!]);
});
