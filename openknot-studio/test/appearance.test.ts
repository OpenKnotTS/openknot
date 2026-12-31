import { defaultSettings } from "../src/settings.ts";
import type { Settings } from "../src/settings.ts";
import { texts } from "../src/texts/index.ts";
// @ts-expect-error The Blueprint scene uses JavaScript modules.
import { layersOf, lineBlurPixels } from "../src/ui/blueprint/scene/rule.js";
import { recordDraws } from "./fixtures/blueprint-draws.ts";
import type { Recorded } from "./fixtures/blueprint-draws.ts";
import { sceneAtRest } from "./fixtures/blueprint-scene.ts";
import { hostChat } from "./fixtures/chat.ts";
import { applicationGraph, flowGraph } from "./fixtures/containers.ts";
import { hostPage } from "./fixtures/host-page.ts";
import { hostSettings } from "./fixtures/settings.ts";
import { connectStudio } from "./fixtures/studio.ts";
import { temporaryWorkspace } from "./fixtures/workspace.ts";
import type { McpUiHostContext } from "@modelcontextprotocol/ext-apps/app-bridge";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { build } from "esbuild";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import type { TestContext } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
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

/** How wide a frame draws its brackets, which is wider than any link is. */
const bracketWidth = 1.2;

/** The three channels of a colour, whether it is written as `#rrggbb`, as the theme does, or as `rgb()`, as the page computes it. */
const channelsOf = (css: string) =>
  css.startsWith("#")
    ? [1, 3, 5].map((i) => parseInt(css.slice(i, i + 2), 16))
    : css
        .match(/[\d.]+/g)!
        .map(Number)
        .slice(0, 3);

/** The WCAG contrast ratio of two colours, each as `#rrggbb`. */
function contrast(a: string, b: string) {
  const luminance = (hex: string) => {
    const [red, green, blue] = [1, 3, 5].map((i) => {
      const value = parseInt(hex.slice(i, i + 2), 16) / 255;
      return value <= 0.03928 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
    });
    return 0.2126 * red! + 0.7152 * green! + 0.0722 * blue!;
  };
  const [high, low] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (high! + 0.05) / (low! + 0.05);
}

/**
 * What the test gives the page of Studio of the canvas of the Blueprint, as `window.reader`: the dots that the knots
 * behind the knots in front are, and the colours that the canvas draws with.
 */
type Reader = {
  S: { W: number; H: number };
  colors: Record<string, string>;
  readColors(): void;
  statusColor(status: string): string;
  paintDepth(
    g: CanvasRenderingContext2D,
    knots: Map<string, unknown>,
    byBand: Map<number, unknown[]>,
    ratio: number,
  ): void;
};

