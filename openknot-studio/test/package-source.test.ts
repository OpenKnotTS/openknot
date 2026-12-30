import { blueprintDiff } from "../src/blueprint-diff.ts";
import { flowGraph, applicationGraph } from "./fixtures/containers.ts";
import { temporaryWorkspace } from "./fixtures/workspace.ts";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, symlink, utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { TestContext } from "node:test";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const run = promisify(execFile);
const root = fileURLToPath(new URL("../..", import.meta.url));
const tsc = fileURLToPath(new URL("../node_modules/typescript/bin/tsc", import.meta.url));

const exposures = `import { success } from "@openknot-ts/behavior";
import { command, expose, guard } from "@openknot-ts/flow";
export const access = guard()({ run() { return success(); } });
const handler = command()({ run() { return success(1); } });
export const readExposure = expose({ handler, guards: { access } });
export const writeExposure = expose({ handler, guards: { access } });
`;

/** An application that consumes a workspace package through its build output, as the Modular example does. */
async function consumer(t: TestContext, prefix: string, declarationMap: boolean) {
  const app = await temporaryWorkspace(t, prefix);
  const lib = join(app, "lib");
  await mkdir(join(lib, "src"), { recursive: true });
  await mkdir(join(lib, "node_modules/@openknot-ts"), { recursive: true });
  for (const name of ["wire", "flow", "behavior"]) {
    await symlink(join(root, `openknot-${name}`), join(lib, `node_modules/@openknot-ts/${name}`));
  }
  await symlink(lib, join(app, "node_modules/studio-lib"));
  // Each package declares what it uses, as pnpm requires of it.
  await writeFile(
    join(app, "package.json"),
    JSON.stringify({ type: "module", dependencies: { "@openknot-ts/flow": "*", "studio-lib": "*" } }),
  );
  await writeFile(
    join(lib, "package.json"),
    JSON.stringify({
      name: "studio-lib",
      type: "module",
      dependencies: { "@openknot-ts/flow": "*" },
      exports: { ".": { types: "./dist/index.d.ts", import: "./dist/index.js" } },
    }),
  );
  await writeFile(join(lib, "src/index.ts"), 'export * from "./exposures.ts";\n');
  await writeFile(join(lib, "src/exposures.ts"), exposures);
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
        declarationMap,
        types: [],
      },
      include: ["src"],
    }),
  );
  await writeFile(
    join(app, "main.ts"),
    [
      'import { defineApplication, runApplication } from "@openknot-ts/wire";',
      'import { readExposure, writeExposure } from "studio-lib";',
      "runApplication(defineApplication({ inputs: [readExposure, writeExposure] }));",
      "",
    ].join("\n"),
  );
  await run(process.execPath, [tsc, "-p", join(lib, "tsconfig.json")]);
  return { app, source: join(lib, "src/exposures.ts") };
}

async function compare(
  t: TestContext,
  declarationMap: boolean,
  edit: (source: string, text: string) => Promise<void>,
  patched: string,
) {
  const before = await consumer(t, "package-source-base-", declarationMap);
  const after = await consumer(t, "package-source-preview-", declarationMap);
  await edit(after.source, patched);
  const selected = (await applicationGraph(before.app)).structuredContent;
  assert.ok("selectedApplicationId" in selected && selected.selectedApplicationId);
  assert.ok(selected.descriptionGraph?.definitions.some(({ names }) => names.includes("readExposure")));
  return blueprintDiff(before.app, after.app, before.app, selected.selectedApplicationId, [
    { status: "M", path: "lib/src/exposures.ts" },
  ]);
}

const generic = "Runtime behavior, data-dependent behavior, and project tests still need verification.";

