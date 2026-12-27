import { applicationGraph } from "../src/application-graph.ts";
import { hostPage } from "./fixtures/host-page.ts";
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

const behavioral = `import { created, error, failure, model, operation, success, unchanged } from "@openknot-ts/behavior";
import { command, expose, query } from "@openknot-ts/flow";
import { defineApplication, runApplication } from "@openknot-ts/wire";
type RoleCreated = { readonly type: "RoleCreated" };
export const publishing = operation<string, string, RoleCreated>()({
  run: (input) => success({ output: created(input), events: [{ type: "RoleCreated" } as const] }),
});
export const publishingAgain = operation<string, string, RoleCreated>()({
  run: (input) => success({ output: created(input), events: [{ type: "RoleCreated" } as const] }),
});
const Denied = error("Denied", () => ({ message: "denied" }), { expected: true });
const Broken = error("Broken");
export const failing = operation<string, string>()({
  run: (input) => (input === "denied" ? failure(Denied()) : input === "broken" ? failure(Broken()) : success({ output: unchanged(input) })),
});
export const failingAgain = operation<string, string>()({
  run: (input) => (input === "denied" ? failure(Denied()) : success({ output: unchanged(input) })),
});
export const quiet = operation<string, string>()({ run: (input) => success({ output: unchanged(input) }) });
const Role = model<{ readonly id: string }>()({ mutations: { create: (input: { readonly id: string }) => success(input) } });
const Audit = model<{ readonly at: number }>()({ mutations: { stamp: (input: { readonly at: number }) => success(input) } });
export const modelled = operation<{ readonly id: string }, { readonly id: string }>()({
  run: (input) => {
    const role = Role.create(input);
    return role.isError ? role : success({ output: created(role.value) });
  },
});
export const touching = operation<{ readonly id: string }, { readonly id: string }>()({
  run: (input) => {
    const role = Role.create(input);
    Audit.stamp({ at: 1 });
    return role.isError ? role : success({ output: created(role.value) });
  },
});
export const create = command<string, string>()({ run: (input) => success(input) });
export const find = query<void, string>()({ run: () => success("found") });
export const composing = expose({
  requirements: { create, find },
  run: async (_input: void, ctx) => success([await ctx.create("x"), await ctx.find()]),
});
runApplication(defineApplication({ inputs: [composing, publishing, publishingAgain, failing, failingAgain, quiet, modelled, touching] }));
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
    const page = await hostPage(browser);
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

  test("the categories replace the lenses: the Application is shown first, and only Flow, Behavior and Infrastructure pick a kind", async (t) => {
    const root = await temporaryWorkspace(t, "studio-views-");
    await writeFile(join(root, "app.ts"), source);
    const { studio } = await open(t, root);
    const picker = studio.locator("#kind-picker");
    assert.deepEqual(await studio.locator("#graph-view option").allInnerTexts(), [
      "Container",
      "Application",
      "Flow",
      "Behavior",
      "Infrastructure",
    ]);
    assert.equal(await studio.locator("#graph-view").inputValue(), "application");
    await card(studio, "endpoint").waitFor();
    assert.equal(await picker.isHidden(), true);

    await studio.locator("#graph-view").selectOption("container");
    await studio.locator("#headline").filter({ hasText: "Container" }).waitFor();
    assert.equal(await picker.isHidden(), true);

    await studio.locator("#graph-view").selectOption("flow");
    await studio
      .locator("#headline")
      .filter({ hasText: /^Flow$/ })
      .waitFor();
    assert.equal(await picker.isVisible(), true);
    assert.deepEqual(await picker.locator("option").allInnerTexts(), [
      "All",
      "Exposure",
      "Command",
      "Guard",
      "Unit of Work",
    ]);
    assert.equal(await picker.inputValue(), "");
    await card(studio, "endpoint").waitFor();

    await picker.selectOption("command");
    await studio.locator("#headline").filter({ hasText: "Flow · Command" }).waitFor();
    await card(studio, "handler").waitFor();
    assert.deepEqual(await studio.locator(".node:not(.inactive) .node-name").allInnerTexts(), ["handler"]);
    await picker.selectOption({ label: "All" });
    await studio
      .locator("#headline")
      .filter({ hasText: /^Flow$/ })
      .waitFor();
    await card(studio, "endpoint").waitFor();

    await studio.locator("#graph-view").selectOption("behavior");
    await studio.locator("#description").filter({ hasText: "This target has none." }).waitFor();
    assert.deepEqual(await picker.locator("option").allInnerTexts(), ["All"]);
    await studio.locator("#graph-view").selectOption("application");
    await card(studio, "endpoint").waitFor();
    assert.equal(await picker.isHidden(), true);
  });

  test("the category and the kind stay while the graph is read again", async (t) => {
    const root = await temporaryWorkspace(t, "studio-category-refresh-");
    await writeFile(join(root, "app.ts"), source);
    const { studio } = await open(t, root);
    await studio.locator("#graph-view").selectOption("flow");
    await studio.locator("#kind-picker").selectOption("command");
    await studio.locator("#headline").filter({ hasText: "Flow · Command" }).waitFor();
    await studio.locator("#refresh").click();
    await studio.locator("#refresh:enabled").waitFor();
    assert.equal(await studio.locator("#graph-view").inputValue(), "flow");
    assert.equal(await studio.locator("#kind-picker").inputValue(), "command");
    await studio.locator("#headline").filter({ hasText: "Flow · Command" }).waitFor();
    await card(studio, "handler").waitFor();
  });

  test("Behavior groups the operations under their models, and its cards say what they publish, raise and use", async (t) => {
    const root = await temporaryWorkspace(t, "studio-behavior-");
    await writeFile(join(root, "app.ts"), behavioral);
    const { studio } = await open(t, root);
    const names = () => studio.locator(".node:not(.inactive) .node-name").allInnerTexts();
    const sections = (name: string) => card(studio, name).locator(".card-sections");
    const openCard = async (name: string) => {
      await studio.locator("#overview").click();
      await card(studio, name).click();
      await studio
        .locator("#headline")
        .filter({ hasText: new RegExp(`^${name}$`) })
        .waitFor();
    };
    await studio.locator("#graph-view").selectOption("behavior");
    await card(studio, "Role").waitFor();
    assert.deepEqual(await studio.locator("#kind-picker option").allInnerTexts(), [
      "All",
      "Model",
      "Operation",
      "Event",
      "Error",
    ]);
    assert.deepEqual((await names()).sort(), ["Audit", "No model", "Role"]);

    await openCard("Role");
    assert.deepEqual((await names()).sort(), ["Role", "modelled", "touching"]);
    await openCard("Audit");
    assert.deepEqual((await names()).sort(), ["Audit", "touching"]);
    await openCard("No model");
    assert.deepEqual((await names()).sort(), [
      "No model",
      "failing",
      "failingAgain",
      "publishing",
      "publishingAgain",
      "quiet",
    ]);

    await card(studio, "publishing").click();
    await studio
      .locator("#headline")
      .filter({ hasText: /^publishing$/ })
      .waitFor();
    assert.match(await sections("publishing").innerText(), /Publishes\s+RoleCreated/i);
    await openCard("No model");
    await card(studio, "failing").click();
    await studio
      .locator("#headline")
      .filter({ hasText: /^failing$/ })
      .waitFor();
    assert.match(await sections("failing").innerText(), /Raises\s+Expected\s+Denied[\s\S]*Unexpected\s+Broken/i);
    await sections("failing").locator("[data-card-link]", { hasText: "Denied" }).click();
    await studio
      .locator("#headline")
      .filter({ hasText: /^Denied$/ })
      .waitFor();

    await openCard("Role");
    await card(studio, "touching").click();
    await studio
      .locator("#headline")
      .filter({ hasText: /^touching$/ })
      .waitFor();
    assert.match(await sections("touching").innerText(), /Model\s+Role[\s\S]*Audit/i);

    // The events and the errors that operations share are one card each.
    await studio.locator("#kind-picker").selectOption("event");
    await card(studio, "RoleCreated").waitFor();
    assert.deepEqual(await names(), ["RoleCreated"]);
    await studio.locator("#kind-picker").selectOption("error");
    await card(studio, "Denied").waitFor();
    assert.deepEqual((await names()).sort(), ["Broken", "Denied"]);
  });

  test("a published message opens its publisher in Flow", async (t) => {
    const root = await temporaryWorkspace(t, "studio-publisher-");
    await writeFile(join(root, "app.ts"), plugged);
    const { studio } = await open(t, root);
    await card(studio, "endpoint").click();
    await card(studio, "handler").click();
    await studio.locator(".node:not(.inactive) .publish-annotation strong").click();
    await studio
      .locator("#headline")
      .filter({ hasText: /^store$/ })
      .waitFor();
    assert.equal(await studio.locator("#graph-view").inputValue(), "flow");
  });

  test("a card is searched in the navigator, and the card that is found has the menu of a card", async (t) => {
    const root = await temporaryWorkspace(t, "studio-send-");
    await writeFile(join(root, "app.ts"), source);
    const { studio } = await open(t, root);
    await studio.locator("#components-query").fill("hand");
    await studio
      .locator("#components-results")
      .getByRole("button", { name: /handler/ })
      .click();
    await studio.locator("#headline").filter({ hasText: "handler" }).waitFor();
    await card(studio, "handler").click({ button: "right" });
    assert.deepEqual(await studio.getByRole("menuitem").allInnerTexts(), ["Comment", "Explain", "Analyze"]);
    // This host takes no context from the page, so what the menu offers is there but not to be used.
    assert.equal(await studio.getByRole("menuitem", { name: "Explain" }).isDisabled(), true);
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
