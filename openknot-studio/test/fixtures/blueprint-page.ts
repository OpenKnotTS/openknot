import { hostSettings } from "./settings.ts";
import { connectStudio } from "./studio.ts";
import type {
  McpUiHostCapabilities,
  McpUiMessageRequest,
  McpUiUpdateModelContextRequest,
} from "@modelcontextprotocol/ext-apps/app-bridge";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { build } from "esbuild";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright-core";
import type { Browser } from "playwright-core";

const executablePath = process.env.CHROME_PATH ?? "/usr/bin/google-chrome";
/** What a suite that needs a browser says when there is none to run it. */
export const skip = !existsSync(executablePath) && "set CHROME_PATH to run against a Chrome executable";

type Definition = {
  id: number;
  kind: string;
  names: string[];
  binding: "unknown";
  lifetime: "unknown";
  dependencies: { name: string; id: number; optional: boolean }[];
  references: number[];
  decorations: [];
  location: { file: string; line: number; uri: string; declaration: string; source: string };
};
/** A declaration of a graph that a host answers with, by its kind and name, and what it requires. */
export const definition = (id: number, kind: string, name: string, requires: number[] = [], line = id): Definition => ({
  id,
  kind,
  names: [name],
  binding: "unknown",
  lifetime: "unknown",
  dependencies: requires.map((required) => ({ name: "requires", id: required, optional: false })),
  references: [],
  decorations: [],
  location: {
    file: `/app.ts`,
    line,
    uri: `file:///app.ts#L${line}`,
    declaration: name,
    source: `const ${name} = ${kind}({\n  run() {},\n});`,
  },
});

/** The browser, and the page of Studio that a host shows in it. */
export async function startBrowser() {
  const { client } = await connectStudio();
  let html: string;
  try {
    const resource = await client.readResource({ uri: "ui://openknot/studio.html" });
    const page = resource.contents[0];
    assert.ok(page && "text" in page);
    html = page.text;
  } finally {
    await client.close();
  }
  const host = (
    await build({
      entryPoints: [fileURLToPath(new URL("./host.ts", import.meta.url))],
      bundle: true,
      format: "iife",
      write: false,
    })
  ).outputFiles[0]!.text;
  return { browser: await chromium.launch({ executablePath }), html, host };
}

/** The page of Studio in a host that answers with the graph, and records what the page tells it. */
export async function openPage(
  started: { browser: Browser; html: string; host: string },
  t: { after(run: () => unknown): void },
  options: {
    definitions: Definition[];
    capabilities?: McpUiHostCapabilities;
    /** The capabilities that the host has, and no others. */
    exactly?: McpUiHostCapabilities;
    height?: number;
    /** What the host says when it does not take the context, if it does not. */
    contextError?: string;
  },
) {
  const page = await started.browser.newPage({ viewport: { width: 1500, height: options.height ?? 900 } });
  t.after(() => page.close());
  page.setDefaultTimeout(8000);
  const state = {
    /** What the host answers with, which a test may change before the page reads the graph again. */
    definitions: options.definitions,
    contexts: [] as McpUiUpdateModelContextRequest["params"][],
    messages: [] as McpUiMessageRequest["params"][],
    contextError: options.contextError ?? "",
  };
  const applications = [{ id: "static:flow:app.ts", name: "flow", kind: "flow", file: "app.ts", line: 1 }];
  const answer = (): CallToolResult => ({
    content: [],
    structuredContent: {
      applications,
      selectedApplicationId: applications[0]!.id,
      descriptionGraph: { root: "/", definitions: state.definitions, problems: [] },
    },
  });
  await page.exposeFunction("receiveMessage", (params: McpUiMessageRequest["params"]) => {
    state.messages.push(params);
    return {};
  });
  await page.exposeFunction("receiveLink", () => ({}));
  await page.exposeFunction("receiveContext", (params: McpUiUpdateModelContextRequest["params"]) => {
    if (state.contextError) {
      throw new Error(state.contextError);
    }
    state.contexts.push(params);
  });
  await page.exposeFunction("receiveDisplayMode", () => {});
  const settings = hostSettings();
  await page.exposeFunction("receiveTool", (call: { name: string; arguments?: Record<string, unknown> }) => {
    return settings.answer(call) ?? answer();
  });
  await page.addScriptTag({ content: started.host });
  await page.evaluate((args) => openStudio(...args), [
    started.html,
    answer(),
    {},
    options.exactly ?? {
      message: { text: {}, resourceLink: {} },
      serverTools: {},
      openLinks: {},
      updateModelContext: { text: {}, structuredContent: {} },
      ...options.capabilities,
    },
  ] as Parameters<typeof openStudio>);
  const studio = page.frameLocator("iframe");
  await studio.locator("#refresh:enabled").waitFor();
  return { page, studio, state };
}
