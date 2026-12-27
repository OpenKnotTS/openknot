import { applicationGraph } from "../src/application-graph.ts";
import { defaultSettings } from "../src/settings.ts";
import type { Settings } from "../src/settings.ts";
import { hostPage } from "./fixtures/host-page.ts";
import { hostSettings } from "./fixtures/settings.ts";
import { connectStudio } from "./fixtures/studio.ts";
import { temporaryWorkspace } from "./fixtures/workspace.ts";
import type { McpUiHostContext } from "@modelcontextprotocol/ext-apps/app-bridge";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { build } from "esbuild";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import type { TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright-core";
import type { Browser, Frame } from "playwright-core";

const executablePath = process.env.CHROME_PATH ?? "/usr/bin/google-chrome";
const skip = existsSync(executablePath) ? false : "set CHROME_PATH to run against a Chrome executable";

const source = `import { defineApplication, runApplication } from "@openknot-ts/wire";
import { command, expose, guard } from "@openknot-ts/flow";
const access = guard()({ run() { return true; } });
const handler = command()({ run() { return 1; } });
const endpoint = expose({ handler, guards: { access } });
runApplication(defineApplication({ inputs: [endpoint] }));
`;

describe("Appearance in a host", { skip }, () => {
  let browser: Browser;
  let html: string;
  let host: string;
  before(async () => {
    const { client } = await connectStudio();
    try {
      const { contents } = await client.readResource({ uri: "ui://openknot/studio.html" });
      const page = contents[0];
      assert.ok(page && "text" in page);
      html = page.text;
    } finally {
      await client.close();
    }
    host = (
      await build({
        entryPoints: [fileURLToPath(new URL("./fixtures/host.ts", import.meta.url))],
        bundle: true,
        format: "iife",
        write: false,
      })
    ).outputFiles[0]!.text;
    browser = await chromium.launch({ executablePath });
  });
  after(() => browser?.close());

  /** The page of Studio in a host with the given theme, whose server keeps the given settings. */
  async function open(
    t: TestContext,
    options: {
      theme?: "light" | "dark";
      settings?: Settings;
      serverTools?: boolean;
      /** The host does not send the result of the tool when the page connects: the test sends it, or cancels the tool. */
      withheld?: boolean;
      /** What holds the answer to a call of a tool of the settings, until the test lets it go. */
      hold?: (call: { name: string; arguments?: Record<string, unknown> | undefined }) => Promise<void> | undefined;
      /** What the host answers as an error to a call of a tool, while it says so: the message of the error. */
      fail?: (name: string) => string | undefined;
    } = {},
  ) {
    const root = await temporaryWorkspace(t, "studio-appearance-");
    await writeFile(join(root, "app.ts"), source);
    const page = await hostPage(browser);
    t.after(() => page.close());
    page.setDefaultTimeout(8000);
    const settings = hostSettings(options.settings);
    await page.exposeFunction("receiveMessage", () => ({}));
    await page.exposeFunction("receiveLink", () => ({}));
    await page.exposeFunction("receiveTool", async (call: { name: string; arguments?: { applicationId?: string } }) => {
      const failure = options.fail?.(call.name);
      if (failure) {
        return { isError: true, content: [{ type: "text", text: failure }] };
      }
      if (call.name.startsWith("studio_settings")) {
        await options.hold?.(call);
      }
      return settings.answer(call) ?? applicationGraph(root, call.arguments?.applicationId);
    });
    const context: McpUiHostContext = options.theme ? { theme: options.theme } : {};
    await page.addScriptTag({ content: host });
    await page.evaluate((args) => openStudio(...args), [
      html,
      options.withheld ? undefined : ((await applicationGraph(root)) as CallToolResult),
      context,
      {
        openLinks: {},
        ...(options.serverTools === false ? {} : { serverTools: {} }),
        message: { text: {}, resourceLink: {} },
      },
    ] as Parameters<typeof openStudio>);
    const studio = page.frameLocator("iframe");
    if (!options.withheld) {
      await studio.locator("#headline").filter({ hasText: "App" }).waitFor();
    }
    const frame = page.frames().find((candidate) => candidate !== page.mainFrame())!;
    const themes = () =>
      frame.evaluate(() => ({
        theme: document.documentElement.dataset.theme,
        code: document.documentElement.dataset.code,
      }));
    return { page, studio, frame, settings, themes, root };
  }
  /** Waits for what a test of the page cannot await: the host answers, and the page shows it. */
  async function until(done: () => boolean | Promise<boolean>) {
    for (let waited = 0; waited < 8000; waited += 50) {
      if (await done()) {
        return;
      }
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    assert.fail("not done in time");
  }
  const light = { ...defaultSettings.appearance, syncWithHost: false, mode: "light" } as const;

  test("the gear replaces the theme button, opens Settings, and every row is saved at once and applies live", async (t) => {
    const { studio, settings, themes } = await open(t, { theme: "dark" });
    assert.equal(await studio.locator("#palette").count(), 0);
    assert.equal(await studio.locator("#settings").isVisible(), false);

    await studio.locator("#settings-toggle").click();

    await studio.locator("#settings").waitFor();
    assert.equal(await studio.locator("#settings h3").textContent(), "Appearance");
    const rows = await studio.locator("#settings .settings-row").evaluateAll((labels) =>
      labels.map((label) => ({
        label: label.querySelector("span")!.textContent,
        options: [...label.querySelectorAll("option")].map((option) => option.value),
        hidden: (label as HTMLElement).hidden,
      })),
    );
    assert.deepEqual(rows, [
      { label: "Graph light theme", options: ["light", "blueprint"], hidden: false },
      { label: "Graph dark theme", options: ["dark", "blueprint"], hidden: false },
      { label: "Code light theme", options: ["default"], hidden: false },
      { label: "Code dark theme", options: ["default"], hidden: false },
      { label: "Sync with host", options: ["true", "false"], hidden: false },
      { label: "Mode", options: ["light", "dark"], hidden: true },
    ]);
    assert.deepEqual(await themes(), { theme: "dark", code: "default-dark" });

    await studio.locator("select[data-setting=graphDark]").selectOption("blueprint");

    assert.deepEqual(await themes(), { theme: "blueprint", code: "default-dark" });
    assert.deepEqual(settings.kept.settings.appearance.graphDark, "blueprint");
    assert.equal(settings.kept.calls.at(-1)?.name, "studio_settings_set");
    assert.deepEqual(settings.kept.calls.at(-1)?.arguments, { appearance: { graphDark: "blueprint" } });
    await studio.locator("#settings-toggle").click();
    assert.equal(await studio.locator("#settings").isVisible(), false);
  });

  test("the blueprint theme applies in light mode when the graph light theme is blueprint", async (t) => {
    const { studio, themes } = await open(t, { theme: "light" });
    assert.deepEqual(await themes(), { theme: "light", code: "default-light" });
    await studio.locator("#settings-toggle").click();

    await studio.locator("select[data-setting=graphLight]").selectOption("blueprint");

    assert.deepEqual(await themes(), { theme: "blueprint", code: "default-light" });
    assert.equal(
      await studio.locator("body").evaluate((body) => getComputedStyle(body).getPropertyValue("--panel")),
      "#0c428e",
    );
  });

  test("with sync on the mode is the host's and follows it; with sync off it is the user's, and its row is shown", async (t) => {
    const { page, studio, themes, settings } = await open(t, { theme: "dark" });
    await studio.locator("#settings-toggle").click();
    const mode = studio.locator("label[data-setting=mode]");
    assert.equal(await mode.isHidden(), true);

    await page.evaluate(() => changeHostContext({ theme: "light" }));
    await studio.locator("html[data-code=default-light]").waitFor();
    assert.deepEqual(await themes(), { theme: "light", code: "default-light" });
    await page.evaluate(() => changeHostContext({ theme: "dark" }));
    await studio.locator("html[data-code=default-dark]").waitFor();

    await studio.locator("select[data-setting=syncWithHost]").selectOption("false");
    await mode.waitFor();
    await studio.locator("select[data-setting=mode]").selectOption("light");
    assert.deepEqual(await themes(), { theme: "light", code: "default-light" });
    // The host is not followed now.
    await page.evaluate(() => changeHostContext({ theme: "dark" }));
    await page.evaluate(() => changeHostContext({ theme: "light" }));
    await studio.locator("select[data-setting=mode]").selectOption("dark");
    assert.deepEqual(await themes(), { theme: "dark", code: "default-dark" });
    assert.deepEqual(
      { syncWithHost: settings.kept.settings.appearance.syncWithHost, mode: settings.kept.settings.appearance.mode },
      { syncWithHost: false, mode: "dark" },
    );

    await studio.locator("select[data-setting=syncWithHost]").selectOption("true");
    await mode.waitFor({ state: "hidden" });
    await studio.locator("html[data-code=default-light]").waitFor();
  });

  test("the page opens as the saved settings say, and a host that does not call tools has them for the session", async (t) => {
    const saved = await open(t, { settings: { appearance: { ...light, graphLight: "blueprint" } } });
    await saved.studio.locator("html[data-theme=blueprint]").waitFor();
    assert.deepEqual(await saved.themes(), { theme: "blueprint", code: "default-light" });

    const session = await open(t, { theme: "dark", serverTools: false });
    await session.studio.locator("#settings-toggle").click();
    await session.studio.locator("select[data-setting=graphDark]").selectOption("blueprint");
    assert.deepEqual(await session.themes(), { theme: "blueprint", code: "default-dark" });
    assert.deepEqual(session.settings.kept.calls, []);
  });

  test("the saved appearance is applied while the graph is still to come, and when the tool is cancelled", async (t) => {
    const saved = { appearance: { ...defaultSettings.appearance, graphDark: "blueprint" } } as const;
    const waiting = await open(t, { theme: "dark", settings: saved, withheld: true });

    await waiting.studio.locator("html[data-theme=blueprint]").waitFor();
    assert.equal(await waiting.studio.locator("#headline").innerText(), "Application architecture");
    await waiting.page.evaluate(
      async (result) => sendToolResult(result),
      (await applicationGraph(waiting.root)) as CallToolResult,
    );
    await waiting.studio.locator("#headline").filter({ hasText: "App" }).waitFor();
    assert.deepEqual(await waiting.themes(), { theme: "blueprint", code: "default-dark" });

    const cancelled = await open(t, { theme: "dark", settings: saved, withheld: true });
    await cancelled.page.evaluate(() => cancelTool("cancelled by the user"));
    await cancelled.studio.locator("html[data-theme=blueprint]").waitFor();
    assert.equal(await cancelled.studio.locator("#headline").innerText(), "Application architecture");
  });

  test("a reply for an older change does not undo a newer one, and the saves go one at a time and in order", async (t) => {
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    let first = true;
    const arrived: unknown[] = [];
    const { studio, settings, themes } = await open(t, {
      theme: "light",
      hold: async (call) => {
        if (call.name !== "studio_settings_set") {
          return;
        }
        arrived.push(call.arguments);
        if (first) {
          first = false;
          await held;
        }
      },
    });
    await studio.locator("#settings-toggle").click();

    await studio.locator("select[data-setting=graphDark]").selectOption("blueprint");
    await studio.locator("select[data-setting=graphLight]").selectOption("blueprint");
    assert.deepEqual(await themes(), { theme: "blueprint", code: "default-light" });
    await new Promise((resolve) => setTimeout(resolve, 400));
    assert.equal(arrived.length, 1, "the second save waits for the first");
    release();
    const saves = () => settings.kept.calls.filter((call) => call.name === "studio_settings_set");
    await until(() => saves().length === 2);

    // The reply of the first change (graph light still `light`) came after the second change was made.
    assert.deepEqual(await themes(), { theme: "blueprint", code: "default-light" });
    assert.equal(await studio.locator("select[data-setting=graphLight]").inputValue(), "blueprint");
    assert.equal(await studio.locator("select[data-setting=graphDark]").inputValue(), "blueprint");
    assert.deepEqual(
      saves().map((call) => call.arguments),
      [{ appearance: { graphDark: "blueprint" } }, { appearance: { graphLight: "blueprint" } }],
    );
    assert.deepEqual(settings.kept.settings.appearance, {
      ...defaultSettings.appearance,
      graphLight: "blueprint",
      graphDark: "blueprint",
    });
  });

  test("the saved settings that arrive late do not undo what the user changed since the page asked", async (t) => {
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    const saved = {
      appearance: { ...defaultSettings.appearance, graphLight: "blueprint", graphDark: "blueprint" },
    } as const;
    const { studio, settings, themes } = await open(t, {
      theme: "light",
      settings: saved,
      hold: async (call) => {
        if (call.name === "studio_settings_get") {
          await held;
        }
      },
    });
    await studio.locator("#settings-toggle").click();
    assert.deepEqual(await themes(), { theme: "light", code: "default-light" });

    await studio.locator("select[data-setting=graphLight]").selectOption("light");
    release();

    // What the file said of the other rows is shown; the row that the user changed is theirs.
    await until(async () => (await studio.locator("select[data-setting=graphDark]").inputValue()) === "blueprint");
    assert.equal(await studio.locator("select[data-setting=graphLight]").inputValue(), "light");
    assert.deepEqual(await themes(), { theme: "light", code: "default-light" });
    await until(() => settings.kept.calls.some((call) => call.name === "studio_settings_set"));
    assert.deepEqual(settings.kept.settings.appearance, { ...saved.appearance, graphLight: "light" });
  });

  test("the settings and the graph each tell of their errors on a line of their own, and neither clears the other", async (t) => {
    const failing = { settings: "", graph: "" };
    const { studio } = await open(t, {
      theme: "dark",
      fail: (name) =>
        name.startsWith("studio_settings") ? failing.settings : name === "graph" ? failing.graph : undefined,
    });
    const settingsLine = studio.locator("#settings-notice");
    const graphLine = studio.locator("#notice");
    const refresh = async () => {
      await studio.locator("#refresh").click();
      await studio.locator("#refresh:enabled").waitFor();
    };
    // The dialog closes when the page is pressed elsewhere: a row is changed with the dialog open.
    const choose = async (row: string, value: string) => {
      if (!(await studio.locator("#settings").evaluate((dialog: HTMLDialogElement) => dialog.open))) {
        await studio.locator("#settings-toggle").click();
      }
      await studio.locator(`select[data-setting=${row}]`).selectOption(value);
    };
    assert.equal(await settingsLine.isHidden(), true, "the settings were read");

    // A settings error stays through a graph that is read again, which says nothing of its own.
    failing.settings = "the file is read-only";
    await choose("graphDark", "blueprint");
    await settingsLine.filter({ hasText: "The settings are not saved: the file is read-only" }).waitFor();
    await refresh();
    assert.equal(await graphLine.isHidden(), true);
    assert.match(await settingsLine.innerText(), /not saved: the file is read-only/);
    assert.equal(await settingsLine.evaluate((line) => line.classList.contains("error")), true);

    // A graph error does not clear it, and is not cleared by the next settings that are saved but fail again.
    failing.graph = "the graph is broken";
    await refresh();
    await graphLine.filter({ hasText: "the graph is broken" }).waitFor();
    assert.match(await settingsLine.innerText(), /not saved: the file is read-only/);
    await choose("graphLight", "blueprint");
    await settingsLine.filter({ hasText: "not saved" }).waitFor();
    assert.match(await graphLine.innerText(), /the graph is broken/);

    // A later save that succeeds clears the settings line, and only that one.
    failing.settings = "";
    await choose("graphLight", "light");
    await settingsLine.waitFor({ state: "hidden" });
    assert.match(await graphLine.innerText(), /the graph is broken/);

    // And the other way round: a graph that is read again clears the graph line, and not an error of the settings.
    failing.settings = "the disk is full";
    await choose("graphLight", "blueprint");
    await settingsLine.filter({ hasText: "the disk is full" }).waitFor();
    failing.graph = "";
    await refresh();
    await graphLine.waitFor({ state: "hidden" });
    assert.match(await settingsLine.innerText(), /the disk is full/);
  });

  test("a read of the settings that answers late does not clear the error of a save that was made after it was asked", async (t) => {
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    const saved = { appearance: { ...defaultSettings.appearance, graphDark: "blueprint" } } as const;
    const { studio } = await open(t, {
      theme: "light",
      settings: saved,
      fail: (name) => (name === "studio_settings_set" ? "read-only" : undefined),
      hold: async (call) => {
        if (call.name === "studio_settings_get") {
          await held;
        }
      },
    });
    await studio.locator("#settings-toggle").click();
    await studio.locator("select[data-setting=graphLight]").selectOption("blueprint");
    const line = studio.locator("#settings-notice");
    await line.filter({ hasText: "The settings are not saved: read-only" }).waitFor();

    release();

    // The read is shown (the row that the user did not change is the file's), and it did not say that all is well.
    await until(async () => (await studio.locator("select[data-setting=graphDark]").inputValue()) === "blueprint");
    assert.match(await line.innerText(), /not saved: read-only/);
    assert.equal(await studio.locator("select[data-setting=graphLight]").inputValue(), "blueprint");
  });

  test("an error of reading the settings is told on the line of the settings, stays through the graph, and a later save clears it", async (t) => {
    const failing = { get: "the file is not JSON" };
    const { studio } = await open(t, {
      theme: "dark",
      fail: (name) => (name === "studio_settings_get" ? failing.get : undefined),
    });
    const line = studio.locator("#settings-notice");
    await line.filter({ hasText: "The settings could not be read: the file is not JSON" }).waitFor();

    await studio.locator("#refresh").click();
    await studio.locator("#refresh:enabled").waitFor();
    assert.equal(await studio.locator("#notice").isHidden(), true);
    assert.match(await line.innerText(), /could not be read: the file is not JSON/);

    await studio.locator("#settings-toggle").click();
    await studio.locator("select[data-setting=graphDark]").selectOption("blueprint");
    await line.waitFor({ state: "hidden" });
  });

  test("the canvas draws with the colours of the theme and again when the theme changes", async (t) => {
    const { studio, frame } = await open(t, { settings: { appearance: light } });
    await studio.locator("html[data-theme=light]").waitFor();
    // How many of the pixels that are drawn solid are in a colour: the lines of the room are in the grid of the theme.
    const drawnIn = (colors: string[]) =>
      frame.evaluate(async (hexes) => {
        await new Promise((resolve) => setTimeout(resolve, 600));
        const canvas = document.querySelector<HTMLCanvasElement>("#canvas")!;
        const { data } = canvas.getContext("2d")!.getImageData(0, 0, canvas.width, canvas.height);
        const wanted = hexes.map((hex) => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16)));
        const counts = wanted.map(() => 0);
        for (let i = 0; i < data.length; i += 4) {
          wanted.forEach((rgb, n) => {
            if (data[i + 3]! >= 80 && rgb.every((value, channel) => Math.abs(data[i + channel]! - value) <= 4)) {
              counts[n]!++;
            }
          });
        }
        return counts;
      }, colors);
    const [lightGrid, darkGrid] = ["#5f7f9b", "#668ca5"];
    const [inLight, inDark] = await drawnIn([lightGrid!, darkGrid!]);
    assert.ok(inLight! > 200 && inDark! < 20, `light theme: ${inLight} pixels in its grid, ${inDark} in the dark one`);

    await studio.locator("#settings-toggle").click();
    await studio.locator("select[data-setting=mode]").selectOption("dark");
    await studio.locator("html[data-theme=dark]").waitFor();
    const [stillLight, nowDark] = await drawnIn([lightGrid!, darkGrid!]);
    assert.ok(
      nowDark! > 200 && stillLight! < 20,
      `dark theme: ${nowDark} pixels in its grid, ${stillLight} in the light one`,
    );
  });

  /** The contrast of the text of every element that shows some, against what is behind it. */
  async function contrasts(frame: Frame) {
    return frame.evaluate(() => {
      const parse = (css: string) => {
        // The computed colors are rgb(), or color(srgb) for a mix, whose channels are fractions.
        const scale = css.startsWith("color(") ? 255 : 1;
        const [r = 0, g = 0, b = 0, a = 1] = css.match(/[\d.]+/g)!.map(Number);
        return { r: r * scale, g: g * scale, b: b * scale, a };
      };
      const over = (top: ReturnType<typeof parse>, under: ReturnType<typeof parse>) => ({
        r: top.r * top.a + under.r * (1 - top.a),
        g: top.g * top.a + under.g * (1 - top.a),
        b: top.b * top.a + under.b * (1 - top.a),
        a: 1,
      });
      const luminance = ({ r, g, b }: { r: number; g: number; b: number }) => {
        const [lr, lg, lb] = [r, g, b].map((channel) => {
          const value = channel / 255;
          return value <= 0.03928 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
        });
        return 0.2126 * lr! + 0.7152 * lg! + 0.0722 * lb!;
      };
      // The opacity of the cards in the scene is its depth, which the engine sets: the colours of a card are judged whole.
      const fade = (e: Element) => (e.matches(".node") ? 1 : Number(getComputedStyle(e).opacity));
      const backdrop = (element: Element) => {
        const stack: Element[] = [];
        for (let e: Element | null = element; e; e = e.parentElement) {
          stack.push(e);
        }
        stack.reverse();
        let color = { r: 255, g: 255, b: 255, a: 1 };
        let opacity = 1;
        for (const e of stack) {
          opacity *= fade(e);
          const own = parse(getComputedStyle(e).backgroundColor);
          color = over({ ...own, a: own.a * opacity }, color);
        }
        return { color, opacity };
      };
      const found: { what: string; ratio: number; need: number; color: string; behind: string; opacity: number }[] = [];
      for (const element of document.body.querySelectorAll("*")) {
        const own = [...element.childNodes].some((node) => node.nodeType === 3 && node.textContent!.trim());
        if (!own || element.closest("script,style,option,[hidden]") || (element as HTMLButtonElement).disabled) {
          continue;
        }
        const box = element.getBoundingClientRect();
        const style = getComputedStyle(element);
        if (!box.width || !box.height || style.visibility === "hidden" || element.closest(".node.inactive,.sr-only")) {
          continue;
        }
        const { color: under, opacity } = backdrop(element);
        const text = parse(style.color);
        const shown = over({ ...text, a: text.a * opacity }, under);
        const [a, b] = [luminance(shown), luminance(under)].sort((x, y) => y - x);
        const large =
          parseFloat(style.fontSize) >= 24 || (parseFloat(style.fontSize) >= 18.66 && Number(style.fontWeight) >= 700);
        found.push({
          what: `${element.tagName.toLowerCase()}${element.id ? `#${element.id}` : ""}.${[...element.classList].join(".")} "${element.textContent!.trim().slice(0, 24)}"`,
          ratio: Math.round(((a! + 0.05) / (b! + 0.05)) * 100) / 100,
          need: large ? 3 : 4.5,
          color: style.color,
          behind: `rgb(${Math.round(under.r)}, ${Math.round(under.g)}, ${Math.round(under.b)})`,
          opacity,
        });
      }
      return found;
    });
  }

  test("every text of the light theme reads at WCAG AA against what is behind it, in the page, the review marks and the code", async (t) => {
    const { studio, frame } = await open(t, { settings: { appearance: light } });
    await studio.locator("html[data-theme=light]").waitFor();
    // The page with a card open, its code shown, the review marks, the diff, the menus and the settings.
    await studio.locator(".node:not(.inactive)").filter({ hasText: "endpoint" }).first().click();
    await studio.locator("#headline").filter({ hasText: "endpoint" }).waitFor();
    await studio.locator("#source-toggle").click();
    await studio.locator("#source-code").filter({ hasText: "expose" }).waitFor();
    await frame.evaluate(() => {
      document.body.classList.add("dry-run");
      document.querySelector<HTMLElement>("#nodes")!.insertAdjacentHTML(
        "beforeend",
        `<div class="node review-ok" style="position:static"><span class="node-name">ok</span><span class="review-state">✓ OK · unchanged</span></div>
         <div class="node review-change" style="position:static"><span class="node-name">change</span><span class="review-state">! Change needed</span></div>
         <div class="node review-new" style="position:static"><span class="node-name">new</span><span class="review-state">+ Proposed unit</span></div>
         <div class="node template-reference" style="position:static"><span class="node-name">ref</span><div class="node-foot">reference</div></div>
         <div class="node typed-error" style="position:static"><span class="node-name">err</span><div class="error-annotation" style="position:static"><span class="error-caption">E</span><a class="error-link">link</a></div></div>
         <p class="notice error">error</p><p class="notice">notice</p>`,
      );
      const preview = document.querySelector<HTMLElement>("#source-preview")!;
      preview.classList.add("diff-mode");
      document.querySelector<HTMLElement>("#source-diff-toolbar")!.hidden = false;
      document.querySelector<HTMLElement>("#source-diff-stats")!.innerHTML =
        '<span class="plus">+1</span><span class="minus">-1</span>';
      preview.insertAdjacentHTML(
        "beforeend",
        `<pre><code><span class="source-line diff-added"><span class="diff-line-no">1</span><span class="diff-sign">+</span><span class="source-line-text">added</span></span>
         <span class="source-line diff-removed"><span class="diff-line-no">2</span><span class="diff-sign">-</span><span class="source-line-text">removed</span></span>
         <span class="source-keyword">const</span> <span class="source-string">"s"</span> <span class="source-comment">// c</span></code></pre>`,
      );
      document.querySelector<HTMLElement>("#node-menu")!.hidden = false;
      document.querySelector<HTMLElement>("#menu-comment")!.hidden = false;
      const badge = document.querySelector<HTMLElement>("#attachments-badge")!;
      badge.hidden = false;
      badge.textContent = "2 attachments";
      const attachments = document.querySelector<HTMLElement>("#attachments-list")!;
      attachments.hidden = false;
      attachments.innerHTML =
        '<ul><li class="attachment"><span class="attachment-text">Comment · Exposure endpoint<em>Rename it.</em></span><button type="button" class="attachment-remove" aria-label="Remove"></button></li></ul><button type="button" class="btn">Clear all</button>';
      document.querySelector<HTMLDialogElement>("#settings")!.show();
    });

    const found = await contrasts(frame);

    const failing = found.filter(({ ratio, need }) => ratio < need);
    const lowest = found.reduce((a, b) => (a.ratio / a.need < b.ratio / b.need ? a : b));
    t.diagnostic(`${found.length} texts, lowest ${lowest.ratio} (needs ${lowest.need}): ${lowest.what}`);
    assert.ok(found.length > 40, `only ${found.length} texts`);
    assert.deepEqual(failing, []);
    // The canvas draws its text and lines with the tokens: they read against the panels that they are drawn on.
    const tokens = await frame.evaluate(() => {
      const style = getComputedStyle(document.body);
      return Object.fromEntries(
        ["muted", "accent", "panel", "bar", "text"].map((name) => [name, style.getPropertyValue(`--${name}`).trim()]),
      );
    });
    const luminance = (hex: string) => {
      const [r, g, b] = [1, 3, 5].map((i) => {
        const value = parseInt(hex.slice(i, i + 2), 16) / 255;
        return value <= 0.03928 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
      });
      return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
    };
    const ratio = (a: string, b: string) => {
      const [high, low] = [luminance(a), luminance(b)].sort((x, y) => y - x);
      return (high! + 0.05) / (low! + 0.05);
    };
    for (const [name, against] of [
      ["muted", "panel"],
      ["accent", "panel"],
      ["muted", "bar"],
      ["accent", "bar"],
      ["text", "panel"],
    ] as const) {
      assert.ok(ratio(tokens[name]!, tokens[against]!) >= 4.5, `${name} on ${against}`);
    }
  });
});
