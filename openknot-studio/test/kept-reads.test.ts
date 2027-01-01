import { containersInChild, graphInChild, keptSelection, stopAnalyses } from "../src/plan-analysis.ts";
import { texts } from "../src/texts/index.ts";
import { definition, openPage } from "./fixtures/blueprint-page.ts";
import { directory } from "./fixtures/chat.ts";
import { skip, startBrowser } from "./fixtures/host-page.ts";
import { temporaryWorkspace } from "./fixtures/workspace.ts";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import type { TestContext } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { gunzipSync, gzipSync } from "node:zlib";

const flow = `import { expose } from "@openknot-ts/flow";
import { provideFlow } from "@openknot-ts/flow/wire";
import { defineApplication, runApplication } from "@openknot-ts/wire";
export const flow = provideFlow([expose({})]);
runApplication(defineApplication({ modules: [flow] }));
`;
const signal = () => new AbortController().signal;

async function workspace(t: TestContext) {
  const root = await temporaryWorkspace(t, "kept-reads-");
  await writeFile(join(root, "app.ts"), flow);
  return root;
}

test("what was read of a workspace outlives the process that read it, for as long as the workspace is what it was", async (t) => {
  const root = await workspace(t);
  assert.equal(await keptSelection(root, {}), undefined);

  const read = (await graphInChild(root, undefined, signal())).structuredContent;
  assert.ok("selectedApplicationId" in read);
  const applicationId = read.selectedApplicationId;
  // The first target is the one that has its ID.
  assert.deepEqual(await keptSelection(root, {}), { graph: read, current: true });
  assert.deepEqual(await keptSelection(root, { applicationId }), { graph: read, current: true });

  const { containers } = await containersInChild(root, applicationId, signal());
  const [{ id: container }] = containers as [(typeof containers)[number]];
  stopAnalyses();
  const kept = await keptSelection(root, { applicationId, container });
  assert.deepEqual(kept?.containers, containers);
  assert.equal(kept?.container?.app?.location?.declaration, container);
  assert.equal(kept?.current, true);
  assert.deepEqual(await keptSelection(root, { applicationId, container: "missing" }), {
    graph: read,
    containers,
    current: false,
  });

  // A process that is started for it answers what was kept, and reads no workspace.
  assert.deepEqual((await graphInChild(root, applicationId, signal())).structuredContent, read);
});

test("an edit leaves what was read last to be shown, as what the workspace was, until it is read again", async (t) => {
  const root = await workspace(t);
  const before = (await graphInChild(root, undefined, signal())).structuredContent;
  await writeFile(join(root, "app.ts"), `// moved\n${flow}`);
  assert.deepEqual(await keptSelection(root, {}), { graph: before, current: false });

  const after = (await graphInChild(root, undefined, signal())).structuredContent;
  assert.notDeepEqual(after, before);
  assert.deepEqual(await keptSelection(root, {}), { graph: after, current: true });
});

test("the graph of a Flow is there to be shown when the read was ended before its containers were found", async (t) => {
  const root = await workspace(t);
  const read = (await graphInChild(root, undefined, signal())).structuredContent;
  assert.ok("selectedApplicationId" in read);
  stopAnalyses();
  const selection = { applicationId: read.selectedApplicationId, container: "not found yet" };
  assert.deepEqual(await keptSelection(root, selection), { graph: read, current: false });
});

/** Write what was kept again, as another Studio would have. */
async function rewriteKept(change: Record<string, unknown>) {
  const reads = join(process.env.XDG_CACHE_HOME!, "openknot-studio", "reads");
  for (const name of await readdir(reads)) {
    const path = join(reads, name);
    const kept = JSON.parse(gunzipSync(await readFile(path)).toString()) as object;
    await writeFile(path, gzipSync(JSON.stringify({ ...kept, ...change })));
  }
}

test("what another Studio read is there to be shown, until this one has read the workspace", async (t) => {
  const root = await workspace(t);
  const read = (await graphInChild(root, undefined, signal())).structuredContent;
  await rewriteKept({ maker: "another" });
  assert.deepEqual(await keptSelection(root, {}), { graph: read, current: false });
  await graphInChild(root, undefined, signal());
  assert.deepEqual(await keptSelection(root, {}), { graph: read, current: true });
});

test("what was kept in another format is not used", async (t) => {
  const root = await workspace(t);
  await graphInChild(root, undefined, signal());
  await rewriteKept({ format: 0 });
  assert.equal(await keptSelection(root, {}), undefined);
});

test("a change of what Git ignores is a change of the workspace", async (t) => {
  const root = await workspace(t);
  execFileSync("git", ["init", "--quiet"], { cwd: root });
  await writeFile(join(root, ".gitignore"), "node_modules\n");
  await graphInChild(root, undefined, signal());
  assert.equal((await keptSelection(root, {}))?.current, true);
  await writeFile(join(root, ".gitignore"), "node_modules\napp.ts\n");
  assert.equal((await keptSelection(root, {}))?.current, false);
});