// A package is built with declaration maps, or with only the source maps of its JavaScript.
for (const [kind, declarationMap] of [
  ["declaration maps", true],
  ["JavaScript source maps", false],
] as const) {
  test(`a source edit that shifts lines leaves a package's stale build output out of the graph diff (${kind})`, async (t) => {
    const shifted = "// a comment\n" + exposures;
    // The source is newer than its build output, and positions in the old declaration maps no longer match.
    const newer = await compare(t, declarationMap, (file, text) => writeFile(file, text), shifted);
    assert.deepEqual(newer.changes, []);
    assert.deepEqual(newer.guards, []);
    assert.deepEqual(newer.pending, [generic]);
    // The source is older than its build output: nothing may depend on the modification times.
    const older = await compare(
      t,
      declarationMap,
      async (file, text) => {
        await writeFile(file, text);
        await utimes(file, new Date(1_000_000_000_000), new Date(1_000_000_000_000));
      },
      shifted,
    );
    assert.deepEqual(older.changes, []);
    assert.deepEqual(older.guards, []);
    assert.deepEqual(older.pending, [generic]);
  });

  test(`removing a guard from a package that is read through its build output reports only that guard change (${kind})`, async (t) => {
    const report = await compare(
      t,
      declarationMap,
      (file, text) => writeFile(file, text),
      exposures.replace("expose({ handler, guards: { access } })", "expose({ handler })"),
    );
    assert.deepEqual(
      report.changes.map(({ label, status }) => `${status} ${label}`),
      ["modified readExposure"],
    );
    assert.deepEqual(
      report.guards.map(({ id, label, description, before }) => [id, label, description, before?.line]),
      [["guard-1", "readExposure · access", "Guard attachment changed", 5]],
    );
    assert.deepEqual(report.pending, [generic]);
  });

  test(`the graph of a package read through its build output follows the current source without a rebuild (${kind})`, async (t) => {
    const { app, source } = await consumer(t, "package-source-live-", declarationMap);
    const located = async (text: string) => {
      const node = (
        (await applicationGraph(app)).structuredContent as {
          descriptionGraph?: { definitions: { names: string[]; location?: { file: string; line: number } }[] };
        }
      ).descriptionGraph?.definitions.find(({ names }) => names.includes("readExposure"));
      assert.equal(node?.location?.file, source);
      assert.equal(
        node.location.line,
        text.split("\n").findIndex((line) => line.startsWith("export const readExposure")) + 1,
      );
    };
    await located(exposures);
    const shifted = "// shifted\n\n" + exposures;
    await writeFile(source, shifted);
    await located(shifted);
  });
}

// A package whose build is CommonJS has the default export of its ESM source as `exports.default`.
for (const [kind, declarationMap] of [
  ["declaration maps", true],
  ["JavaScript source maps", false],
] as const) {
  test(`the default export of a CommonJS build is found in its source (${kind})`, async (t) => {
    const app = await temporaryWorkspace(t, "package-source-default-");
    const lib = join(app, "lib");
    await mkdir(join(lib, "src"), { recursive: true });
    await symlink(join(app, "node_modules"), join(lib, "node_modules"));
    await symlink(lib, join(app, "node_modules/studio-default"));
    await writeFile(
      join(lib, "package.json"),
      JSON.stringify({ name: "studio-default", main: "./dist/index.js", types: "./dist/index.d.ts" }),
    );
    await writeFile(
      join(lib, "tsconfig.json"),
      JSON.stringify({
        compilerOptions: {
          module: "NodeNext",
          declaration: true,
          declarationMap,
          sourceMap: true,
          noCheck: true,
          rootDir: "src",
          outDir: "dist",
          types: [],
          skipLibCheck: true,
        },
        include: ["src"],
      }),
    );
    const source = join(lib, "src/index.ts");
    await writeFile(source, 'import { unit } from "@openknot-ts/wire";\nexport default unit({ factory: () => 1 });\n');
    await writeFile(
      join(app, "main.ts"),
      'import { defineApplication, runApplication } from "@openknot-ts/wire";\nimport { expose } from "@openknot-ts/flow";\nimport part from "studio-default";\nconst entry = expose({});\nrunApplication(defineApplication({ inputs: [entry], modules: [part] }));\n',
    );
    await run(process.execPath, [tsc, "-p", join(lib, "tsconfig.json")]);
    // The launch uses the Flow of its package, and the default export is a node of its container.
    const definitions = (await flowGraph(app)).containers[0]?.graph.definitions;
    const unit = definitions?.find(({ kind }) => kind === "unit");
    assert.equal(unit?.location?.file, source);
    assert.equal(unit.location.line, 2);
  });
}
