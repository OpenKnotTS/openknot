import { nodeIdentity } from "../src/graph.ts";
import { hostPage } from "./fixtures/host-page.ts";
import { hostSettings } from "./fixtures/settings.ts";
import { connectStudio } from "./fixtures/studio.ts";
import type {
  McpUiHostCapabilities,
  McpUiHostContext,
  McpUiMessageRequest,
  McpUiRequestDisplayModeRequest,
  McpUiUpdateModelContextRequest,
} from "@modelcontextprotocol/ext-apps/app-bridge";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { build } from "esbuild";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { after, before, describe, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright-core";
import type { Browser } from "playwright-core";

const executablePath = process.env.CHROME_PATH ?? "/usr/bin/google-chrome";
const skip = !existsSync(executablePath) && "set CHROME_PATH to run against a Chrome executable";

const target = "static:flow:app.ts";
const label = "flow — app.ts:1";
const second = "static:flow:other.ts";
const selection = { applicationId: target };
const version = "a".repeat(64);
const describeGraph = (name: string, file: string) => ({
  root: "/",
  definitions: [
    {
      id: 1,
      kind: "guard",
      names: [name],
      location: {
        file: `/${file}`,
        line: 1,
        uri: `file:///${file}#L1`,
        declaration: name,
        source: `const ${name} = guard()({ run() {} });`,
      },
      binding: "unknown",
      lifetime: "unknown",
      dependencies: [],
      references: [],
      decorations: [],
    },
  ],
  problems: [],
});
// The report names the declaration of the card by what the page also computes of its graph.
const place = {
  path: "pkg/api/app.ts",
  line: 1,
  uri: "file:///pkg/api/app.ts#L1",
  identity: nodeIdentity(describeGraph("access", "pkg/api/app.ts").definitions[0]!, "/"),
};
const applications = [
  { id: target, name: "flow", kind: "flow", file: "app.ts", line: 1 },
  { id: second, name: "other", kind: "flow", file: "other.ts", line: 1 },
];
const guard = (id: string, name: string) => ({
  id,
  label: name,
  description: "Guard definition changed",
  before: place,
  after: place,
});
const ready = (guards: ReturnType<typeof guard>[], summary = "Guard changed", id = version) => ({
  status: "ready",
  phase: "implementation",
  selection,
  id,
  summary,
  files: [{ status: "M", path: "pkg/api/app.ts" }],
  patch:
    "diff --git a/pkg/api/app.ts b/pkg/api/app.ts\n--- a/pkg/api/app.ts\n+++ b/pkg/api/app.ts\n@@ -1 +1 @@\n-old\n+new\n",
  guards,
  changes: [],
  flows: [{ label: "entry" }],
  conflicts: [],
  pending: [],
});
const text = (value: string): CallToolResult => ({ content: [{ type: "text", text: value }] });

describe("Changes in a host", { skip }, () => {
  let browser: Browser;
  let html: string;
  let host: string;
  before(async () => {
    const { client } = await connectStudio();
    try {
      const resource = await client.readResource({ uri: "ui://openknot/studio.html" });
      const page = resource.contents[0];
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

  /** The page of Studio in a host that speaks the MCP Apps protocol, and everything that the page asked of the host. */
  async function open(
    t: { after(run: () => unknown): void },
    options: {
      capabilities?: McpUiHostCapabilities;
      exactly?: McpUiHostCapabilities;
      context?: McpUiHostContext;
      /** The result that the host replays to the page, which is the graph of the target by default. */
      replay?: CallToolResult;
    } = {},
  ) {
    const page = await hostPage(browser);
    t.after(() => page.close());
    page.setDefaultTimeout(8000);
    const state = {
      report: { status: "none" } as Record<string, unknown>,
      /** The answers of `blueprint_apply`, first first. */
      applies: [] as CallToolResult[],
      graph: describeGraph("access", "pkg/api/app.ts"),
      calls: [] as { name: string; arguments?: Record<string, unknown> | undefined }[],
      messages: [] as McpUiMessageRequest["params"][],
      contexts: [] as McpUiUpdateModelContextRequest["params"][],
      modes: [] as McpUiRequestDisplayModeRequest["params"]["mode"][],
      links: [] as string[],
      /** What the host says when it cannot open a link, if it cannot. */
      linkError: "",
      /** What the host says when it does not take the context, if it does not. */
      contextError: "",
    };
    const answered = (name: string) => state.calls.filter((call) => call.name === name).length;
    const graphResult = (id: string) => ({
      content: [],
      structuredContent: {
        applications,
        selectedApplicationId: id,
        descriptionGraph: id === second ? describeGraph("audit", "other.ts") : state.graph,
      },
    });
    await page.exposeFunction("receiveMessage", (params: McpUiMessageRequest["params"]) => {
      state.messages.push(params);
      return {};
    });
    await page.exposeFunction("receiveLink", (url: string) => {
      if (state.linkError) {
        throw new Error(state.linkError);
      }
      state.links.push(url);
      return {};
    });
    await page.exposeFunction("receiveContext", (params: McpUiUpdateModelContextRequest["params"]) => {
      if (state.contextError) {
        throw new Error(state.contextError);
      }
      state.contexts.push(params);
    });
    await page.exposeFunction("receiveDisplayMode", (mode: McpUiRequestDisplayModeRequest["params"]["mode"]) => {
      state.modes.push(mode);
    });
    const settings = hostSettings();
    await page.exposeFunction(
      "receiveTool",
      ({ name, arguments: given }: { name: string; arguments?: Record<string, unknown> }) => {
        const kept = settings.answer({ name, arguments: given });
        if (kept) {
          return kept;
        }
        state.calls.push({ name, arguments: given });
        if (name === "graph") {
          return graphResult(given?.applicationId === second ? second : target);
        }
        if (name === "blueprint_approve_architecture") {
          const architecture = state.report.architecture as Record<string, unknown>;
          state.report = { ...state.report, status: "approved", architecture: { ...architecture, status: "approved" } };
          return { content: [], structuredContent: state.report };
        }
        if (name === "blueprint_apply") {
          return state.applies.shift() ?? text("The proposal is unknown.");
        }
        assert.equal(name, "blueprint_status");
        // The panel asks for the target that it shows, which the report may be about or not.
        assert.ok(given?.applicationId === target || given?.applicationId === second);
        return { content: [], structuredContent: state.report };
      },
    );
    await page.addScriptTag({ content: host });
    await page.evaluate((args) => openStudio(...args), [
      html,
      options.replay ?? graphResult(target),
      options.context ?? {},
      options.exactly ?? {
        message: { text: {}, resourceLink: {} },
        serverTools: {},
        openLinks: {},
        ...options.capabilities,
      },
    ] as Parameters<typeof openStudio>);
    const studio = page.frameLocator("iframe");
    // A host that does not call the tools leaves Refresh closed.
    await studio.locator(options.exactly && !options.exactly.serverTools ? "#refresh" : "#refresh:enabled").waitFor();
    const toggle = studio.locator("#change-toggle");
    const panel = studio.locator("#change-panel");
    return { page, studio, toggle, panel, state, answered };
  }

  test("Changes reviews the report of a proposal on the Blueprint", async (t) => {
    const { studio, toggle, panel, state } = await open(t);
    assert.equal(await panel.isHidden(), true);
    await toggle.click();
    await panel.waitFor();
    assert.equal(await toggle.getAttribute("aria-pressed"), "true");
    await studio.getByText("No change is proposed.", { exact: true }).waitFor();
    state.report = {
      ...ready([guard("guard-1", "access")]),
      // The files come in another order than their sections, and a change of type is two sections of one file.
      files: [
        { status: "M", path: "pkg/api/app.ts" },
        { status: "T", path: "link.ts" },
        { status: "M", path: "docs/app.ts" },
      ],
      patch:
        "diff --git a/docs/app.ts b/docs/app.ts\n--- a/docs/app.ts\n+++ b/docs/app.ts\n@@ -1 +1 @@\n-before\n+after\n" +
        "diff --git a/link.ts b/link.ts\ndeleted file mode 100644\n--- a/link.ts\n+++ /dev/null\n@@ -1 +0,0 @@\n-removed\n" +
        "diff --git a/link.ts b/link.ts\nnew file mode 120000\n--- /dev/null\n+++ b/link.ts\n@@ -0,0 +1 @@\n+target\n" +
        "diff --git a/pkg/api/app.ts b/pkg/api/app.ts\n--- a/pkg/api/app.ts\n+++ b/pkg/api/app.ts\n@@ -1 +1 @@\n-old\n+new\n",
      pending: ["Check runtime"],
    };
    await studio.getByRole("button", { name: "Refresh preview" }).click();
    await studio.getByRole("heading", { name: `Target: ${label}` }).waitFor();
    await studio.getByText("Check runtime", { exact: true }).waitFor();
    await studio.getByText("guard-1 · access", { exact: false }).first().waitFor();
    // The guard change is marked on its card, and the card opens the proposed change of its file.
    await studio.locator(".node.review-change").filter({ hasText: "access" }).first().waitFor();
    // The review is of one target: another target carries no marks, and the first one has them again when it is back.
    await studio.locator("#application").selectOption(second);
    await studio.locator("#target-name").filter({ hasText: "other" }).waitFor();
    await studio.locator("#refresh:enabled").waitFor();
    await studio.locator(".node").filter({ hasText: "audit" }).first().waitFor();
    assert.equal(await studio.locator(".node.review-change, .node.review-ok, .node.review-new").count(), 0);
    await studio.locator("#application").selectOption(target);
    await studio.locator("#target-name").filter({ hasText: "flow" }).waitFor();
    await studio.locator("#refresh:enabled").waitFor();
    await studio.locator(".node.review-change").filter({ hasText: "access" }).first().waitFor();
    // A refresh counts the nodes in another order: the mark stays on the declaration that the report names.
    const reordered = describeGraph("access", "pkg/api/app.ts");
    const [first] = reordered.definitions;
    reordered.definitions = [
      { ...first!, names: ["added"], location: { ...first!.location, declaration: "added" } },
      { ...first!, id: 2 },
    ];
    state.graph = reordered;
    await studio.locator("#refresh").click();
    await studio.locator("#refresh:enabled").waitFor();
    await studio.locator(".node.review-change").filter({ hasText: "access" }).first().waitFor();
    assert.equal(await studio.locator(".node.review-change").filter({ hasText: "added" }).count(), 0);
    // The card opens the change of its own file, whatever other files the patch has.
    await studio.locator(".change-row").filter({ hasText: "guard-1" }).click();
    await studio.locator("#headline").filter({ hasText: "access" }).waitFor();
    await studio.locator("#source-code .diff-added").filter({ hasText: "new" }).waitFor();
    await studio.locator("#source-code .diff-removed").filter({ hasText: "old" }).waitFor();
    assert.equal(await studio.locator("#source-code .diff-added").filter({ hasText: "after" }).count(), 0);
    await studio.locator(".change-row").filter({ hasText: "M · docs/app.ts" }).click();
    await studio.locator("#source-code .diff-added").filter({ hasText: "after" }).waitFor();
    await studio.locator(".change-row").filter({ hasText: "T · link.ts" }).click();
    await studio.locator("#source-code .diff-removed").filter({ hasText: "removed" }).waitFor();
    await studio.locator("#source-code .diff-added").filter({ hasText: "target" }).waitFor();

    // A proposal that conflicts says where, and its files still open.
    state.report = {
      status: "conflict",
      selection,
      id: version,
      summary: "The proposal conflicts.",
      conflicts: [{ label: "Two guards for one route" }],
      files: [{ status: "M", path: "pkg/api/app.ts" }],
      patch:
        "diff --git a/pkg/api/app.ts b/pkg/api/app.ts\n--- a/pkg/api/app.ts\n+++ b/pkg/api/app.ts\n@@ -1 +1 @@\n-first\n+second\n",
      guards: [],
    };
    await studio.getByRole("button", { name: "Refresh preview" }).click();
    await studio.locator("#review-message").filter({ hasText: "The proposal conflicts." }).waitFor();
    await studio.locator(".change-row").filter({ hasText: "Two guards for one route" }).waitFor();
    await studio.locator(".change-row").filter({ hasText: "M · pkg/api/app.ts" }).click();
    await studio.locator("#source-code .diff-added").filter({ hasText: "second" }).waitFor();
    assert.equal(await studio.locator(".node.review-change").count(), 0);

    // Git quotes a path that has a quote, a backslash or a non-ASCII byte in a header, and names the files unquoted.
    state.report = {
      status: "ready",
      selection,
      id: version,
      summary: "Files were added.",
      files: [
        { status: "A", path: "é.ts" },
        { status: "A", path: "sp ace.ts" },
        { status: "A", path: 'q"uote.ts' },
      ],
      patch:
        'diff --git "a/\\303\\251.ts" "b/\\303\\251.ts"\nnew file mode 100644\n--- /dev/null\n+++ "b/\\303\\251.ts"\n@@ -0,0 +1 @@\n+accent\n' +
        "diff --git a/sp ace.ts b/sp ace.ts\nnew file mode 100644\n--- /dev/null\n+++ b/sp ace.ts\t\n@@ -0,0 +1 @@\n+space\n" +
        'diff --git "a/q\\"uote.ts" "b/q\\"uote.ts"\nnew file mode 100644\n--- /dev/null\n+++ "b/q\\"uote.ts"\n@@ -0,0 +1 @@\n+quote\n',
      guards: [],
    };
    await studio.getByRole("button", { name: "Refresh preview" }).click();
    for (const [path, added] of [
      ["é.ts", "accent"],
      ["sp ace.ts", "space"],
      ['q"uote.ts', "quote"],
    ] as const) {
      await studio
        .locator(".change-row")
        .filter({ hasText: `A · ${path}` })
        .click();
      await studio.locator("#source-code .diff-added").filter({ hasText: added }).waitFor();
    }

    // Closing the review returns the Blueprint to its graph.
    await toggle.click();
    await panel.waitFor({ state: "hidden" });
    assert.equal(await studio.locator(".node.review-change").count(), 0);
  });

  test("Send posts the change to the conversation, and the proposal is looked for only while the panel is open", async (t) => {
    const { studio, toggle, panel, state, answered } = await open(t, {
      capabilities: { updateModelContext: { text: {}, structuredContent: {} } },
    });
    // The selected card is the link that goes with the change.
    await studio.locator(".node:not(.inactive)").filter({ hasText: "access" }).first().click();
    await toggle.click();
    await panel.waitFor();
    const send = studio.getByRole("button", { name: "Send", exact: true });
    assert.equal(await send.isDisabled(), true);
    await studio.getByText("No change is proposed.", { exact: true }).waitFor();
    // A proposal is awaited: the panel looks again by itself while there is none.
    const opened = answered("blueprint_status");
    assert.ok(opened >= 1);
    while (answered("blueprint_status") < opened + 1) {
      await sleep(100);
    }

    await studio.locator("#change-request").fill("Require a role for the access guard.");
    await send.click();
    await studio.getByText("The change was sent. The proposal appears here once it is made.").waitFor();
    assert.equal(state.messages.length, 1);
    const [message] = state.messages;
    assert.equal(message?.role, "user");
    const selectionText = JSON.stringify(selection);
    // The change is asked for as the cards of an architecture first, by the tool that takes them.
    assert.equal(message?.content.length, 2);
    assert.deepEqual(message?.content[0], {
      type: "resource_link",
      uri: "file:///pkg/api/app.ts#L1",
      name: "access",
    });
    const sent = message?.content[1];
    assert.equal(sent?.type, "text");
    assert.ok(
      sent?.type === "text" &&
        sent.text.startsWith(
          "Require a role for the access guard.\n\n" +
            `Target: ${label}\n` +
            `Propose the architecture of this change with the \`blueprint_propose_architecture\` tool, selection ${selectionText}:`,
        ),
      JSON.stringify(sent),
    );
    // The host has the capability: the selection is told to it as context too.
    assert.equal(state.contexts.length, 1);
    assert.deepEqual(state.contexts[0]?.structuredContent, { selection });
    assert.equal(state.contexts[0]?.content?.length, 1);
    assert.equal(await studio.locator("#change-request").inputValue(), "");

    // The proposal that is made after the change was sent is shown when the panel looks again.
    state.report = ready([guard("guard-1", "access")], "Role required");
    await studio.locator("#review-message").filter({ hasText: "Role required" }).waitFor();
    await studio.locator(".node.review-change").filter({ hasText: "access" }).first().waitFor();
    // A proposal that was made is not looked for again: the panel stops.
    let calls = answered("blueprint_status");
    await sleep(3600);
    assert.equal(answered("blueprint_status"), calls);

    // A revision is another Send: the panel looks for a proposal other than the one that is shown.
    await studio.locator("#change-request").fill("Also log the denial.");
    await send.click();
    await studio.getByText("The change was sent. The proposal appears here once it is made.").waitFor();
    assert.equal(state.messages.length, 2);
    calls = answered("blueprint_status");
    while (answered("blueprint_status") < calls + 1) {
      await sleep(100);
    }
    state.report = ready([guard("guard-1", "access")], "Denial logged", "b".repeat(64));
    await studio.locator("#review-message").filter({ hasText: "Denial logged" }).waitFor();

    // Closing the panel stops the looking; opening it again resumes only when no proposal is shown.
    await toggle.click();
    await panel.waitFor({ state: "hidden" });
    state.report = { status: "none" };
    calls = answered("blueprint_status");
    await sleep(3600);
    assert.equal(answered("blueprint_status"), calls);
    await toggle.click();
    await panel.waitFor();
    await studio.getByText("No change is proposed.", { exact: true }).waitFor();
    calls = answered("blueprint_status");
    while (answered("blueprint_status") < calls + 1) {
      await sleep(100);
    }
  });

  test("Send tells the host only the kinds of context that it takes, and posts the message when the host does not take them", async (t) => {
    const textOnly = await open(t, { capabilities: { updateModelContext: { text: {} } } });
    await textOnly.studio.locator(".node:not(.inactive)").filter({ hasText: "access" }).first().click();
    await textOnly.toggle.click();
    await textOnly.panel.waitFor();
    await textOnly.studio.locator("#change-request").fill("Rename the guard.");
    await textOnly.studio.getByRole("button", { name: "Send", exact: true }).click();
    await textOnly.studio.getByText("The change was sent. The proposal appears here once it is made.").waitFor();
    assert.equal(textOnly.state.contexts.length, 1);
    assert.equal(textOnly.state.contexts[0]?.content?.[0]?.type, "text");
    assert.equal(textOnly.state.contexts[0]?.structuredContent, undefined);

    const structuredOnly = await open(t, { capabilities: { updateModelContext: { structuredContent: {} } } });
    await structuredOnly.studio.locator(".node:not(.inactive)").filter({ hasText: "access" }).first().click();
    await structuredOnly.toggle.click();
    await structuredOnly.panel.waitFor();
    await structuredOnly.studio.locator("#change-request").fill("Rename the guard.");
    await structuredOnly.studio.getByRole("button", { name: "Send", exact: true }).click();
    await structuredOnly.studio.getByText("The change was sent. The proposal appears here once it is made.").waitFor();
    assert.equal(structuredOnly.state.contexts.length, 1);
    assert.equal(structuredOnly.state.contexts[0]?.content, undefined);
    assert.deepEqual(structuredOnly.state.contexts[0]?.structuredContent, { selection });

    // A host that lists no kind of content takes no context at all.
    const none = await open(t, { capabilities: { updateModelContext: {} } });
    await none.toggle.click();
    await none.panel.waitFor();
    await none.studio.locator("#change-request").fill("Rename the guard.");
    await none.studio.getByRole("button", { name: "Send", exact: true }).click();
    await none.studio.getByText("The change was sent. The proposal appears here once it is made.").waitFor();
    assert.equal(none.state.contexts.length, 0);
  });

  test("a host that rejects the context still gets the message, and the panel says why", async (t) => {
    const { studio, toggle, panel, state } = await open(t, {
      capabilities: { updateModelContext: { text: {} } },
    });
    state.contextError = "the context is full";
    await studio.locator(".node:not(.inactive)").filter({ hasText: "access" }).first().click();
    await toggle.click();
    await panel.waitFor();
    await studio.locator("#change-request").fill("Rename the guard.");
    await studio.getByRole("button", { name: "Send", exact: true }).click();
    await studio
      .locator("#review-message")
      .filter({ hasText: "The change was sent. The proposal appears here once it is made." })
      .filter({ hasText: "The host did not take the selection as context: " })
      .filter({ hasText: "the context is full" })
      .waitFor();
    assert.equal(state.contexts.length, 0);
    assert.equal(state.messages.length, 1);
    assert.equal(await studio.locator("#change-request").inputValue(), "");
  });

  test("Send tells no context to a host without the capability, and a change is sent without a card", async (t) => {
    const { studio, toggle, panel, state } = await open(t);
    await toggle.click();
    await panel.waitFor();
    await studio.locator("#change-request").fill("Rename the guard.");
    await studio.getByRole("button", { name: "Send", exact: true }).click();
    await studio.getByText("The change was sent. The proposal appears here once it is made.").waitFor();
    assert.equal(state.contexts.length, 0);
    assert.equal(state.messages.length, 1);
    assert.deepEqual(
      state.messages[0]?.content.map((block) => block.type),
      ["text"],
    );
  });

  test("Apply is open only when every guard change is checked, and sends exactly the checked ones", async (t) => {
    const { studio, toggle, panel, state, answered } = await open(t);
    await toggle.click();
    await panel.waitFor();
    const apply = studio.getByRole("button", { name: "Apply", exact: true });
    const boxes = studio.locator("#review-guards input");
    // Without a proposal there is nothing to apply.
    assert.equal(await studio.locator("#review-approval").isHidden(), true);

    state.report = ready([guard("guard-1", "access"), guard("guard-2", "audit")]);
    await studio.getByRole("button", { name: "Refresh preview" }).click();
    await boxes.first().waitFor();
    assert.equal(await boxes.count(), 2);
    assert.equal(await boxes.evaluateAll((all) => all.some((box) => (box as HTMLInputElement).checked)), false);
    assert.equal(await apply.isDisabled(), true);
    await boxes.nth(0).check();
    assert.equal(await apply.isDisabled(), true);
    await boxes.nth(1).check();
    assert.equal(await apply.isEnabled(), true);
    await boxes.nth(0).uncheck();
    assert.equal(await apply.isDisabled(), true);
    await boxes.nth(0).check();

    // The tool refuses: what it says is shown as it is, and the review stays.
    state.applies.push({ ...text("The base changed since the dry run."), isError: true });
    await apply.click();
    await studio.locator("#review-message").filter({ hasText: "The base changed since the dry run." }).waitFor();
    assert.deepEqual(
      state.calls.filter((call) => call.name === "blueprint_apply"),
      [{ name: "blueprint_apply", arguments: { id: version, approvedGuards: ["guard-1", "guard-2"] } }],
    );
    await studio.locator(".node.review-change").filter({ hasText: "access" }).first().waitFor();
    assert.equal(await apply.isEnabled(), true);

    // The tool applies: the graph is read again, and nothing of the review is left.
    const graphs = answered("graph");
    state.applies.push({
      content: [{ type: "text", text: "Applied the proposal to 1 file." }],
      structuredContent: { status: "applied", id: version, files: ["pkg/api/app.ts"] },
    });
    state.report = { status: "none" };
    await apply.click();
    await studio.locator("#review-message").filter({ hasText: "Applied the proposal to 1 file." }).waitFor();
    assert.equal(answered("graph"), graphs + 1);
    assert.equal(await studio.locator("#review-approval").isHidden(), true);
    assert.equal(await studio.locator(".node.review-change").count(), 0);
    assert.equal(await studio.locator(".change-row").count(), 0);

    // A proposal that conflicts is not applied, whatever is checked.
    state.report = { ...ready([guard("guard-1", "access")]), status: "conflict", conflicts: [{ label: "Clash" }] };
    await studio.getByRole("button", { name: "Refresh preview" }).click();
    await boxes.first().waitFor();
    await boxes.first().check();
    assert.equal(await apply.isDisabled(), true);
  });

  test("the cards of an architecture are drawn on the Blueprint, approved, and sent to be implemented", async (t) => {
    const { studio, toggle, panel, state } = await open(t);
    const id = "c".repeat(64);
    const architecture = (status: string) => ({
      id,
      status,
      cards: [
        {
          action: "add",
          kind: "command",
          name: "renameRole",
          description: "Renames a role.",
          links: [],
        },
        {
          action: "add",
          kind: "expose",
          name: "renameEndpoint",
          description: "Serves the rename.",
          links: [{ relation: "handler", to: { card: "renameRole" } }],
        },
        {
          action: "modify",
          kind: "guard",
          name: "access",
          description: "Asks for a role.",
          target: { kind: "guard", name: "access", identity: place.identity },
          links: [{ relation: "requires", to: { card: "renameRole" } }],
        },
      ],
    });
    state.report = {
      status: "proposed",
      phase: "architecture",
      id,
      selection,
      summary: "Rename a role",
      architecture: architecture("proposed"),
    };
    await toggle.click();
    await panel.waitFor();
    await studio.getByRole("heading", { name: `Target: ${label}` }).waitFor();
    await studio.getByText("Proposed cards", { exact: true }).waitFor();
    // Each card is listed with its kind, its name, what it does and where it links.
    const rows = studio.locator(".change-row");
    assert.equal(await rows.count(), 3);
    await rows.filter({ hasText: "Add · command renameRole" }).filter({ hasText: "Renames a role." }).waitFor();
    await rows.filter({ hasText: "Add · expose renameEndpoint" }).filter({ hasText: "handler → renameRole" }).waitFor();
    await rows.filter({ hasText: "Modify · guard access" }).filter({ hasText: "requires → renameRole" }).waitFor();
    // The nodes that the cards add are on the Blueprint, new (a node is shown with its parent), and an existing node that a card modifies is marked.
    await studio.locator(".node.review-new").filter({ hasText: "renameEndpoint" }).first().waitFor();
    await studio.locator(".node.review-change").filter({ hasText: "access" }).first().waitFor();
    // A card opens its node, which says what it is for.
    await rows.filter({ hasText: "Add · command renameRole" }).click();
    await studio.locator("#headline").filter({ hasText: "renameRole" }).waitFor();
    await studio.locator(".node.review-new .review-state").filter({ hasText: "Renames a role." }).first().waitFor();
    // There is no patch to apply yet, and no patch to review.
    assert.equal(await studio.locator("#review-approval").isHidden(), true);
    assert.equal(await studio.getByRole("button", { name: "Implement" }).isHidden(), true);

    // The user approves the architecture, and it is the host's tool that takes the approval.
    await studio.getByRole("button", { name: "Approve architecture" }).click();
    await studio.getByRole("button", { name: "Implement" }).waitFor();
    assert.deepEqual(
      state.calls.filter((call) => call.name === "blueprint_approve_architecture"),
      [{ name: "blueprint_approve_architecture", arguments: { id } }],
    );
    assert.equal(await studio.getByRole("button", { name: "Approve architecture" }).isHidden(), true);
    await studio.locator("#review-message").filter({ hasText: "Rename a role" }).waitFor();

    // Implement asks for the patch of the approved architecture, by its ID.
    await studio.getByRole("button", { name: "Implement" }).click();
    await studio.getByText("The request to implement was sent.", { exact: false }).waitFor();
    assert.equal(state.messages.length, 1);
    const implementing = state.messages[0]?.content.at(-1);
    assert.equal(implementing?.type, "text");
    assert.equal(
      implementing?.type === "text" && implementing.text,
      "The architecture is approved.\n\n" +
        `Target: ${label}\n` +
        `Propose its patch with the \`blueprint_propose\` tool, selection ${JSON.stringify(selection)}, architecture ${id}.`,
    );
  });

  test("a host that takes only text is sent text only, by Send and by Implement, with the card in the text", async (t) => {
    const { studio, toggle, panel, state } = await open(t, {
      exactly: { serverTools: {}, message: { text: {} } },
    });
    await studio.locator(".node:not(.inactive)").filter({ hasText: "access" }).first().click();
    await toggle.click();
    await panel.waitFor();
    const send = studio.getByRole("button", { name: "Send", exact: true });
    await studio.locator("#change-request").fill("Require a role for the access guard.");
    await send.click();
    await studio.getByText("The change was sent. The proposal appears here once it is made.").waitFor();
    assert.equal(state.messages.length, 1);
    assert.deepEqual(
      state.messages[0]?.content.map((block) => block.type),
      ["text", "text"],
    );
    assert.deepEqual(state.messages[0]?.content[0], { type: "text", text: "Card: access (file:///pkg/api/app.ts#L1)" });

    // An approved architecture is sent to be implemented in text only, too.
    const id = "e".repeat(64);
    state.report = {
      status: "approved",
      phase: "architecture",
      id,
      selection,
      summary: "Rename a role",
      architecture: {
        id,
        status: "approved",
        cards: [{ action: "add", kind: "command", name: "renameRole", description: "Renames a role.", links: [] }],
      },
    };
    await studio.getByRole("button", { name: "Refresh preview" }).click();
    await studio.getByRole("button", { name: "Implement" }).click();
    await studio.getByText("The request to implement was sent.", { exact: false }).waitFor();
    assert.equal(state.messages.length, 2);
    assert.deepEqual(
      state.messages[1]?.content.map((block) => block.type),
      ["text", "text"],
    );
    assert.deepEqual(state.messages[1]?.content[0], { type: "text", text: "Card: access (file:///pkg/api/app.ts#L1)" });
  });

  test("the conformance of a patch to its architecture is shown, and Apply stays closed while it fails", async (t) => {
    const { studio, toggle, panel, state } = await open(t);
    const approved = {
      id: "d".repeat(64),
      status: "approved",
      cards: [
        { action: "add", kind: "command", name: "renameRole", description: "Renames a role.", links: [] },
        {
          action: "remove",
          kind: "guard",
          name: "access",
          description: "Not needed.",
          target: { kind: "guard", name: "access", identity: place.identity },
          links: [],
        },
      ],
    };
    const conformance = (failing: boolean) => ({
      cards: [
        {
          action: "add",
          kind: "command",
          name: "renameRole",
          status: failing ? "missing" : "realised",
          missing: failing ? ["the node"] : [],
        },
        { action: "remove", kind: "guard", name: "access", status: "realised", missing: [] },
      ],
      missing: failing ? ["add command renameRole: the node"] : [],
      unexpected: failing ? ["added command extra"] : [],
    });
    state.report = { ...ready([guard("guard-1", "access")]), architecture: approved, conformance: conformance(true) };
    await toggle.click();
    await panel.waitFor();
    const apply = studio.getByRole("button", { name: "Apply", exact: true });
    const boxes = studio.locator("#review-guards input");
    await boxes.first().waitFor();
    const rows = studio.locator(".change-row");
    await rows.filter({ hasText: "Add · command renameRole" }).filter({ hasText: "Missing: the node" }).waitFor();
    await rows.filter({ hasText: "Remove · guard access" }).filter({ hasText: "Realised" }).waitFor();
    await rows.filter({ hasText: "Unexpected change" }).filter({ hasText: "added command extra" }).waitFor();
    // The guards are all approved, and the patch still does not agree with the architecture.
    await boxes.first().check();
    assert.equal(await apply.isDisabled(), true);

    // The patch that is proposed again agrees with it: Apply opens once the guard is approved.
    state.report = {
      ...ready([guard("guard-1", "access")], "Revised", "e".repeat(64)),
      architecture: approved,
      conformance: conformance(false),
    };
    await studio.getByRole("button", { name: "Refresh preview" }).click();
    await studio.locator("#review-message").filter({ hasText: "Revised" }).waitFor();
    await rows.filter({ hasText: "Add · command renameRole" }).filter({ hasText: "Realised" }).waitFor();
    assert.equal(await studio.getByText("Unexpected change").count(), 0);
    assert.equal(await apply.isDisabled(), true);
    await boxes.first().check();
    assert.equal(await apply.isEnabled(), true);
  });

  test("the page asks for the full screen only when the user presses its button, and the host offers it", async (t) => {
    const offered = await open(t, { context: { availableDisplayModes: ["inline", "fullscreen"] } });
    await offered.studio.locator("#headline").filter({ hasText: "flow" }).waitFor();
    // Nothing asks for it on load.
    assert.deepEqual(offered.state.modes, []);
    const button = offered.studio.locator("#fullscreen");
    assert.equal(await button.isVisible(), true);
    await button.click();
    while (offered.state.modes.length < 1) {
      await sleep(50);
    }
    // The page has the full screen: the button gives it back, and takes it again.
    await button.click();
    while (offered.state.modes.length < 2) {
      await sleep(50);
    }
    await button.click();
    while (offered.state.modes.length < 3) {
      await sleep(50);
    }
    assert.deepEqual(offered.state.modes, ["fullscreen", "inline", "fullscreen"]);

    // A page that the host shows in the full screen already is given back by one press, whatever it did before.
    const started = await open(t, {
      context: { displayMode: "fullscreen", availableDisplayModes: ["inline", "fullscreen"] },
    });
    await started.studio.locator("#headline").filter({ hasText: "flow" }).waitFor();
    await started.studio.locator("#fullscreen").click();
    while (started.state.modes.length < 1) {
      await sleep(50);
    }
    assert.deepEqual(started.state.modes, ["inline"]);

    const inline = await open(t, { context: { availableDisplayModes: ["inline"] } });
    await inline.studio.locator("#headline").filter({ hasText: "flow" }).waitFor();
    assert.deepEqual(inline.state.modes, []);
    assert.equal(await inline.studio.locator("#notice").isHidden(), true);
    assert.equal(await inline.studio.locator("#fullscreen").isHidden(), true);

    const unsaid = await open(t);
    assert.deepEqual(unsaid.state.modes, []);
    assert.equal(await unsaid.studio.locator("#fullscreen").isHidden(), true);
  });

  test("the full screen is asked for only in a mode that the host lists, and the button follows what the host says", async (t) => {
    // Only the full screen is listed, and it is the mode that the page has: there is no mode to ask for.
    const only = await open(t, { context: { displayMode: "fullscreen", availableDisplayModes: ["fullscreen"] } });
    await only.studio.locator("#headline").filter({ hasText: "flow" }).waitFor();
    assert.equal(await only.studio.locator("#fullscreen").isHidden(), true);
    assert.deepEqual(only.state.modes, []);

    // The host lists both, and the button is there; the host then stops listing the full screen, and it goes.
    const changing = await open(t, {
      context: { displayMode: "inline", availableDisplayModes: ["inline", "fullscreen"] },
    });
    const button = changing.studio.locator("#fullscreen");
    await button.waitFor({ state: "visible" });
    await changing.page.evaluate(() => changeHostContext({ availableDisplayModes: ["inline"] }));
    await button.waitFor({ state: "hidden" });
    // The host lists it again, while the page has it: the button gives it back.
    await changing.page.evaluate(() =>
      changeHostContext({ displayMode: "fullscreen", availableDisplayModes: ["inline", "fullscreen"] }),
    );
    await button.waitFor({ state: "visible" });
    await button.click();
    while (changing.state.modes.length < 1) {
      await sleep(50);
    }
    assert.deepEqual(changing.state.modes, ["inline"]);
    // The host then lists the full screen alone, while the page has it: the inline mode is not one to ask for.
    await changing.page.evaluate(() =>
      changeHostContext({ displayMode: "fullscreen", availableDisplayModes: ["fullscreen"] }),
    );
    await button.waitFor({ state: "hidden" });
  });

  test("the page opens a link only when the host declares that it opens them, and shows no link otherwise", async (t) => {
    const declared = await open(t);
    await declared.studio.locator(".node:not(.inactive)").filter({ hasText: "access" }).first().click();
    await declared.studio.locator("#source-toggle").click();
    const name = declared.studio.locator("#source-filename");
    await name.filter({ hasText: "app.ts:1" }).waitFor();
    assert.equal(await name.getAttribute("title"), "file:///pkg/api/app.ts#L1");
    await name.click();
    while (!declared.state.links.length) {
      await sleep(50);
    }
    assert.deepEqual(declared.state.links, ["file:///pkg/api/app.ts#L1"]);
    // A host that cannot open it says why, and the page says what the host said.
    declared.state.linkError = "the editor is closed";
    await name.click();
    await declared.studio
      .locator("#notice")
      .filter({ hasText: "The link did not open: " })
      .filter({ hasText: "the editor is closed" })
      .waitFor();

    const without = await open(t, { exactly: { message: { text: {}, resourceLink: {} }, serverTools: {} } });
    await without.studio.locator(".node:not(.inactive)").filter({ hasText: "access" }).first().click();
    await without.studio.locator("#source-toggle").click();
    const bare = without.studio.locator("#source-filename");
    await bare.filter({ hasText: "app.ts:1" }).waitFor();
    assert.equal(await bare.getAttribute("title"), "pkg/api/app.ts");
    await bare.click();
    await sleep(300);
    assert.deepEqual(without.state.links, []);
  });

  test("without the tools of the server the picker reads nothing, whatever the result that the host replays", async (t) => {
    const replay = { content: [], structuredContent: { applications, selectionMissing: true } } as CallToolResult;
    const blind = await open(t, { exactly: { message: { text: {}, resourceLink: {} }, openLinks: {} }, replay });
    await blind.studio.locator("#notice").filter({ hasText: "does not call the tools" }).waitFor();
    assert.equal(await blind.studio.locator("#application").isDisabled(), true);
    assert.equal(await blind.studio.locator("#refresh").isDisabled(), true);
    assert.deepEqual(blind.state.calls, []);

    // A host that calls the tools lets the picker read.
    const seeing = await open(t, { replay });
    await seeing.studio.locator("#application").selectOption(target);
    await seeing.studio.locator("#headline").filter({ hasText: "flow" }).waitFor();
    assert.equal(seeing.answered("graph"), 1);
  });

  test("the page sends only to a host that takes messages, and reads only through a host that calls the tools", async (t) => {
    const silent = await open(t, { exactly: { serverTools: {}, openLinks: {} } });
    await silent.toggle.click();
    await silent.panel.waitFor();
    await silent.studio.locator("#change-request").fill("Rename the guard.");
    assert.equal(await silent.studio.getByRole("button", { name: "Send", exact: true }).isDisabled(), true);
    assert.deepEqual(silent.state.messages, []);

    const blind = await open(t, { exactly: { message: { text: {}, resourceLink: {} }, openLinks: {} } });
    await blind.studio.locator("#headline").filter({ hasText: "flow" }).waitFor();
    await blind.studio.locator("#notice").filter({ hasText: "does not call the tools" }).waitFor();
    assert.equal(await blind.studio.locator("#refresh").isDisabled(), true);
    assert.equal(await blind.studio.locator("#change-toggle").isHidden(), true);
    assert.deepEqual(
      blind.state.calls.map(({ name }) => name),
      [],
    );
  });
});
