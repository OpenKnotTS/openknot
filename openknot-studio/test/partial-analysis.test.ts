import { containersInChild, graphInChild, keptSelection, stopAnalyses } from "../src/plan-analysis.ts";
import { applicationGraph, flowGraph } from "./fixtures/containers.ts";
import { files } from "./fixtures/discovery.ts";
import { packageManifest, temporaryWorkspace } from "./fixtures/workspace.ts";
import assert from "node:assert/strict";
import { readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import type { TestContext } from "node:test";
import { gunzipSync, gzipSync } from "node:zlib";

const header = `import { expose } from "@openknot-ts/flow";
import { provideFlow } from "@openknot-ts/flow/wire";
import { defineApplication, runApplication } from "@openknot-ts/wire";
`;
const flow = `${header}export const flow = provideFlow([expose({})]);
runApplication(defineApplication({ modules: [flow] }));
`;
const signal = () => new AbortController().signal;
const idOf = (name: string) => `static:flow:${name}/app.ts:flow:1`;

/** A workspace of packages that have nothing of each other: each has a Flow, a launch of it and a configuration of its own. */
async function workspace(t: TestContext, ...names: string[]) {
  const root = await temporaryWorkspace(t, "partial-analysis-");
  for (const name of names) {
    await files(root, {
      [`${name}/package.json`]: packageManifest({ name }),
      [`${name}/tsconfig.json`]: JSON.stringify({ extends: "../tsconfig.json", include: ["**/*.ts"] }),
      [`${name}/app.ts`]: flow,
    });
  }
  return root;
}

/** Write a mark in the graph that was kept of a target: an answer that has it was taken as it was kept, and read from no source. */
async function markKept(applicationId: string) {
  const reads = join(process.env.XDG_CACHE_HOME!, "openknot-studio", "reads");
  for (const name of await readdir(reads)) {
    const path = join(reads, name);
    const kept = JSON.parse(gunzipSync(await readFile(path)).toString()) as {
      answer?: { content?: unknown; structuredContent?: { selectedApplicationId?: string } };
    };
    if (kept.answer?.structuredContent?.selectedApplicationId === applicationId) {
      kept.answer.content = [{ type: "text", text: "kept" }];
      await writeFile(path, gzipSync(JSON.stringify(kept)));
    }
  }
}
const marked = { content: [{ type: "text", text: "kept" }] };

test("a change in one package is read there, and what was kept of another package is taken as it was", async (t) => {
  const root = await workspace(t, "a", "b");
  const [a, b] = [idOf("a"), idOf("b")];
  const before = await graphInChild(root, a, signal());
  const other = await graphInChild(root, b, signal());
  const containers = await containersInChild(root, a, signal());
  stopAnalyses();
  await markKept(a);

  await writeFile(join(root, "b/app.ts"), `${flow}export const more = expose({});\n`);
  assert.equal((await keptSelection(root, { applicationId: a }))?.current, false);
  // The package that changed has nothing of the first: its graph is the one that was kept, which holds again.
  assert.deepEqual(await graphInChild(root, a, signal()), { ...before, ...marked });
  assert.deepEqual(await containersInChild(root, a, signal()), containers);
  assert.equal((await keptSelection(root, { applicationId: a }))?.current, true);

  const changed = await graphInChild(root, b, signal());
  assert.notDeepEqual(changed, other);
  assert.deepEqual(changed, await applicationGraph(root, b));
  assert.equal((await keptSelection(root, { applicationId: b }))?.current, true);
});

test("a target that appears elsewhere is listed by what was kept, which is read from no source", async (t) => {
  const root = await workspace(t, "a", "b");
  const a = idOf("a");
  const before = await graphInChild(root, a, signal());
  stopAnalyses();
  await markKept(a);

  await writeFile(join(root, "b/more.ts"), `${header}export const second = provideFlow([expose({})]);\n`);
  const after = await graphInChild(root, a, signal());
  assert.deepEqual(after.content, marked.content);
  const fresh = (await applicationGraph(root, a)).structuredContent;
  assert.ok(fresh.applications.some(({ id }) => id === "static:flow:b/more.ts:second:1"));
  assert.deepEqual(after.structuredContent, fresh);
  assert.notDeepEqual(after.structuredContent, before.structuredContent);
});

test("a target that no read held is described by a read of its own packages", async (t) => {
  const root = await workspace(t, "a", "b", "c");
  await graphInChild(root, idOf("a"), signal());
  stopAnalyses();
  // The read that follows the change holds the package that changed, and is asked for a target of another one.
  await writeFile(join(root, "b/app.ts"), `${flow}export const more = expose({});\n`);
  for (const name of ["c", "b", "a"]) {
    assert.deepEqual(await graphInChild(root, idOf(name), signal()), await applicationGraph(root, idOf(name)), name);
  }
});

test("a launch that appears in another package and wires a Flow is a container of it", async (t) => {
  const root = await workspace(t, "a", "b");
  const a = idOf("a");
  await graphInChild(root, a, signal());
  const before = await containersInChild(root, a, signal());
  assert.deepEqual(
    before.containers.map(({ file }) => file),
    ["a/app.ts"],
  );
  stopAnalyses();

  await writeFile(
    join(root, "b/start.ts"),
    `import { defineApplication, runApplication } from "@openknot-ts/wire";
import { flow } from "../a/app.ts";
runApplication(defineApplication({ modules: [flow] }));
`,
  );
  const after = await containersInChild(root, a, signal());
  assert.deepEqual(
    after.containers.map(({ file }) => file),
    ["a/app.ts", "b/start.ts"],
  );
  const fresh = await flowGraph(root, a);
  assert.deepEqual(
    after.containers,
    fresh.containers.map(({ graph: _graph, ...container }) => container),
  );
});

test("a change of a manifest is a read of all the workspace, which tells what a read of it tells", async (t) => {
  const root = await workspace(t, "a", "b");
  const [a, b] = [idOf("a"), idOf("b")];
  await graphInChild(root, a, signal());
  await graphInChild(root, b, signal());
  stopAnalyses();
  await markKept(a);

  await writeFile(join(root, "b/package.json"), packageManifest({ name: "renamed" }));
  const after = await graphInChild(root, a, signal());
  assert.notDeepEqual(after.content, marked.content);
  assert.deepEqual(after, await applicationGraph(root, a));
  assert.deepEqual(await graphInChild(root, b, signal()), await applicationGraph(root, b));
});
