import { applicationGraph } from "../src/application-graph.ts";
import { hostSettings } from "./fixtures/settings.ts";
import { connectStudio } from "./fixtures/studio.ts";
import { temporaryWorkspace } from "./fixtures/workspace.ts";
import type { McpUiMessageRequest } from "@modelcontextprotocol/ext-apps/app-bridge";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { build } from "esbuild";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { pathToFileURL } from "node:url";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright-core";
import type { Browser, Page } from "playwright-core";

const executablePath = process.env.CHROME_PATH ?? "/usr/bin/google-chrome";
const skip = existsSync(executablePath) ? false : "set CHROME_PATH to run against a Chrome executable";

const header = `import { defineApplication, runApplication } from "@openknot-ts/wire";
import { command, expose, guard } from "@openknot-ts/flow";
`;
const source = `${header}const access = guard()({ run() { return true; } });
const handler = command()({ run() { return 1; } });
const endpoint = expose({ handler, guards: { access } });
runApplication(defineApplication({ inputs: [endpoint] }));
`;

const plugged = `import { composeModule, defineApplication, plug, runApplication } from "@openknot-ts/wire";
import { command, expose, publisher } from "@openknot-ts/flow";
import { provideFlow } from "@openknot-ts/flow/wire";
const store = publisher();
const implementation = plug({ port: store, bind: () => () => {} });
const handler = command()({ requirements: { store }, run: () => 1 });
const endpoint = expose({ handler });
runApplication(defineApplication({ modules: composeModule({ providers: { implementation } }).requiredBy(provideFlow([endpoint])) }));
`;

