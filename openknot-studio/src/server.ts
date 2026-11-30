import packageJson from "../package.json" with { type: "json" };
import { applicationGraph, graphSchema, selectionSchema } from "./application-graph.ts";
import { cardInputSchema } from "./architecture.ts";
import { appliedSchema, DryRun, reportSchema } from "./dry-run.ts";
import { productName } from "./product.ts";
import { readSettings, writeSettings } from "./settings-file.ts";
import { settingsChangeSchema, settingsSchema } from "./settings.ts";
import { texts } from "./texts/index.ts";
import {
  getUiCapability,
  registerAppResource,
  registerAppTool,
  RESOURCE_MIME_TYPE,
} from "@modelcontextprotocol/ext-apps/server";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { readFile } from "node:fs/promises";
import { z } from "zod";

const resourceUri = "ui://openknot/studio.html";

const html = await readFile(new URL("../dist/studio.html", import.meta.url), "utf8").catch((error) => {
  if (error.code !== "ENOENT") {
    throw error;
  }

  console.error(texts.server.noBuild(`pnpm --filter ${packageJson.name} build`));
  process.exit(1);
});

const server = new McpServer({ name: "openknot-studio", version: packageJson.version });

registerAppTool(
  server,
  "graph",
  {
    title: texts.server.graphTitle,
    description: texts.server.graphDescription,
    inputSchema: { ...selectionSchema.shape, applicationId: z.string().optional() },
    outputSchema: graphSchema,
    annotations: { readOnlyHint: true },
    _meta: { ui: { resourceUri } },
  },
  ({ applicationId, launch }) => applicationGraph(process.cwd(), applicationId, launch),
);

registerAppResource(server, productName, resourceUri, {}, () => ({
  contents: [
    {
      uri: resourceUri,
      mimeType: RESOURCE_MIME_TYPE,
      text: html,
    },
  ],
}));

const dryRun = new DryRun(process.cwd());
/** What the conversation of the host may call as well, and what only the page may: the user's approvals are the page's. */
const shared = { ui: { visibility: ["model", "app"] } };
const pageOnly = { ui: { visibility: ["app"] } };

server.registerTool(
  "blueprint_propose_architecture",
  {
    title: texts.server.architectureTitle,
    description: texts.server.architectureDescription,
    inputSchema: { ...selectionSchema.shape, summary: z.string(), cards: z.array(cardInputSchema).min(1) },
    outputSchema: reportSchema,
    _meta: shared,
  },
  async ({ summary, cards, ...selection }) => {
    const proposed = await dryRun.proposeArchitecture(selection, summary, cards);
    if ("errors" in proposed) {
      return {
        isError: true,
        content: [{ type: "text", text: texts.architecture.invalid(proposed.errors) }],
        structuredContent: { errors: proposed.errors },
      };
    }
    return {
      content: [{ type: "text", text: texts.dryRun.architectureProposed(cards.length) }],
      structuredContent: proposed.report,
    };
  },
);

const approveTool = server.registerTool(
  "blueprint_approve_architecture",
  {
    title: texts.server.approveTitle,
    description: texts.server.approveDescription,
    inputSchema: { id: z.string() },
    outputSchema: reportSchema,
    _meta: pageOnly,
  },
  async ({ id }) => ({
    content: [{ type: "text", text: texts.dryRun.architectureApproved }],
    structuredContent: await dryRun.approveArchitecture(id),
  }),
);

server.registerTool(
  "blueprint_propose",
  {
    title: texts.server.proposeTitle,
    description: texts.server.proposeDescription,
    inputSchema: {
      ...selectionSchema.shape,
      patch: z.string(),
      summary: z.string(),
      architecture: z.string(),
    },
    outputSchema: reportSchema,
    _meta: shared,
  },
  async ({ patch, summary, architecture, ...selection }) => {
    const report = await dryRun.propose(selection, patch, summary, architecture);
    return {
      content: [
        {
          type: "text",
          text: texts.dryRun.proposed(
            report.files?.length ?? 0,
            report.guards?.length ?? 0,
            report.conflicts?.length ?? 0,
          ),
        },
      ],
      structuredContent: report,
    };
  },
);

server.registerTool(
  "blueprint_status",
  {
    title: texts.server.statusTitle,
    description: texts.server.statusDescription,
    inputSchema: selectionSchema.shape,
    outputSchema: reportSchema,
    annotations: { readOnlyHint: true },
    _meta: shared,
  },
  (selection) => {
    const report = dryRun.status(selection);
    return {
      content: [{ type: "text", text: report.status === "none" ? texts.dryRun.none : (report.summary ?? "") }],
      structuredContent: report,
    };
  },
);

const applyTool = server.registerTool(
  "blueprint_apply",
  {
    title: texts.server.applyTitle,
    description: texts.server.applyDescription,
    inputSchema: { id: z.string(), approvedGuards: z.array(z.string()) },
    outputSchema: appliedSchema,
    _meta: pageOnly,
  },
  async ({ id, approvedGuards }) => {
    const applied = await dryRun.apply(id, approvedGuards);
    return {
      content: [{ type: "text", text: texts.dryRun.applied(applied.files.length) }],
      structuredContent: applied,
    };
  },
);

const settingsText = (settings: unknown) => ({ type: "text" as const, text: JSON.stringify(settings, null, 2) });
const settingsGet = server.registerTool(
  "studio_settings_get",
  {
    title: texts.server.settingsGetTitle,
    description: texts.server.settingsGetDescription,
    inputSchema: {},
    outputSchema: settingsSchema,
    annotations: { readOnlyHint: true },
    _meta: pageOnly,
  },
  async () => {
    const settings = await readSettings();
    return { content: [settingsText(settings)], structuredContent: settings };
  },
);
const settingsSet = server.registerTool(
  "studio_settings_set",
  {
    title: texts.server.settingsSetTitle,
    description: texts.server.settingsSetDescription,
    inputSchema: settingsChangeSchema.shape,
    outputSchema: settingsSchema,
    _meta: pageOnly,
  },
  async (change) => {
    const settings = await writeSettings(change);
    return { content: [settingsText(settings)], structuredContent: settings };
  },
);

// The approvals and the settings are the page's: the tools for them are not listed, and cannot be called, until the client that
// connected has said that it shows pages (MCP Apps), which it does when it initializes.
const pageTools = [approveTool, applyTool, settingsGet, settingsSet];
for (const tool of pageTools) {
  tool.disable();
}
server.server.oninitialized = () => {
  const extensions = server.server.getClientCapabilities()?.extensions;
  if (getUiCapability(extensions ? { extensions } : {})?.mimeTypes?.includes(RESOURCE_MIME_TYPE)) {
    for (const tool of pageTools) {
      tool.enable();
    }
  }
};

await server.connect(new StdioServerTransport());
