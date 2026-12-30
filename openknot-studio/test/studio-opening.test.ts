import { texts } from "../src/texts/index.ts";
import { skip } from "./fixtures/blueprint-page.ts";
import { hostPage } from "./fixtures/host-page.ts";
import { connectStudio, repositoryPath, serverPath } from "./fixtures/studio.ts";
import { build } from "esbuild";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright-core";

type Call = { name: string; arguments?: Record<string, unknown> };

type Workspace = Awaited<ReturnType<typeof connectWorkspace>>;

/** A connection to this repository's server, which every Studio that is opened on it shares, and which has read nothing before. */
async function connectWorkspace(t: { after(run: () => unknown): void }) {
  const cache = await mkdtemp(join(tmpdir(), "studio-opening-"));
  const { client } = await connectStudio({
    command: process.execPath,
    args: [serverPath],
    cwd: repositoryPath,
    env: { XDG_CACHE_HOME: cache },
  });
  t.after(async () => {
    await client.close();
    await rm(cache, { recursive: true, force: true });
  });
  const resource = await client.readResource({ uri: "ui://openknot/studio.html" });
  const content = resource.contents[0];
  assert.ok(content && "text" in content);
  return { client, html: content.text };
}

/** Studio of this repository's server in a browser host: `hold` may keep back the answer to a call, by what it is asked. */
async function openStudioOnWorkspace(
  t: { after(run: () => unknown): void },
  { client, html }: Workspace,
  hold?: (call: Call) => Promise<void>,
) {
  const host = (
    await build({
      entryPoints: [fileURLToPath(new URL("./fixtures/host.ts", import.meta.url))],
      bundle: true,
      format: "iife",
      write: false,
    })
  ).outputFiles[0]!.text;
  const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH ?? "/usr/bin/google-chrome" });
  t.after(() => browser.close());
  const page = await hostPage(browser);
  await page.exposeFunction("receiveTool", async (call: Call) => {
    await hold?.(call);
    return client.callTool(call, undefined, { timeout: 180_000 });
  });
  await page.exposeFunction("receiveLink", () => ({}));
  await page.exposeFunction("receiveMessage", () => ({}));
  await page.exposeFunction("receiveContext", () => {});
  await page.exposeFunction("receiveDisplayMode", () => {});
  await page.addScriptTag({ content: host });
  const start = performance.now();
  const result = await client.callTool({ name: "graph", arguments: {} }, undefined, { timeout: 180_000 });
  assert.notEqual(result.isError, true);
  await page.evaluate((args) => openStudio(...args), [
    html,
    result,
    {},
    { serverTools: {}, openLinks: {} },
  ] as Parameters<typeof openStudio>);
  return { studio: page.frameLocator("iframe"), start };
}

/** The seconds from `start` that the shell, the graph and the chooser of a Studio that is opened take. */
async function timeOpening(studio: Awaited<ReturnType<typeof openStudioOnWorkspace>>["studio"], start: number) {
  await studio.locator("#stage").waitFor({ state: "visible", timeout: 180_000 });
  const shell = performance.now() - start;
  await studio.locator("#stage .node:not(.inactive)").first().waitFor({ state: "visible", timeout: 180_000 });
  const graph = performance.now() - start;
  assert.ok(shell < graph, "the shell appears before the graph");
  await studio.locator("#containers option:not([value=''])").first().waitFor({ state: "attached", timeout: 180_000 });
  const chooser = performance.now() - start;
  return `shell=${shell.toFixed(0)}, graph=${graph.toFixed(0)}, chooser=${chooser.toFixed(0)}`;
}

test("studio_graph of the workspace reports its timings, cold and warm", { skip, timeout: 240_000 }, async (t) => {
  const { client } = await connectWorkspace(t);
  const times: string[] = [];
  for (const run of ["cold", "warm"]) {
    const start = performance.now();
    const result = await client.callTool({ name: "studio_graph", arguments: {} }, undefined, { timeout: 180_000 });
    assert.notEqual(result.isError, true);
    times.push(`${run}=${(performance.now() - start).toFixed(0)}`);
  }
  t.diagnostic(`studio_graph ms: ${times.join(", ")}`);
});

test(
  "opening Studio on the workspace reports shell, graph and chooser timings, cold and warm",
  { skip, timeout: 280_000 },
  async (t) => {
    const workspace = await connectWorkspace(t);
    for (const run of ["cold", "warm"]) {
      const { studio, start } = await openStudioOnWorkspace(t, workspace);
      t.diagnostic(`opening ${run} ms: ${await timeOpening(studio, start)}`);
    }
  },
);

test(
  "the graph is drawn while the containers are being found, and the chooser fills when they are",
  { skip, timeout: 240_000 },
  async (t) => {
    const list = Promise.withResolvers<void>();
    const asked = Promise.withResolvers<void>();
    // A test that ends before the list is released must not leave the page waiting for it.
    t.after(() => list.resolve());
    const { studio } = await openStudioOnWorkspace(t, await connectWorkspace(t), async (call) => {
      if (call.name === "studio_containers") {
        asked.resolve();
        await list.promise;
      }
    });
    await studio.locator("#stage .node:not(.inactive)").first().waitFor({ state: "visible", timeout: 180_000 });
    await asked.promise;
    const chooser = studio.locator("#containers");
    await studio.locator("#containers option").first().waitFor({ state: "attached" });
    assert.deepEqual(await chooser.locator("option").allTextContents(), [texts.studio.findingContainers]);
    assert.equal(await chooser.isDisabled(), true);
    list.resolve();
    await studio.locator("#containers option:not([value=''])").first().waitFor({ state: "attached", timeout: 180_000 });
    assert.equal((await chooser.locator("option").first().textContent()) ?? "", texts.blueprint.picker.all);
    assert.equal(await chooser.isDisabled(), false);
  },
);