describe("Appearance in a host", { skip }, () => {
  let browser: Browser;
  let html: string;
  let host: string;
  /** The modules of the canvas of the Blueprint, as the page has them; they set `window.reader` when they run. */
  let reader: string;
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
    reader = (
      await build({
        stdin: {
          contents: [
            'import { paintDepth } from "./scene/dots.js";',
            'import { S } from "./state.js";',
            'import { colors, readColors, statusColor } from "./theme.js";',
            "window.reader = { paintDepth, S, colors, readColors, statusColor };",
          ].join("\n"),
          resolveDir: fileURLToPath(new URL("../src/ui/blueprint/", import.meta.url)),
          loader: "js",
        },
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
      appSource?: string;
      settings?: Settings;
      serverTools?: boolean;
      /** The host does not send the result of the tool when the page connects: the test sends it, or cancels the tool. */
      withheld?: boolean;
      /** What holds the answer to a call of a tool of the settings, until the test lets it go. */
      hold?: (call: { name: string; arguments?: Record<string, unknown> | undefined }) => Promise<void> | undefined;
      /** What the host answers as an error to a call of a tool, while it says so: the message of the error. */
      fail?: (name: string) => string | undefined;
      /** What runs in the page, and in the page of Studio in it, before any script of theirs does. */
      init?: () => void;
    } = {},
  ) {
    const root = await temporaryWorkspace(t, "studio-appearance-");
    await writeFile(join(root, "app.ts"), options.appSource ?? source);
    const page = await hostPage(browser);
    t.after(() => page.close());
    page.setDefaultTimeout(8000);
    if (options.init) {
      await page.addInitScript(options.init);
    }
    const settings = hostSettings(options.settings);
    const chat = hostChat();
    await page.exposeFunction("receiveMessage", () => ({}));
    await page.exposeFunction("receiveLink", () => ({}));
    await page.exposeFunction(
      "receiveTool",
      async (call: { name: string; arguments?: { applicationId?: string; path?: string } }) => {
        const failure = options.fail?.(call.name);
        if (failure) {
          return { isError: true, content: [{ type: "text", text: failure }] };
        }
        if (call.name.startsWith("studio_settings")) {
          await options.hold?.(call);
        }
        // The whole file that a snippet opens, as the server reads it: the path from the workspace, and the text.
        if (call.name === "studio_source_file") {
          const path = join(root, call.arguments?.path ?? "");
          return {
            content: [],
            structuredContent: { path, uri: pathToFileURL(path).href, text: await readFile(path, "utf8") },
          };
        }
        // The containers of a Flow, as the server lists them: each with no graph, which is asked for by itself.
        if (call.name === "studio_containers") {
          const { containers } = await flowGraph(root, call.arguments?.applicationId);
          return {
            content: [],
            structuredContent: { containers: containers.map(({ graph: _graph, ...entry }) => entry) },
          };
        }
        return settings.answer(call) ?? chat.answer(call) ?? applicationGraph(root, call.arguments?.applicationId);
      },
    );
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

  const reviewStatuses = ["new", "modify", "remove"] as const;

  function assertReviewHue(status: (typeof reviewStatuses)[number], colour: string) {
    const [red = 0, green = 0, blue = 0] = colour.match(/\d+/g)!.map(Number);
    // For red-to-yellow hues, green above a quarter of the chroma marks the orange range.
    const matches = {
      new: blue > green && green > red,
      modify: red > green && green >= blue && 4 * (green - blue) >= red - blue,
      rename: blue > red && red > green,
      remove: red > green && green >= blue && 4 * (green - blue) < red - blue,
    };
    assert.ok(matches[status], `${status}: ${colour}`);
  }

  for (const theme of ["light", "dark"] as const) {
    test(`a status of the plan has one colour wherever it is told on the ${theme} theme`, async (t) => {
      const { studio, frame } = await open(t, {
        settings: { ...defaultSettings, appearance: { ...light, mode: theme } },
      });
      await studio.locator(`html[data-theme=${theme}]`).waitFor();
      const { kind, knots } = await frame.evaluate((statuses) => {
        const review = document.createElement("section");
        review.innerHTML =
          '<span class="node-type">Kind</span>' +
          statuses
            .map(
              (status) =>
                `<button class="node selected reviewed review-${status}">
                   <span class="node-type">Kind <span class="review-state">${status}</span></span>
                   <span class="node-icon"></span><span class="node-name">${status} knot</span>
                 </button>
                 <section class="plan-knots review-${status}"><h3>${status}</h3></section>`,
            )
            .join("");
        document.body.append(review);
        const style = (selector: string, pseudo?: string) => getComputedStyle(review.querySelector(selector)!, pseudo);
        return {
          kind: style(":scope > .node-type").color,
          knots: statuses.map((status) => {
            const knot = `.node.review-${status}`;
            return {
              dot: getComputedStyle(
                document.querySelector(`.review-filter-label:has([data-review-status="${status}"]) .filter-dot`)!,
              ).backgroundColor,
              marker: style(`${knot} .node-icon`, "::before").backgroundColor,
              name: style(`${knot} .node-name`).color,
              status: style(`${knot} .review-state`).color,
              kind: style(`${knot} .node-type`).color,
              listed: style(`.plan-knots.review-${status} h3`).color,
            };
          }),
        };
      }, reviewStatuses);
      for (const [index, status] of reviewStatuses.entries()) {
        const { dot, ...knot } = knots[index]!;
        assertReviewHue(status, dot);
        assert.deepEqual(knot, { marker: dot, name: dot, status: dot, kind, listed: dot }, status);
      }
    });
  }

  for (const theme of ["light", "dark"] as const) {
    test(`on the ${theme} theme every status of the plan has a colour of its own, which a knot behind the knots in front is drawn in`, async (t) => {
      const { studio, frame } = await open(t, {
        settings: { ...defaultSettings, appearance: { ...light, mode: theme } },
      });
      await studio.locator(`html[data-theme=${theme}]`).waitFor();
      await frame.evaluate(reader);
      const { accent, background, statuses } = await frame.evaluate((names) => {
        const { paintDepth, readColors, colors, statusColor, S } = (window as unknown as { reader: Reader }).reader;
        const style = getComputedStyle(document.body);
        const side = 200;
        const canvas = () => Object.assign(document.createElement("canvas"), { width: side, height: side });
        const pixel = (target: HTMLCanvasElement) => {
          const [red, green, blue] = target.getContext("2d")!.getImageData(side / 2, side / 2, 1, 1).data;
          return `rgb(${red}, ${green}, ${blue})`;
        };
        S.W = S.H = side;
        readColors();
        return {
          accent: style.getPropertyValue("--accent").trim(),
          background: style.getPropertyValue("--bg").trim(),
          statuses: names.map((status) => {
            const token = style.getPropertyValue(`--review-${status}-line`).trim();
            // The colour that the token is, as a canvas says it, and the dot of a knot of this status on a back level.
            const swatch = canvas();
            const brush = swatch.getContext("2d")!;
            brush.fillStyle = token;
            brush.fillRect(0, 0, side, side);
            const scene = canvas();
            const knot = {
              key: status,
              id: status,
              rect: { x: 90, y: 90, w: 20, h: 20, cx: side / 2, cy: side / 2, z: 0, scale: 1 },
              now: { opacity: 1, form: 0, blur: 0, status },
            };
            paintDepth(scene.getContext("2d")!, new Map([[status, knot]]), new Map(), 1);
            return { status, token, read: colors[statusColor(status)], dot: pixel(scene), swatch: pixel(swatch) };
          }),
        };
      }, Object.keys(texts.engine.reviewFilter));

      for (const { status, token, read, dot, swatch } of statuses) {
        assert.notEqual(token, "", `${status} has no colour`);
        assert.equal(read, token, `${status}: the canvas does not read the colour of the page`);
        assert.equal(dot, swatch, `${status}: the dot of a knot behind is not in its colour`);
        assert.notEqual(dot, "rgb(0, 0, 0)", `${status}: the dot is black`);
      }
      const tokens = statuses.map(({ token }) => token);
      assert.equal(new Set(tokens).size, tokens.length, `the statuses have colours that differ: ${tokens}`);
      // The accent marks what is open and what is hovered: it is no colour of a status, and it reads on the page.
      assert.ok(!tokens.includes(accent), `the accent ${accent} is the colour of a status`);
      assert.ok(contrast(accent, background) >= 4.5, `the accent ${accent} on ${background}`);
    });
  }

  test("the gear replaces the theme button, opens Settings, and every row is saved at once and applies live", async (t) => {
    const { studio, settings, themes } = await open(t, { theme: "dark" });
    assert.equal(await studio.locator("#palette").count(), 0);
    assert.equal(await studio.locator("#settings").isVisible(), false);

    await studio.locator("#settings-toggle").click();

    await studio.locator("#settings").waitFor();
    assert.equal(await studio.locator("#settings-appearance").textContent(), "Appearance");
    const rows = await studio.locator("#settings-rows .settings-row").evaluateAll((labels) =>
      labels.map((label) => ({
        label: label.querySelector("span")!.textContent,
        options: [...label.querySelectorAll("option")].map((option) => option.value),
        hidden: (label as HTMLElement).hidden,
      })),
    );
    assert.deepEqual(rows, [
      { label: "Light code theme", options: ["default"], hidden: false },
      { label: "Dark code theme", options: ["default"], hidden: false },
      { label: "Sync with host", options: [], hidden: false },
      { label: "Mode", options: ["light", "dark"], hidden: true },
      { label: "Panel font size", options: [], hidden: false },
    ]);
    assert.deepEqual(await themes(), { theme: "dark", code: "default-dark" });

    await studio.locator("input[data-setting=syncWithHost]").uncheck();
    await studio.locator("label[data-setting=mode]").waitFor();
    await studio.locator("select[data-setting=mode]").selectOption("light");

    assert.deepEqual(await themes(), { theme: "light", code: "default-light" });
    await until(() => settings.kept.settings.appearance.mode === "light");
    assert.equal(settings.kept.calls.at(-1)?.name, "studio_settings_set");
    assert.deepEqual(settings.kept.calls.at(-1)?.arguments, { appearance: { mode: "light" } });
    await studio.locator("#settings-toggle").click();
    assert.equal(await studio.locator("#settings").isVisible(), false);
  });

  test("Panel font size sizes the text of the panel of the plan and nothing else", async (t) => {
    const { studio, settings } = await open(t, { theme: "dark" });
    const size = (selector: string) =>
      studio.locator(selector).evaluate((element) => parseFloat(getComputedStyle(element).fontSize));
    const headline = await size("#headline");
    assert.equal(await size("#plan-body"), 12);
    assert.equal(await size("#plan-title"), 13);

    await studio.locator("#settings-toggle").click();
    const field = studio.locator("input[data-setting=panelFontSize]");
    assert.equal(await field.inputValue(), "12");
    await field.fill("16");
    await field.dispatchEvent("change");

    // The page saves the setting after it has applied it, and the host is called when the saves before it are done.
    await until(() => settings.kept.calls.at(-1)?.name === "studio_settings_set");
    assert.deepEqual(settings.kept.calls.at(-1)?.arguments, { appearance: { panelFontSize: 16 } });
    assert.equal(await size("#plan-body"), 16);
    assert.ok(Math.abs((await size("#plan-title")) - (16 * 13) / 12) < 0.01);
    assert.equal(await size("#headline"), headline);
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

    await studio.locator("input[data-setting=syncWithHost]").uncheck();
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

    await studio.locator("input[data-setting=syncWithHost]").check();
    await mode.waitFor({ state: "hidden" });
    await studio.locator("html[data-code=default-light]").waitFor();
  });

  test("the whole file of a snippet has the code theme of the preview, which follows the mode of the host", async (t) => {
    const { studio, page, frame } = await open(t, { theme: "dark" });
    // The snippet of a knot is what the server holds of its declaration, from the name that it declares; that of `access` has a
    // keyword in it (`return`), as that of `endpoint` has none, so that the preview has a word of the language to paint as the
    // file does. `access` is among the knots that `endpoint` opens.
    for (const name of [/^endpoint$/, /^access$/]) {
      await studio
        .locator(".node:not(.inactive)")
        .filter({ has: studio.locator(".node-name", { hasText: name }) })
        .click();
    }
    await studio.locator("#source-toggle").click();
    await studio.locator("#source-code .source-line").first().click();
    await studio.locator("#file-view").waitFor();
    await studio.locator("#file-view-code .source-keyword").first().waitFor();

    /** What the code theme gives a box of code: its background, the colour of its keywords, and the line of its head. */
    const palette = () =>
      frame.evaluate(() => {
        const of = (box: string) => {
          const style = getComputedStyle(document.querySelector(box)!);
          return {
            sourceBg: style.getPropertyValue("--source-bg").trim(),
            background: style.backgroundColor,
            line: style.getPropertyValue("--line").trim(),
            keyword: getComputedStyle(document.querySelector(`${box} .source-keyword`)!).color,
          };
        };
        return { file: of("#file-view"), preview: of(".source-preview") };
      });

    // In the dark mode of the host, and in the light, the whole file is painted as the preview is.
    const dark = await palette();
    assert.deepEqual(dark.file, dark.preview);
    assert.equal(dark.file.sourceBg, "#09090b");
    await page.evaluate(() => changeHostContext({ theme: "light" }));
    await studio.locator("html[data-code=default-light]").waitFor();
    const lit = await palette();
    assert.deepEqual(lit.file, lit.preview);
    assert.equal(lit.file.sourceBg, "#ffffff");

    // And the two modes differ: the file does not keep the colours of the other one, or none.
    assert.notEqual(dark.file.background, lit.file.background);
    assert.notEqual(dark.file.keyword, lit.file.keyword);
    assert.equal(await studio.locator("#file-view").isVisible(), true);
  });

  test("the page opens as the saved settings say, and a host that does not call tools has them for the session", async (t) => {
    const saved = await open(t, { theme: "dark", settings: { ...defaultSettings, appearance: light } });
    await saved.studio.locator("html[data-theme=light]").waitFor();
    assert.deepEqual(await saved.themes(), { theme: "light", code: "default-light" });

    const session = await open(t, { theme: "dark", serverTools: false });
    await session.studio.locator("#settings-toggle").click();
    await session.studio.locator("input[data-setting=syncWithHost]").uncheck();
    await session.studio.locator("select[data-setting=mode]").selectOption("light");
    assert.deepEqual(await session.themes(), { theme: "light", code: "default-light" });
    assert.deepEqual(session.settings.kept.calls, []);
  });

  test("the saved appearance is applied while the graph is still to come, and when the tool is cancelled", async (t) => {
    const saved = { ...defaultSettings, appearance: light };
    const waiting = await open(t, { theme: "dark", settings: saved, withheld: true });

    await waiting.studio.locator("html[data-theme=light]").waitFor();
    assert.equal(await waiting.studio.locator("#headline").innerText(), "Application architecture");
    await waiting.page.evaluate(
      async (result) => sendToolResult(result),
      (await applicationGraph(waiting.root)) as CallToolResult,
    );
    await waiting.studio.locator("#headline").filter({ hasText: "App" }).waitFor();
    assert.deepEqual(await waiting.themes(), { theme: "light", code: "default-light" });

    const cancelled = await open(t, { theme: "dark", settings: saved, withheld: true });
    await cancelled.page.evaluate(() => cancelTool("cancelled by the user"));
    await cancelled.studio.locator("html[data-theme=light]").waitFor();
    assert.equal(await cancelled.studio.locator("#headline").innerText(), "Application architecture");
  });

  test("a reply for an older change does not undo a newer one, and the saves go one at a time and in order", async (t) => {
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    let first = true;
    const arrived: unknown[] = [];
    const { studio, settings, themes } = await open(t, {
      theme: "dark",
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

    await studio.locator("input[data-setting=syncWithHost]").uncheck();
    await studio.locator("select[data-setting=mode]").selectOption("light");
    assert.deepEqual(await themes(), { theme: "light", code: "default-light" });
    await new Promise((resolve) => setTimeout(resolve, 400));
    assert.equal(arrived.length, 1, "the second save waits for the first");
    release();
    const saves = () => settings.kept.calls.filter((call) => call.name === "studio_settings_set");
    await until(() => saves().length === 2);

    // The reply of the first change (mode still `dark`) came after the second change was made.
    assert.deepEqual(await themes(), { theme: "light", code: "default-light" });
    assert.equal(await studio.locator("input[data-setting=syncWithHost]").isChecked(), false);
    assert.equal(await studio.locator("select[data-setting=mode]").inputValue(), "light");
    assert.deepEqual(
      saves().map((call) => call.arguments),
      [{ appearance: { syncWithHost: false } }, { appearance: { mode: "light" } }],
    );
    assert.deepEqual(settings.kept.settings.appearance, { ...defaultSettings.appearance, ...light });
  });

  test("the saved settings that arrive late do not undo what the user changed since the page asked", async (t) => {
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    const saved = {
      ...defaultSettings,
      appearance: { ...defaultSettings.appearance, syncWithHost: false, mode: "dark", panelFontSize: 16 },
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

    await studio.locator("input[data-setting=panelFontSize]").fill("11");
    await studio.locator("input[data-setting=panelFontSize]").dispatchEvent("change");
    release();

    // What the file said of the other rows is shown; the row that the user changed is theirs.
    await until(async () => !(await studio.locator("input[data-setting=syncWithHost]").isChecked()));
    assert.equal(await studio.locator("input[data-setting=panelFontSize]").inputValue(), "11");
    assert.deepEqual(await themes(), { theme: "dark", code: "default-dark" });
    await until(() => settings.kept.calls.some((call) => call.name === "studio_settings_set"));
    assert.deepEqual(settings.kept.settings.appearance, { ...saved.appearance, panelFontSize: 11 });
  });

  test("the settings and the graph each tell of their errors on a line of their own, and neither clears the other", async (t) => {
    const failing = { settings: "", graph: "" };
    const { studio } = await open(t, {
      theme: "dark",
      fail: (name) =>
        name.startsWith("studio_settings") ? failing.settings : name === "studio_graph" ? failing.graph : undefined,
    });
    const settingsLine = studio.locator("#settings-notice");
    const graphLine = studio.locator("#notice");
    const refresh = async () => {
      await studio.locator("#refresh").click();
      await studio.locator('#stage[aria-busy="false"]').waitFor();
    };
    // The dialog closes when the page is pressed elsewhere: a row is changed with the dialog open.
    const choose = async (row: string, value: string) => {
      if (!(await studio.locator("#settings").evaluate((dialog: HTMLDialogElement) => dialog.open))) {
        await studio.locator("#settings-toggle").click();
      }
      await studio.locator(`input[data-setting=${row}]`).fill(value);
      await studio.locator(`input[data-setting=${row}]`).dispatchEvent("change");
    };
    assert.equal(await settingsLine.isHidden(), true, "the settings were read");

    // A settings error stays through a graph that is read again, which says nothing of its own.
    failing.settings = "the file is read-only";
    await choose("panelFontSize", "16");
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
    await choose("panelFontSize", "11");
    await settingsLine.filter({ hasText: "not saved" }).waitFor();
    assert.match(await graphLine.innerText(), /the graph is broken/);

    // A later save that succeeds clears the settings line, and only that one.
    failing.settings = "";
    await choose("panelFontSize", "12");
    await settingsLine.waitFor({ state: "hidden" });
    assert.match(await graphLine.innerText(), /the graph is broken/);

    // And the other way round: a graph that is read again clears the graph line, and not an error of the settings.
    failing.settings = "the disk is full";
    await choose("panelFontSize", "16");
    await settingsLine.filter({ hasText: "the disk is full" }).waitFor();
    failing.graph = "";
    await refresh();
    await graphLine.waitFor({ state: "hidden" });
    assert.match(await settingsLine.innerText(), /the disk is full/);
  });

  test("a read of the settings that answers late does not clear the error of a save that was made after it was asked", async (t) => {
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    const saved = {
      ...defaultSettings,
      appearance: { ...defaultSettings.appearance, panelFontSize: 16 },
    } as const;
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
    await studio.locator("input[data-setting=syncWithHost]").uncheck();
    const line = studio.locator("#settings-notice");
    await line.filter({ hasText: "The settings are not saved: read-only" }).waitFor();

    release();

    // The read is shown (the row that the user did not change is the file's), and it did not say that all is well.
    await until(async () => (await studio.locator("input[data-setting=panelFontSize]").inputValue()) === "16");
    assert.match(await line.innerText(), /not saved: read-only/);
    assert.equal(await studio.locator("input[data-setting=syncWithHost]").isChecked(), false);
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
    await studio.locator('#stage[aria-busy="false"]').waitFor();
    assert.equal(await studio.locator("#notice").isHidden(), true);
    assert.match(await line.innerText(), /could not be read: the file is not JSON/);

    await studio.locator("#settings-toggle").click();
    await studio.locator("input[data-setting=panelFontSize]").fill("16");
    await studio.locator("input[data-setting=panelFontSize]").dispatchEvent("change");
    await line.waitFor({ state: "hidden" });
  });

  test("the page is white in the light theme and black in the dark one, and the canvas draws its links, frame labels and brackets in the muted colour of the theme and again when the theme changes", async (t) => {
    const { studio, frame } = await open(t, { settings: { ...defaultSettings, appearance: light }, init: recordDraws });
    await studio.locator("html[data-theme=light]").waitFor();
    // An exposure that is open has its pipeline in a frame, with a label above its stages.
    await studio.locator(".node:not(.inactive)").filter({ hasText: "endpoint" }).first().click();
    await studio.locator("#headline").filter({ hasText: "endpoint" }).waitFor();
    // The page behind the graph, the muted colour of the theme, and what the canvas drew while the page had the theme.
    const drawn = (theme: string) =>
      frame.evaluate(async (wanted) => {
        await new Promise((resolve) => setTimeout(resolve, 600));
        const body = getComputedStyle(document.body);
        return {
          background: body.backgroundColor,
          token: body.getPropertyValue("--bg").trim(),
          muted: body.getPropertyValue("--muted").trim(),
          draws: (window as unknown as { draws: Recorded }).draws.ever.filter(
            ({ canvas, theme: at }) => canvas === "canvas" && at === wanted,
          ),
        };
      }, theme);
    /** The colour as its three channels in one string, to compare colours that are written in hex and in rgb. */
    const channels = (css: string) => channelsOf(css).join(",");
    /** The colours of the links, frame labels and brackets. */
    const coloursOf = ({ draws }: Awaited<ReturnType<typeof drawn>>) => ({
      links: new Set(
        draws.filter((d) => d.call === "stroke" && d.width < bracketWidth).flatMap((d) => d.colours.map(channels)),
      ),
      labels: new Set(
        draws
          .filter((d) => d.call === "fillText" && d.text === texts.engine.pipeline)
          .flatMap((d) => d.colours.map(channels)),
      ),
      brackets: new Set(
        draws.filter((d) => d.call === "stroke" && d.width >= bracketWidth).flatMap((d) => d.colours.map(channels)),
      ),
    });

    const inLight = await drawn("light");
    assert.equal(inLight.token, "#ffffff");
    assert.equal(inLight.background, `rgb(${channels(inLight.token).replaceAll(",", ", ")})`);
    for (const [what, colours] of Object.entries(coloursOf(inLight))) {
      assert.ok(colours.has(channels(inLight.muted)), `light theme: ${what} in ${[...colours]}, not ${inLight.muted}`);
    }

    await studio.locator("#settings-toggle").click();
    await studio.locator("select[data-setting=mode]").selectOption("dark");
    await studio.locator("html[data-theme=dark]").waitFor();
    const inDark = await drawn("dark");
    assert.equal(inDark.token, "#000000");
    assert.equal(inDark.background, `rgb(${channels(inDark.token).replaceAll(",", ", ")})`);
    assert.notEqual(channels(inDark.muted), channels(inLight.muted));
    for (const [what, colours] of Object.entries(coloursOf(inDark))) {
      assert.ok(colours.has(channels(inDark.muted)), `dark theme: ${what} in ${[...colours]}, not ${inDark.muted}`);
    }
    // Nothing that the canvas draws is in the colour that the light theme had.
    assert.deepEqual(
      inDark.draws.filter(({ colours }) => colours.some((colour) => channels(colour) === channels(inLight.muted))),
      [],
    );
  });

  /** The contrast of the text of every element that shows some, against what is behind it. */
  async function contrasts(frame: Frame, bayText: string) {
    // The theme changes by a transition: what is measured is what it ends at, and not a color on the way. A ring that turns for as
    // long as its step goes on ends at nothing, and is not awaited.
    await frame.evaluate(async () => {
      const ending = document.getAnimations().filter(({ effect }) => effect?.getComputedTiming().endTime !== Infinity);
      await Promise.allSettled(ending.map(({ finished }) => finished));
    });
    return frame.evaluate((bay) => {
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
      // The opacity of the knots in the scene is its depth, which the engine sets: the colours of a knot are judged whole.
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
        if (element.closest(".floating-label")?.textContent?.startsWith(bay)) {
          continue;
        }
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
    }, bayText);
  }

  test("the light theme sets the marker of the open knot to its accent, leaves the knot without a background, and its name and type read at WCAG AA", async (t) => {
    const { studio, frame } = await open(t, { settings: { ...defaultSettings, appearance: light } });
    await studio.locator("html[data-theme=light]").waitFor();
    await studio.locator(".node:not(.inactive)").filter({ hasText: "endpoint" }).first().click();
    await studio.locator("#headline").filter({ hasText: "endpoint" }).waitFor();
    // (The knot changes its colours in a transition, which is awaited.)
    await frame.evaluate(() =>
      Promise.all(
        document
          .getAnimations()
          .filter((animation) => animation instanceof CSSTransition)
          .map((animation) => animation.finished),
      ),
    );
    const found = await frame.evaluate(() => {
      const style = getComputedStyle(document.body);
      const knot = document.querySelector<HTMLElement>(".node.selected")!;
      const computed = (selector: string) => getComputedStyle(knot.querySelector(selector)!);
      return {
        bg: style.getPropertyValue("--bg").trim(),
        accent: style.getPropertyValue("--accent").trim(),
        marker: getComputedStyle(knot.querySelector(".node-icon")!, "::before").backgroundColor,
        knot: getComputedStyle(knot).backgroundColor,
        name: computed(".node-name").color,
        type: computed(".node-type").color,
      };
    });
    const rgb = (hex: string) => `rgb(${[1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16)).join(", ")})`;
    assert.equal(found.marker, rgb(found.accent));
    assert.equal(found.knot, "rgba(0, 0, 0, 0)");
    /** The colour as `#rrggbb`, which `contrast` reads, from the `rgb()` that the page computes. */
    const hex = (css: string) =>
      `#${channelsOf(css)
        .map((channel) => channel.toString(16).padStart(2, "0"))
        .join("")}`;
    for (const on of ["name", "type"] as const) {
      assert.ok(contrast(hex(found[on]), found.bg) >= 4.5, `${on} on the page`);
    }
  });

  test("foreground text reads at WCAG AA in light mode and bay labels follow their layer", async (t) => {
    const appSource = source
      .replace("defineApplication, runApplication", "defineApplication, plug, providePlugs, runApplication")
      .replace(
        "runApplication(defineApplication({ inputs: [endpoint] }));",
        "const adapter = plug({ port: endpoint, bind: () => ({}) });\n" +
          "runApplication(defineApplication({ inputs: [endpoint], modules: [providePlugs([adapter])] }));",
      );
    const { studio, frame } = await open(t, { appSource, settings: { ...defaultSettings, appearance: light } });
    await studio.locator("html[data-theme=light]").waitFor();
    const bayText = "INPUT PLUGS";
    // The page with a knot open, its code shown, the marks of the plan and its panel, the menu and the settings.
    await studio.locator(".node:not(.inactive)").filter({ hasText: "endpoint" }).first().click();
    await studio.locator("#headline").filter({ hasText: "endpoint" }).waitFor();
    await studio.locator("#source-toggle").click();
    await studio.locator("#source-code").filter({ hasText: "expose" }).waitFor();
    await frame.evaluate(() => {
      document.querySelector<HTMLElement>("#nodes")!.insertAdjacentHTML(
        "beforeend",
        `<div class="node reviewed review-ok" style="position:static"><div class="node-type"><span>kind</span><span class="review-state">✓ Unchanged</span></div><div class="node-copy"><div class="node-name">ok</div><div class="node-detail">path</div></div></div>
         <div class="node reviewed review-modify" style="position:static"><div class="node-type"><span>kind</span><span class="review-state">! Modified</span></div><div class="node-copy"><div class="node-name">change</div><div class="node-detail">path</div></div></div>
         <div class="node reviewed review-rename" style="position:static"><div class="node-type"><span>kind</span><span class="review-state">→ Renamed</span></div><div class="node-copy"><div class="node-name">old</div><div class="node-name node-renamed">→ new</div><div class="node-detail">path</div></div></div>
         <div class="node reviewed review-new" style="position:static"><div class="node-type"><span>kind</span><span class="review-state">+ New</span></div><div class="node-copy"><div class="node-name">new</div><div class="node-detail">path</div></div></div>
         <div class="node reviewed review-remove" style="position:static"><div class="node-type"><span>kind</span><span class="review-state">− Removed</span></div><div class="node-copy"><div class="node-name">removed</div><div class="node-detail">path</div></div></div>
         <div class="node template-reference" style="position:static"><span class="node-name">ref</span></div>
         <p class="notice error">error</p><p class="notice">notice</p>`,
      );
      document
        .querySelector<HTMLElement>("#source-preview")!
        .insertAdjacentHTML(
          "beforeend",
          `<pre class="code-view"><code><span class="source-keyword">const</span> <span class="source-string">"s"</span> <span class="source-comment">// c</span></code></pre>`,
        );
      document.querySelector<HTMLElement>("#plan-dock")!.hidden = false;
      document.querySelector<HTMLElement>("#plan-body")!.insertAdjacentHTML(
        "beforeend",
        `${["working", "different", "done"].map((state) => `<section class="plan-progress" data-state="${state}"><ol class="plan-steps">${["done", "current", "todo"].map((step) => `<li data-state="${step}"><i class="plan-step-marker"></i><span>step</span></li>`).join("")}</ol><p class="plan-status">status</p></section>`).join("")}
         <ul class="plan-card plan-layers">
           <li data-state="done"><strong>Behavior</strong><small>done</small></li>
           <li data-state="open"><strong>Plugs</strong><small>open</small><ul class="plan-entries"><li>lacks</li></ul></li>
           <li data-state="waiting"><strong>Composition</strong><small>waiting</small></li>
         </ul>
         <details class="plan-card" open>
           <summary class="plan-line plan-changes"><strong>Changes</strong><small>5</small><span class="plan-counts">${["modify", "rename", "new", "remove"].map((status) => `<span class="review-${status}">+1</span>`).join("")}</span></summary>
           <div class="plan-detail">${["ok", "modify", "rename", "new", "remove"]
             .map(
               (status) =>
                 `<section class="plan-knots review-${status}"><h3>${status}</h3><details open><summary class="plan-line plan-knot"><span>knot</span></summary><div class="plan-detail"><small class="plan-kind">kind</small><p class="plan-renames">old → new</p><p>why</p></div></details><details><summary class="plan-line plan-knot"><span>closed</span></summary></details></section>`,
             )
             .join("")}</div>
         </details>
         <section class="plan-card">${["missing", "guards"].map((kind) => `<details class="plan-difference plan-${kind}" open><summary class="plan-line"><h3>${kind}</h3><small>1</small></summary><div class="plan-detail"><ul class="plan-entries"><li>entry</li><li><button class="plan-link">link</button></li></ul></div></details>`).join("")}</section>
         <div class="view-switch"><button aria-pressed="true">plan</button><button aria-pressed="false">flow</button></div>`,
      );
      document.querySelector<HTMLElement>("#node-menu")!.hidden = false;
      document.querySelector<HTMLDialogElement>("#settings")!.show();
    });

    // The knots that the page drew before the theme was applied change their colours in a transition, which is awaited: their
    // colours are those that they come to, and not those that they leave.
    await frame.evaluate(() =>
      Promise.all(
        document
          .getAnimations()
          .filter((animation) => animation instanceof CSSTransition)
          .map((animation) => animation.finished),
      ),
    );
    await sceneAtRest(studio);
    const bay = await studio
      .locator(".floating-label")
      .filter({ hasText: bayText })
      .evaluate((el) => {
        const style = getComputedStyle(el);
        const canvas = document.querySelector<HTMLCanvasElement>("#canvas")!;
        const { levels } = JSON.parse(canvas.dataset.world!) as { levels: Record<string, number> };
        const plug = [...document.querySelectorAll<HTMLElement>(".node.infrastructure")].find(
          (node) => node.querySelector(".node-name")?.textContent === "adapter",
        );
        return {
          opacity: Number(style.opacity),
          blur: Number(/^blur\(([\d.]+)px\)$/.exec(style.filter)?.[1]),
          level: levels[plug?.dataset.key ?? ""],
          count: Object.values(levels).filter((level) => level === 1).length,
        };
      });
    assert.equal(bay.level, 1);
    const layer = layersOf([0, bay.count])[1];
    assert.ok(Math.abs(bay.opacity - layer.opacity) < 0.001);
    assert.ok(Math.abs(bay.blur - layer.blur * lineBlurPixels) < 0.001);
    const found = await contrasts(frame, bayText);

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
    for (const [name, against] of [
      ["muted", "panel"],
      ["accent", "panel"],
      ["muted", "bar"],
      ["accent", "bar"],
      ["text", "panel"],
    ] as const) {
      assert.ok(contrast(tokens[name]!, tokens[against]!) >= 4.5, `${name} on ${against}`);
    }
  });
});
