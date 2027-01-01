import type {} from "./host.ts";
import { connectStudio } from "./studio.ts";
import { build } from "esbuild";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright-core";
import type { Browser, Frame, Page } from "playwright-core";

const executablePath = process.env.CHROME_PATH ?? "/usr/bin/google-chrome";
/** What a suite that needs a browser says when there is none to run it. */
export const skip = !existsSync(executablePath) && "set CHROME_PATH to run against a Chrome executable";

/** The browser, the page of Studio that its server gives, and the script of a host that shows it. */
export type Started = { browser: Browser; html: string; host: string };

/** The browser, and the page of Studio that a host shows in it. */
export async function startBrowser(): Promise<Started> {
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
  const { outputFiles } = await build({
    entryPoints: [fileURLToPath(new URL("./host.ts", import.meta.url))],
    bundle: true,
    format: "iife",
    minify: true,
    write: false,
  });
  return { browser: await chromium.launch({ executablePath }), html, host: outputFiles[0]!.text };
}

const address = "https://host.test/";

/**
 * The empty page of a host, at an address as every host has one. Chrome aborts when a page that has none, as
 * `about:blank`, frames a sandboxed document. Its user asks for less motion, so that the page is at once where it goes: a test of
 * the motion itself asks for it.
 */
export async function hostPage(browser: Browser, { height = 900, motion = false } = {}) {
  const page = await browser.newPage({
    viewport: { width: 1500, height },
    reducedMotion: motion ? "no-preference" : "reduce",
  });
  await page.route(address, (route) => route.fulfill({ contentType: "text/html", body: "<!doctype html>" }));
  await page.goto(address);
  return page;
}

type Arguments = Parameters<typeof openStudio>;

/**
 * Opens Studio in the page of a host, with what the call that opened it was answered, and gives the frame that it is in. A locator
 * of the frame itself answers at once, where one that goes through the element of the frame looks it up every time.
 */
export async function showStudio(
  page: Page,
  { html, host }: Started,
  opened: Arguments[1],
  context: Arguments[2],
  capabilities: Arguments[3],
): Promise<Frame> {
  await page.addScriptTag({ content: host });
  await page.evaluate((args) => openStudio(...args), [html, opened, context, capabilities] as const);
  return page.frames()[1]!;
}
