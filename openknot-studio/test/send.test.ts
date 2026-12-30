import { choosePick, pickLabels, pickerValue } from "./fixtures/blueprint-picker.ts";
import { sceneAtRest } from "./fixtures/blueprint-scene.ts";
import { chooseKnot } from "./fixtures/blueprint-search.ts";
import { hostChat } from "./fixtures/chat.ts";
import { applicationGraph, flowGraph } from "./fixtures/containers.ts";
import { files } from "./fixtures/discovery.ts";
import { hostPage } from "./fixtures/host-page.ts";
import { hostSettings } from "./fixtures/settings.ts";
import { connectStudio } from "./fixtures/studio.ts";
import { packageManifest, temporaryWorkspace } from "./fixtures/workspace.ts";
import type { McpUiMessageRequest } from "@modelcontextprotocol/ext-apps/app-bridge";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { build } from "esbuild";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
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
    const chat = hostChat();
    await page.exposeFunction("receiveTool", async (call: Opened["calls"][number]) => {
      const kept = settings.answer(call) ?? chat.answer(call);
      if (kept) {
        return kept;
      }
      opened.calls.push(call);
      const args = call.arguments as { applicationId?: string; containerId?: string } | undefined;
      if (call.name === "studio_containers" || call.name === "studio_container") {
        const { containers } = await flowGraph(root, args?.applicationId);
        if (call.name === "studio_containers") {
          return {
            content: [],
            structuredContent: {
              containers: containers.map(({ id, name, ambiguous }) => ({
                id,
                name,
                ...(ambiguous ? { ambiguous } : {}),
              })),
            },
          };
        }
        const container = containers.find(({ id }) => id === args?.containerId);
        return { content: [], structuredContent: container ? container.graph : { missing: true } };
      }
      return answer(call, (await applicationGraph(root, args?.applicationId)) as CallToolResult);
    });
    await page.addScriptTag({ content: host });
    await page.evaluate((args) => openStudio(...args), [
      html,
      (await applicationGraph(root)) as CallToolResult,
      {},
      { openLinks: {}, serverTools: {}, message: { text: {}, resourceLink: {} } },
    ] as const);
    opened.studio = page.frameLocator("iframe");
    await opened.studio.locator('#stage[aria-busy="false"]').waitFor();
    return opened;
  }
  const knot = (studio: Opened["studio"], name: string) =>
    studio
      .locator(".node:not(.inactive)")
      .filter({ has: studio.locator(".node-copy").getByText(name, { exact: true }).and(studio.locator(".node-name")) });

  test("the Blueprint shows the knots of the selected target, opens one with its code and Back returns", async (t) => {
    const root = await temporaryWorkspace(t, "studio-blueprint-");
    const file = join(root, "app.ts");
    await writeFile(file, source);
    const { studio, links } = await open(t, root);
    await studio
      .locator("#headline")
      .filter({ hasText: basename(root) })
      .waitFor();
    assert.equal(await studio.locator("#headline").innerText(), basename(root));
    assert.equal(await studio.locator("#back").isDisabled(), true);
    await knot(studio, "endpoint").click();
    await studio.locator("#headline").filter({ hasText: "endpoint" }).waitFor();
    assert.equal(await studio.locator("#back").isEnabled(), true);
    await knot(studio, "access").waitFor();
    await studio.locator("#source-toggle").click();
    await studio.locator("#source-code").filter({ hasText: "expose" }).waitFor();
    assert.equal(await studio.locator("#source-filename").innerText(), "app.ts:5");
    await studio.locator("#source-filename").click();
    await until(() => links.length);
    assert.deepEqual(links, [`${pathToFileURL(file)}#L5`]);
    await studio.locator("#back").click();
    await studio
      .locator("#headline")
      .filter({ hasText: basename(root) })
      .waitFor();
    assert.equal(await studio.locator("#back").isDisabled(), true);
  });

  test("a port opens the plug that implements it, and a knot shows what it publishes", async (t) => {
    const root = await temporaryWorkspace(t, "studio-plugs-");
    await writeFile(join(root, "app.ts"), plugged);
    const { studio } = await open(t, root);
    await studio
      .locator("#headline")
      .filter({ hasText: basename(root) })
      .waitFor();
    await studio.locator(".floating-label", { hasText: "OUTPUT PLUGS" }).waitFor({ state: "attached" });
    await knot(studio, "endpoint").click();
    await knot(studio, "handler").click();
    await studio.locator("#headline").filter({ hasText: "handler" }).waitFor();
    assert.match(await studio.locator(".node:not(.inactive) .knot-sections").innerText(), /Publishes\s+store/i);
    await studio.locator(".node:not(.inactive) .plug-link", { hasText: "implementation" }).click();
    await studio.locator("#headline").filter({ hasText: "implementation" }).waitFor();
    await knot(studio, "store").filter({ hasText: "Binding" }).waitFor();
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
    await knot(studio, "endpoint").waitFor();
    assert.equal(await picker.isHidden(), true);

    await studio.locator("#graph-view").selectOption("container");
    await studio.locator("#headline").filter({ hasText: "Container" }).waitFor();
    assert.equal(await picker.isHidden(), true);

    await studio.locator("#graph-view").selectOption("flow");
    await studio
      .locator("#headline")
      .filter({ hasText: /^Flow · Exposure$/ })
      .waitFor();
    assert.equal(await picker.isVisible(), true);
    assert.deepEqual(await pickLabels(studio), ["All", "Exposure", "Command", "Guard", "Unit of Work"]);
    assert.equal(await pickerValue(studio), "expose");
    await sceneAtRest(studio);
    assert.deepEqual(await studio.locator(".node:not(.inactive) .node-name").allInnerTexts(), ["endpoint"]);

    await choosePick(studio, "command");
    await studio.locator("#headline").filter({ hasText: "Flow · Command" }).waitFor();
    await knot(studio, "handler").waitFor();
    assert.deepEqual(await studio.locator(".node:not(.inactive) .node-name").allInnerTexts(), ["handler"]);
    await choosePick(studio, "");
    await studio
      .locator("#headline")
      .filter({ hasText: /^Flow$/ })
      .waitFor();
    await knot(studio, "endpoint").waitFor();
    await knot(studio, "handler").waitFor();

    await studio.locator("#graph-view").selectOption("behavior");
    await studio.locator("#description").filter({ hasText: "No knots in this view." }).waitFor();
    assert.deepEqual(await pickLabels(studio), ["All"]);
    await studio.locator("#graph-view").selectOption("application");
    await knot(studio, "endpoint").waitFor();
    assert.equal(await picker.isHidden(), true);
  });

  test("the category and the kind stay while the graph is read again", async (t) => {
    const root = await temporaryWorkspace(t, "studio-category-refresh-");
    await writeFile(join(root, "app.ts"), source);
    const { studio } = await open(t, root);
    await studio.locator("#graph-view").selectOption("flow");
    await choosePick(studio, "command");
    await studio.locator("#headline").filter({ hasText: "Flow · Command" }).waitFor();
    await studio.locator("#refresh").click();
    await studio.locator('#stage[aria-busy="false"]').waitFor();
    assert.equal(await studio.locator("#graph-view").inputValue(), "flow");
    assert.equal(await pickerValue(studio), "command");
    await studio.locator("#headline").filter({ hasText: "Flow · Command" }).waitFor();
    await knot(studio, "handler").waitFor();
  });

  test("Behavior opens on Operations, Flow on Exposures, and Infrastructure on All", async (t) => {
    const root = await temporaryWorkspace(t, "studio-behavior-default-");
    await writeFile(join(root, "app.ts"), behavioral);
    const { studio } = await open(t, root);
    await studio.locator("#graph-view").selectOption("behavior");
    await studio.locator("#headline").filter({ hasText: "Behavior · Operation" }).waitFor();
    assert.equal(await pickerValue(studio), "operation");
    await choosePick(studio, "");
    await studio
      .locator("#headline")
      .filter({ hasText: /^Behavior$/ })
      .waitFor();
    await studio.locator("#graph-view").selectOption("flow");
    assert.equal(await pickerValue(studio), "expose");
    assert.equal(await studio.locator("#headline").innerText(), "Flow · Exposure");
    await studio.locator("#graph-view").selectOption("infrastructure");
    assert.equal(await pickerValue(studio), "");
    assert.equal(await studio.locator("#headline").innerText(), "Infrastructure");
  });

  test("Behavior keeps model members separate and groups operations by model only when selected", async (t) => {
    const root = await temporaryWorkspace(t, "studio-behavior-");
    await writeFile(join(root, "app.ts"), behavioral);
    const { studio } = await open(t, root);
    const names = () => studio.locator(".node:not(.inactive) .node-name").allInnerTexts();
    const openKnot = async (name: string) => {
      await studio.locator("#overview").click();
      await knot(studio, name).click();
      await studio
        .locator("#headline")
        .filter({ hasText: new RegExp(`^${name}$`) })
        .waitFor();
      // The knots that come are active once they are where they go.
      await sceneAtRest(studio);
    };
    await studio.locator("#graph-view").selectOption("behavior");
    // All lists models and operations independently.
    await choosePick(studio, "");
    await knot(studio, "Role").waitFor();
    assert.deepEqual(await pickLabels(studio), ["All", "Model", "Operation", "Event", "Error"]);
    await sceneAtRest(studio);
    assert.deepEqual((await names()).sort(), [
      "Audit",
      "Role",
      "failing",
      "failingAgain",
      "modelled",
      "publishing",
      "publishingAgain",
      "quiet",
      "touching",
    ]);
    await openKnot("Role");
    assert.deepEqual((await names()).sort(), ["Role", "create"]);
    await openKnot("Audit");
    assert.deepEqual((await names()).sort(), ["Audit", "stamp"]);

    await choosePick(studio, "operation");
    await studio.locator("#group-by-model").check();
    await knot(studio, "No model").waitFor();
    await sceneAtRest(studio);
    assert.deepEqual((await names()).sort(), ["Audit", "No model", "Role"]);
    await openKnot("Role");
    assert.deepEqual((await names()).sort(), ["Role", "modelled", "touching"]);
    await openKnot("Audit");
    assert.deepEqual((await names()).sort(), ["Audit", "touching"]);
    await openKnot("No model");
    assert.deepEqual((await names()).sort(), [
      "No model",
      "failing",
      "failingAgain",
      "publishing",
      "publishingAgain",
      "quiet",
    ]);

    await knot(studio, "publishing").click();
    await studio
      .locator("#headline")
      .filter({ hasText: /^publishing$/ })
      .waitFor();
    // What an operation has is the knots around it, and no list beside it.
    await knot(studio, "RoleCreated").waitFor();
    assert.deepEqual((await names()).sort(), ["Input", "RoleCreated", "publishing"]);
    assert.equal(await studio.locator(".knot-sections").count(), 0);
    await openKnot("No model");
    await knot(studio, "failing").click();
    await studio
      .locator("#headline")
      .filter({ hasText: /^failing$/ })
      .waitFor();
    // The two errors of the operation are one knot, which lists them, and a row leads to its error.
    await knot(studio, "Errors (2)").waitFor();
    assert.deepEqual((await names()).sort(), ["Errors (2)", "Input", "failing"]);
    await knot(studio, "Errors (2)").locator("[data-expand]").click();
    await knot(studio, "Errors (2)").locator(".node-list-row", { hasText: "Denied" }).click();
    await studio
      .locator("#headline")
      .filter({ hasText: /^Denied$/ })
      .waitFor();

    await openKnot("Role");
    await knot(studio, "touching").click();
    await studio
      .locator("#headline")
      .filter({ hasText: /^touching$/ })
      .waitFor();
    await knot(studio, "Audit").waitFor();
    // The operation is opened from Role, which is behind it: Role is not a second knot of it, and its other model is.
    assert.deepEqual((await names()).sort(), ["Audit", "Input", "touching"]);

    // The events and the errors that operations share are one knot each.
    await choosePick(studio, "event");
    await knot(studio, "RoleCreated").waitFor();
    assert.deepEqual(await names(), ["RoleCreated"]);
    await choosePick(studio, "error");
    await knot(studio, "Denied").waitFor();
    assert.deepEqual((await names()).sort(), ["Broken", "Denied"]);
  });

  test("a published message opens its publisher in Flow", async (t) => {
    const root = await temporaryWorkspace(t, "studio-publisher-");
    await writeFile(join(root, "app.ts"), plugged);
    const { studio } = await open(t, root);
    await knot(studio, "endpoint").click();
    await knot(studio, "handler").click();
    await studio.locator(".node:not(.inactive) .knot-sections [data-event-link] strong").click();
    await studio
      .locator("#headline")
      .filter({ hasText: /^store$/ })
      .waitFor();
    assert.equal(await studio.locator("#graph-view").inputValue(), "flow");
  });

  test("a knot is searched in the graph, and the knot that is found has the menu of a knot", async (t) => {
    const root = await temporaryWorkspace(t, "studio-send-");
    await writeFile(join(root, "app.ts"), source);
    const { studio } = await open(t, root);
    await chooseKnot(studio, "handler");
    await studio.locator("#headline").filter({ hasText: "handler" }).waitFor();
    await knot(studio, "handler").click({ button: "right" });
    assert.deepEqual(await studio.getByRole("menuitem").allInnerTexts(), ["Add to chat", "Ask", "Explain"]);
  });

  test("Refresh keeps the selected knot, and a failed Refresh keeps the graph and says why", async (t) => {
    const root = await temporaryWorkspace(t, "studio-refresh-");
    const file = join(root, "app.ts");
    await writeFile(file, source);
    let failing = false;
    const { studio } = await open(t, root, (_, result) =>
      failing ? ({ isError: true, content: [{ type: "text", text: "analysis failed" }] } as CallToolResult) : result,
    );
    await knot(studio, "endpoint").click();
    await knot(studio, "access").click();
    await studio.locator("#headline").filter({ hasText: "access" }).waitFor();
    await writeFile(file, `// moved down\n${source}`);
    await studio.locator("#refresh").click();
    await studio.locator('#stage[aria-busy="false"]').waitFor();
    await studio.locator("#headline").filter({ hasText: "access" }).waitFor();
    await studio.locator("#source-toggle").click();
    assert.equal(await studio.locator("#source-filename").innerText(), "app.ts:4");
    failing = true;
    await studio.locator("#refresh").click();
    await studio.locator("#notice").filter({ hasText: "analysis failed" }).waitFor();
    await studio.locator("#notice").filter({ hasText: "showing the last successful graph" }).waitFor();
    await studio.locator("#headline").filter({ hasText: "access" }).waitFor();
  });

  test("Refresh asks for the graph of the target that is chosen, and the picker keeps it", async (t) => {
    const root = await temporaryWorkspace(t, "studio-target-refresh-");
    const flowPackage = (folder: string, name: string) =>
      files(root, {
        [`${folder}/package.json`]: packageManifest({ name: `@packages/${name}` }),
        [`${folder}/flow.ts`]: `import { expose } from "@openknot-ts/flow";
import { provideFlow } from "@openknot-ts/flow/wire";
export const flow = provideFlow([expose({})]);
`,
      });
    await flowPackage("b", "second");
    const catalogue = (await applicationGraph(root)).structuredContent.applications;
    const second = catalogue.find(({ name }) => name === "second")!;
    const { studio, calls } = await open(t, root);
    await studio.locator("#application").selectOption(second.id);
    await studio.locator('#stage[aria-busy="false"]').waitFor();
    await studio.locator("#headline").filter({ hasText: "second" }).waitFor();
    await flowPackage("a", "first");
    const before = calls.length;
    await studio.locator("#refresh").click();
    await studio.locator('#stage[aria-busy="false"]').waitFor();
    const graphs = calls.slice(before).filter(({ name }) => name === "studio_graph");
    assert.equal(graphs.length, 1);
    assert.equal(graphs[0]?.arguments?.applicationId, second.id);
    assert.equal(await studio.locator("#application").inputValue(), second.id);
    await studio.locator("#headline").filter({ hasText: "second" }).waitFor();
  });

  test("the picker lists the Flow and Behavior targets, and no App, and shows the one that is chosen", async (t) => {
    const root = await temporaryWorkspace(t, "studio-picker-");
    await writeFile(join(root, "app.ts"), source);
    const { studio } = await open(t, root);
    const kinds = await studio
      .locator("#application optgroup")
      .evaluateAll((groups) => groups.map((g) => (g as HTMLOptGroupElement).label));
    assert.ok(kinds.includes("Flow") && !kinds.includes("App"), kinds.join());
    await studio
      .locator("#application")
      .selectOption({ index: (await studio.locator("#application option").count()) - 1 });
    await studio.locator('#stage[aria-busy="false"]').waitFor();
    assert.notEqual(await studio.locator("#headline").innerText(), "");
  });
});

async function until(happened: () => unknown): Promise<void> {
  for (let attempt = 0; !happened(); attempt++) {
    assert.ok(attempt < 200, "it did not happen");
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}