describe("Blueprint in a host", { skip }, () => {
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

  type Opened = {
    page: Page;
    studio: ReturnType<Page["frameLocator"]>;
    messages: McpUiMessageRequest["params"][];
    links: string[];
    calls: { name: string; arguments?: Record<string, unknown> | undefined }[];
  };
  /** The page of Studio in a host whose graph tool answers from the workspace; `answer` may hold or change an answer. */
  async function open(
    t: { after(run: () => unknown): void },
    root: string,
    answer: (call: Opened["calls"][number], result: CallToolResult) => Promise<CallToolResult> | CallToolResult = (
      _,
      result,
    ) => result,
  ): Promise<Opened> {
    const page = await browser.newPage({ viewport: { width: 1500, height: 900 } });
    t.after(() => page.close());
    const opened = { page, messages: [], links: [], calls: [] } as unknown as Opened;
    await page.exposeFunction("receiveMessage", (params: McpUiMessageRequest["params"]) => {
      opened.messages.push(params);
      return {};
    });
    await page.exposeFunction("receiveLink", (url: string) => {
      opened.links.push(url);
      return {};
    });
    const settings = hostSettings();
    await page.exposeFunction("receiveTool", async (call: Opened["calls"][number]) => {
      const kept = settings.answer(call);
      if (kept) {
        return kept;
      }
      opened.calls.push(call);
      const args = call.arguments as { applicationId?: string; launch?: never } | undefined;
      return answer(call, (await applicationGraph(root, args?.applicationId, args?.launch)) as CallToolResult);
    });
    await page.addScriptTag({ content: host });
    await page.evaluate((args) => openStudio(...args), [
      html,
      (await applicationGraph(root)) as CallToolResult,
      {},
      { openLinks: {}, serverTools: {}, message: { text: {}, resourceLink: {} } },
    ] as const);
    opened.studio = page.frameLocator("iframe");
    await opened.studio.locator("#refresh:enabled").waitFor();
    return opened;
  }
  const card = (studio: Opened["studio"], name: string) =>
    studio
      .locator(".node:not(.inactive)")
      .filter({ has: studio.locator(".node-name", { hasText: new RegExp(`^${name}$`) }) });

  test("the Blueprint shows the cards of the selected target, opens one with its code and Back returns", async (t) => {
    const root = await temporaryWorkspace(t, "studio-blueprint-");
    const file = join(root, "app.ts");
    await writeFile(file, source);
    const { studio, links } = await open(t, root);
    await studio.locator("#headline").filter({ hasText: "App" }).waitFor();
    assert.equal(await studio.locator("#target-name").innerText(), "App");
    assert.equal(await studio.locator("#back").isDisabled(), true);
    await card(studio, "endpoint").click();
    await studio.locator("#headline").filter({ hasText: "endpoint" }).waitFor();
    assert.equal(await studio.locator("#back").isEnabled(), true);
    await card(studio, "access").waitFor();
    await studio.locator("#source-toggle").click();
    await studio.locator("#source-code").filter({ hasText: "expose" }).waitFor();
    assert.equal(await studio.locator("#source-filename").innerText(), "app.ts:5");
    await studio.locator("#source-filename").click();
    await until(() => links.length);
    assert.deepEqual(links, [`${pathToFileURL(file)}#L5`]);
    await studio.locator("#back").click();
    await studio.locator("#headline").filter({ hasText: "App" }).waitFor();
    assert.equal(await studio.locator("#back").isDisabled(), true);
  });

  test("a port opens the plug that implements it, and a card shows what it publishes", async (t) => {
    const root = await temporaryWorkspace(t, "studio-plugs-");
    await writeFile(join(root, "app.ts"), plugged);
    const { studio } = await open(t, root);
    await studio.locator("#headline").filter({ hasText: "App" }).waitFor();
    await studio.locator(".floating-label", { hasText: "OUTPUT PLUGS" }).waitFor({ state: "attached" });
    await card(studio, "endpoint").click();
    await card(studio, "handler").click();
    await studio.locator("#headline").filter({ hasText: "handler" }).waitFor();
    assert.match(await studio.locator(".node:not(.inactive) .publish-annotation").innerText(), /Publishes\s+store/);
    await studio.locator(".node:not(.inactive) .plug-link", { hasText: "implementation" }).click();
    await studio.locator("#headline").filter({ hasText: "implementation" }).waitFor();
    await card(studio, "store").filter({ hasText: "Binding" }).waitFor();
  });

  test("the six views are lenses of the same graph, and a view without data says so", async (t) => {
    const root = await temporaryWorkspace(t, "studio-views-");
    await writeFile(join(root, "app.ts"), source);
    const { studio } = await open(t, root);
    assert.deepEqual(await studio.locator("#graph-view option").allInnerTexts(), [
      "Architecture",
      "Events",
      "Infrastructure",
      "Models",
      "Errors",
      "Composition",
    ]);
    for (const [view, title] of [
      ["events", "Events"],
      ["plugs", "Infrastructure"],
      ["models", "Models"],
      ["errors", "Errors"],
      ["composition", "Composition"],
    ] as const) {
      await studio.locator("#graph-view").selectOption(view);
      await studio.locator("#headline").filter({ hasText: title }).waitFor();
    }
    await studio.locator("#graph-view").selectOption("models");
    await studio.locator("#description").filter({ hasText: "This target has none." }).waitFor();
    await studio.locator("#graph-view").selectOption("architecture");
    await card(studio, "endpoint").waitFor();
  });

  test("a card is searched in the navigator and Analyze and Explain send it to the chat with a link to its source", async (t) => {
    const root = await temporaryWorkspace(t, "studio-send-");
    const file = join(root, "app.ts");
    await writeFile(file, source);
    const { studio, messages } = await open(t, root);
    await studio.locator("#components-query").fill("hand");
    await studio
      .locator("#components-results")
      .getByRole("button", { name: /handler/ })
      .click();
    await studio.locator("#headline").filter({ hasText: "handler" }).waitFor();
    await card(studio, "handler").click({ button: "right" });
    await studio.getByRole("menuitem", { name: "Analyze" }).click();
    const prompt = studio.locator("#context-prompt");
    assert.match(await prompt.inputValue(), /^Analyze this unit/);
    await prompt.fill("Analyze this handler for missing guards.");
    await studio.locator("#context-send").click();
    await studio.locator("#notice").filter({ hasText: "Continue in the chat" }).waitFor();
    assert.deepEqual(messages[0]?.content, [
      { type: "resource_link", uri: `${pathToFileURL(file)}#L4`, name: "handler" },
      { type: "text", text: "Analyze this handler for missing guards." },
    ]);
    await card(studio, "handler").click({ button: "right" });
    await studio.getByRole("menuitem", { name: "Explain" }).click();
    assert.match(await prompt.inputValue(), /^Explain what this unit does/);
  });

  test("Analyze on a binding card sends the plug that binds the port, with a link to its source", async (t) => {
    const root = await temporaryWorkspace(t, "studio-binding-");
    const file = join(root, "app.ts");
    await writeFile(file, plugged);
    const { studio, messages } = await open(t, root);
    await card(studio, "endpoint").click();
    await card(studio, "handler").click();
    await studio.locator(".node:not(.inactive) .plug-link", { hasText: "implementation" }).click();
    const binding = card(studio, "store").filter({ hasText: "Binding" });
    await binding.click({ button: "right" });
    await studio.getByRole("menuitem", { name: "Analyze" }).click();
    await studio.locator("#context-send").click();
    await studio.locator("#notice").filter({ hasText: "Continue in the chat" }).waitFor();
    assert.deepEqual(messages[0]?.content?.[0], {
      type: "resource_link",
      uri: `${pathToFileURL(file)}#L5`,
      name: "store",
    });
  });

  test("nothing is sent, and no link opens, while the page waits for its own graph", async (t) => {
    const root = await temporaryWorkspace(t, "studio-fresh-");
    await writeFile(join(root, "app.ts"), source);
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    let calls = 0;
    const page = await browser.newPage({ viewport: { width: 1500, height: 900 } });
    t.after(() => page.close());
    await page.exposeFunction("receiveMessage", () => ({}));
    await page.exposeFunction("receiveLink", () => ({}));
    const settings = hostSettings();
    await page.exposeFunction("receiveTool", async (call: { name: string; arguments?: { applicationId?: string } }) => {
      const kept = settings.answer(call);
      if (kept) {
        return kept;
      }
      if (++calls === 1) {
        await held;
      }
      return applicationGraph(root, call.arguments?.applicationId);
    });
    await page.addScriptTag({ content: host });
    await page.evaluate((args) => openStudio(...args), [
      html,
      (await applicationGraph(root)) as CallToolResult,
      {},
      { openLinks: {}, serverTools: {}, message: { text: {}, resourceLink: {} } },
    ] as const);
    const studio = page.frameLocator("iframe");
    // The result that the host replays is not current until the page has asked for itself.
    await card(studio, "endpoint").waitFor();
    assert.equal(await studio.locator("#refresh").isDisabled(), true);
    await card(studio, "endpoint").click({ button: "right" });
    await studio.getByRole("menuitem", { name: "Analyze" }).click();
    assert.equal(await studio.locator("#context-send").isDisabled(), true);
    await page.keyboard.press("Escape");
    release();
    await studio.locator("#refresh:enabled").waitFor();
    await card(studio, "endpoint").click({ button: "right" });
    await studio.getByRole("menuitem", { name: "Analyze" }).click();
    assert.equal(await studio.locator("#context-send").isEnabled(), true);
  });

  test("Refresh keeps the selected card, and a failed Refresh keeps the graph and says why", async (t) => {
    const root = await temporaryWorkspace(t, "studio-refresh-");
    const file = join(root, "app.ts");
    await writeFile(file, source);
    let failing = false;
    const { studio } = await open(t, root, (_, result) =>
      failing ? ({ isError: true, content: [{ type: "text", text: "analysis failed" }] } as CallToolResult) : result,
    );
    await card(studio, "endpoint").click();
    await card(studio, "access").click();
    await studio.locator("#headline").filter({ hasText: "access" }).waitFor();
    await writeFile(file, `// moved down\n${source}`);
    await studio.locator("#refresh").click();
    await studio.locator("#refresh:enabled").waitFor();
    await studio.locator("#headline").filter({ hasText: "access" }).waitFor();
    await studio.locator("#source-toggle").click();
    assert.equal(await studio.locator("#source-filename").innerText(), "app.ts:4");
    failing = true;
    await studio.locator("#refresh").click();
    await studio.locator("#notice").filter({ hasText: "analysis failed" }).waitFor();
    await studio.locator("#notice").filter({ hasText: "showing the last successful graph" }).waitFor();
    await studio.locator("#headline").filter({ hasText: "access" }).waitFor();
  });

  test("Refresh follows a launch that another launch pushed to a new ID", async (t) => {
    const root = await temporaryWorkspace(t, "studio-launch-moved-");
    const file = join(root, "main.ts");
    const declarations = `${header}const usersCmd = command()({ run() { return 1; } });
const adminCmd = command()({ run() { return 2; } });
const usersApp = defineApplication({ inputs: [expose({ handler: usersCmd })] });
const adminApp = defineApplication({ inputs: [expose({ handler: adminCmd })] });
const auditApp = defineApplication({ inputs: [] });
`;
    await writeFile(file, `${declarations}runApplication(usersApp);\nrunApplication(adminApp);\n`);
    const catalogue = (await applicationGraph(root)).structuredContent.applications;
    const admin = catalogue.find(({ name }) => name === "adminApp")!;
    const { studio, calls } = await open(t, root);
    await studio.locator("#application").selectOption(admin.id);
    await studio.locator("#refresh:enabled").waitFor();
    await studio.locator("#target-name").filter({ hasText: "adminApp" }).waitFor();
    await writeFile(
      file,
      `${declarations}runApplication(auditApp);\nrunApplication(usersApp);\nrunApplication(adminApp);\n`,
    );
    await studio.locator("#refresh").click();
    await studio.locator("#refresh:enabled").waitFor();
    assert.deepEqual(calls.at(-1)?.arguments?.applicationId, admin.id);
    assert.notEqual(await studio.locator("#application").inputValue(), admin.id);
    await studio.locator("#target-name").filter({ hasText: "adminApp" }).waitFor();
    assert.match(await studio.locator("#application option:checked").innerText(), /adminApp — main\.ts:10/);
  });

  test("the picker lists App, Flow and Behavior targets and shows the one that is chosen", async (t) => {
    const root = await temporaryWorkspace(t, "studio-picker-");
    await writeFile(join(root, "app.ts"), source);
    const { studio } = await open(t, root);
    const kinds = await studio
      .locator("#application optgroup")
      .evaluateAll((groups) => groups.map((g) => (g as HTMLOptGroupElement).label));
    assert.ok(kinds.includes("App") && kinds.includes("Flow"), kinds.join());
    await studio
      .locator("#application")
      .selectOption({ index: (await studio.locator("#application option").count()) - 1 });
    await studio.locator("#refresh:enabled").waitFor();
    assert.notEqual(await studio.locator("#target-name").innerText(), "");
  });
});

async function until(happened: () => unknown): Promise<void> {
  for (let attempt = 0; !happened(); attempt++) {
    assert.ok(attempt < 200, "it did not happen");
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}