test("what cannot be read of the cache is read of the workspace again", async (t) => {
  const root = await workspace(t);
  const read = await graphInChild(root, undefined, signal());
  const reads = join(process.env.XDG_CACHE_HOME!, "openknot-studio", "reads");
  await Promise.all((await readdir(reads)).map((name) => writeFile(join(reads, name), "cut")));
  assert.equal(await keptSelection(root, {}), undefined);
  assert.deepEqual(await graphInChild(root, undefined, signal()), read);
  assert.equal((await keptSelection(root, {}))?.current, true);
});

describe("The page with what was kept", { skip }, () => {
  let started: Awaited<ReturnType<typeof startBrowser>>;
  before(async () => {
    started = await startBrowser();
  });
  after(() => started?.browser.close());

  const id = "static:flow:app.ts";
  const keptOf = (name: string, current: boolean) => ({
    current,
    containers: [],
    graph: {
      applications: [{ id, name: "flow", kind: "flow" as const, file: "app.ts", line: 1 }],
      selectedApplicationId: id,
      descriptionGraph: { root: "/", definitions: [definition(1, "expose", name)], problems: [] },
    },
  });

  test("the graph of a workspace that is what it was is drawn, and nothing is read", async (t) => {
    const { studio, state } = await openPage(started, t, { definitions: [], kept: keptOf("remembered", true) });
    await studio.locator("#stage .node:not(.inactive)", { hasText: "remembered" }).first().waitFor();
    assert.deepEqual(state.graphCalls, []);
    assert.equal(await studio.locator("#notice").isHidden(), true);
  });

  test("the graph of a workspace that has changed is drawn while the workspace is read, and is replaced", async (t) => {
    const { studio, state } = await openPage(started, t, { definitions: [definition(1, "expose", "fresh")] });
    const drawn = (name: string) => studio.locator("#stage .node:not(.inactive)", { hasText: name }).first();
    await drawn("fresh").waitFor();
    const held = Promise.withResolvers<void>();
    state.gate = held.promise;
    state.chat.keep(keptOf("remembered", false));
    state.chat.turn({ directory: `${directory}/other` });

    await drawn("remembered").waitFor();
    assert.equal(await studio.locator("#stage").getAttribute("aria-busy"), "true");
    assert.ok((await studio.locator("#notice").textContent())?.startsWith(texts.studio.updating));
    held.resolve();
    await drawn("fresh").waitFor();
    await studio.locator('#stage[aria-busy="false"]').waitFor();
    assert.equal(await drawn("remembered").count(), 0);
  });

  test("a container that was not kept is drawn when it is read, and its Flow until then", async (t) => {
    const container = {
      id: "one",
      name: "one",
      file: "app.ts",
      line: 1,
      launch: { file: "app.ts", anchor: "main", name: "one" },
      graph: { definitions: [definition(1, "expose", "contained")], problems: [] },
    };
    const { studio, state } = await openPage(started, t, {
      definitions: [definition(1, "expose", "fresh")],
      containers: [container],
    });
    const drawn = (name: string) => studio.locator("#stage .node:not(.inactive)", { hasText: name }).first();
    await drawn("fresh").waitFor();
    const held = Promise.withResolvers<void>();
    state.gate = held.promise;
    const { graph } = keptOf("remembered", false);
    state.chat.keep({ current: false, graph });
    state.chat.turn({ directory: `${directory}/other`, selection: { applicationId: id, container: "one" } });

    await drawn("remembered").waitFor();
    assert.ok((await studio.locator("#notice").textContent())?.startsWith(texts.studio.updating));
    held.resolve();
    await drawn("contained").waitFor();
    assert.equal(await studio.locator("#containers").inputValue(), "one");
  });

  test("a container that the chat goes to while the page asks for what was kept is the one that is drawn", async (t) => {
    const container = {
      id: "one",
      name: "one",
      file: "app.ts",
      line: 1,
      launch: { file: "app.ts", anchor: "main", name: "one" },
      graph: { definitions: [definition(1, "expose", "contained")], problems: [] },
    };
    const applications = ["first", "second"].map((name) => ({
      id: `static:flow:${name}.ts`,
      name,
      kind: "flow" as const,
      file: `${name}.ts`,
      line: 1,
    }));
    const applicationId = applications[1]!.id;
    const { studio, state } = await openPage(started, t, {
      applications,
      definitions: [definition(1, "expose", "fresh")],
      containers: [container],
    });
    const held = Promise.withResolvers<void>();
    state.keptGate = held.promise;
    const { graph } = keptOf("remembered", true);
    state.chat.keep({ current: true, graph: { ...graph, applications, selectedApplicationId: applicationId } });
    await studio.locator("#application").selectOption(applicationId);
    await studio.locator('#stage[aria-busy="true"]').waitFor();
    const asked = state.chat.calls.length;
    state.chat.turn({ directory, selection: { applicationId, container: "one" } });
    // The page has been told of the container once it asks again.
    for (let tries = 0; state.chat.calls.length < asked + 2; tries++) {
      assert.ok(tries < 160, "the page goes on asking what it shows");
      await sleep(50);
    }
    held.resolve();
    await studio.locator("#stage .node:not(.inactive)", { hasText: "contained" }).first().waitFor();
    assert.equal(await studio.locator("#containers").inputValue(), "one");
  });
});
