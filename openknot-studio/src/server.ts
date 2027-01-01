import packageJson from "../package.json" with { type: "json" };
import { containerSchema, containersSchema, graphSchema, keptSchema, selectionSchema } from "./application-graph.ts";
import { inCheckout } from "./git.ts";
import { questionSchema, layerStatusSchema, layerSchema } from "./layers.ts";
import { progressSchema } from "./making.ts";
import { isMissing } from "./missing.ts";
import {
  containerInChild,
  containersInChild,
  graphInChild,
  keptSelection,
  restartAnalysis,
  stopAnalyses,
} from "./plan-analysis.ts";
import { decisionSchema } from "./plan.ts";
import { comparisonSchema, flowSchema, planRecordSchema, projectRoot, workSteps } from "./plans.ts";
import { productName } from "./product.ts";
import { readSettings, writeSettings } from "./settings-file.ts";
import { settingsChangeSchema, settingsSchema } from "./settings.ts";
import { readSkill, skillEntry } from "./skill.ts";
import { Studio } from "./studio.ts";
import type { Presentation } from "./studio.ts";
import { texts } from "./texts/index.ts";
import { registerAppResource, registerAppTool, RESOURCE_MIME_TYPE } from "@modelcontextprotocol/ext-apps/server";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import type { RequestHandlerExtra } from "@modelcontextprotocol/sdk/shared/protocol.js";
import type {
  CallToolResult,
  ServerNotification,
  ServerRequest,
  TextContent,
} from "@modelcontextprotocol/sdk/types.js";
import { readFile } from "node:fs/promises";
import { z } from "zod";

const resourceUri = "ui://openknot/studio.html";

const html = await readFile(new URL("../dist/studio.html", import.meta.url), "utf8").catch((error) => {
  if (!isMissing(error)) {
    throw error;
  }

  console.error(texts.server.noBuild(`pnpm --filter ${packageJson.name} build`));
  process.exit(1);
});

const skill = await readSkill();

const server = new McpServer(
  { name: "openknot-studio", version: packageJson.version },
  { instructions: texts.server.instructions },
);

const studio = new Studio();

/**
 * What the page opens at: the folder that the chat works in, with its plan or a target. The host gives the page the answer, by which
 * the page knows the plan that it is of. A host that opens the page by itself says none: it is of the folder that the host started the
 * server in when that is a project, and else of what was shown last.
 */
const opened = {
  directory: z.string().optional(),
  planId: z.string().optional(),
  applicationId: z.string().optional(),
};

registerAppTool(
  server,
  "graph",
  {
    title: texts.server.graphTitle,
    description: texts.server.graphDescription,
    inputSchema: opened,
    outputSchema: opened,
    annotations: { readOnlyHint: true },
    _meta: { ui: { resourceUri } },
  },
  async ({ directory: told, planId, applicationId }) => {
    if (told === undefined && (planId !== undefined || applicationId !== undefined)) {
      throw new Error(texts.plans.whichFolder);
    }
    if (told === undefined) {
      return structured((await inCheckout(process.cwd())) ? { directory: await projectRoot(process.cwd()) } : {});
    }
    const selection = applicationId === undefined ? undefined : { applicationId };
    const at = await studio.open({ directory: told, planId, selection });
    return structured({ ...at, applicationId }, texts.plans.opened(at.planId));
  },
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

/**
 * What the chat may call, and what only the page may. Every client is told of both, each with the visibility that says who may call
 * it, as MCP Apps say. A host takes from the model the tools that are for the app only and calls them for the page, so no client has
 * to declare an extension for the page to be able to: a host that lists no tool of the page cannot call one for it.
 */
const shared = { ui: { visibility: ["model", "app"] } };
const chat = { ui: { visibility: ["model"] } };
const pageOnly = { ui: { visibility: ["app"] } };
/** The folder that a tool reads: every tool is told it, and none takes the one that the server was started in. */
const folder = { directory: z.string().min(1) };

server.registerTool(
  "skill",
  {
    title: texts.server.skillTitle,
    description: skill.description,
    inputSchema: {
      file: z
        .enum([...skill.files.keys()])
        .default(skillEntry)
        .describe(texts.server.skillFile),
    },
    annotations: { readOnlyHint: true },
    _meta: chat,
  },
  ({ file }) => ({ content: [{ type: "text", text: skill.files.get(file)! }] }),
);

server.registerTool(
  "studio_graph",
  {
    ...texts.server.studioGraph,
    inputSchema: { ...folder, applicationId: z.string().optional(), restart: z.boolean().optional() },
    outputSchema: graphSchema,
    annotations: { readOnlyHint: true },
    _meta: pageOnly,
  },
  async ({ directory, applicationId, restart }, extra) => {
    const root = await projectRoot(directory);
    if (restart) {
      restartAnalysis(root);
    }
    return whileTelling(extra, graphInChild(root, applicationId, extra.signal));
  },
);

server.registerTool(
  "studio_kept",
  {
    ...texts.server.studioKept,
    inputSchema: { ...folder, ...selectionSchema.partial().shape },
    outputSchema: keptSchema,
    annotations: { readOnlyHint: true },
    _meta: pageOnly,
  },
  async ({ directory, ...selection }) =>
    structured((await keptSelection(await projectRoot(directory), selection)) ?? { current: false }),
);

server.registerTool(
  "studio_containers",
  {
    ...texts.server.studioContainers,
    inputSchema: { ...folder, applicationId: z.string() },
    outputSchema: containersSchema,
    annotations: { readOnlyHint: true },
    _meta: shared,
  },
  async ({ directory, applicationId }, extra) =>
    structured(await whileTelling(extra, containersInChild(await projectRoot(directory), applicationId, extra.signal))),
);

server.registerTool(
  "studio_container",
  {
    ...texts.server.studioContainer,
    inputSchema: { ...folder, applicationId: z.string(), containerId: z.string() },
    outputSchema: containerSchema,
    annotations: { readOnlyHint: true },
    _meta: pageOnly,
  },
  async ({ directory, applicationId, containerId }, extra) => {
    const root = await projectRoot(directory);
    return structured({
      ...(await whileTelling(extra, containerInChild(root, applicationId, containerId, extra.signal))),
    });
  },
);

/** Include JSON for MCP clients that only read text content. */
function structured(
  structuredContent: NonNullable<CallToolResult["structuredContent"]>,
  message?: string,
): CallToolResult {
  const json: TextContent = { type: "text", text: JSON.stringify(structuredContent) };
  return {
    content: message ? [{ type: "text", text: message }, json] : [json],
    structuredContent,
  };
}

/**
 * What tells the progress of a request that came with a progress token, and is none when it came without: the milliseconds since the
 * request began as the progress, which only grows (the client drops one that does not), and what is being done. A client that
 * resets its timeout on progress, as the one of a host does, waits on for each telling, and gives up on a request that tells
 * nothing for as long as its timeout. A client that is gone is not told: its request is aborted, which ends the question.
 */
function progressOf(extra: RequestHandlerExtra<ServerRequest, ServerNotification>) {
  const progressToken = extra._meta?.progressToken;
  if (progressToken === undefined) {
    return undefined;
  }
  const started = Date.now();
  let told = 0;
  return (message?: string) => {
    told = Math.max(told + 1, Date.now() - started);
    extra
      .sendNotification({ method: "notifications/progress", params: { progressToken, progress: told, message } })
      .catch(() => undefined);
  };
}

/** How often a request that goes on is told of it. */
const progressGapMs = 5_000;

/**
 * What `work` answers, for a request that came with a progress token told of at once and every `progressGapMs` for as long as `work`
 * goes on. It is told no more when `work` ends, whichever way it does (an aborted request ends its work): no timer is left.
 */
async function whileTelling<T>(extra: RequestHandlerExtra<ServerRequest, ServerNotification>, work: Promise<T>) {
  const tell = progressOf(extra);
  if (!tell) {
    return work;
  }
  tell();
  const timer = setInterval(tell, progressGapMs);
  try {
    return await work;
  } finally {
    clearInterval(timer);
  }
}

/** What a tool of the chat is of: the folder that it works in, its plan, and the graph. */
const subject = {
  ...folder,
  planId: z.string().optional(),
  applicationId: selectionSchema.shape.applicationId.optional(),
  container: selectionSchema.shape.container,
};

server.registerTool(
  "blueprint_read",
  {
    ...texts.server.read,
    inputSchema: { ...subject, around: z.array(z.string().min(1)).optional(), fresh: z.boolean().optional() },
    annotations: { readOnlyHint: true },
    _meta: chat,
  },
  async (asked, extra) => ({
    content: [{ type: "text", text: await whileTelling(extra, studio.read(asked, extra.signal)) }],
  }),
);

server.registerTool(
  "blueprint_plan_submit",
  {
    ...texts.server.submit,
    inputSchema: {
      ...subject,
      graph: z.string(),
      title: z.string().trim().min(1).optional(),
      decisions: z.array(decisionSchema).default([]),
      questions: z.array(questionSchema).optional(),
      fresh: z.boolean().optional(),
    },
    outputSchema: {
      planId: z.string().optional(),
      findings: z.array(z.string()).optional(),
      layers: z.array(layerStatusSchema).optional(),
    },
    _meta: chat,
  },
  async (decided, extra) => {
    const submitted = await whileTelling(extra, studio.submit(decided, extra.signal));
    return structured(submitted, submitted.layers ? texts.layers.told(submitted.layers) : texts.plan.refused);
  },
);

server.registerTool(
  "blueprint_show",
  {
    ...texts.server.show,
    inputSchema: { ...subject, graph: z.string(), ...flowSchema.shape },
    outputSchema: { planId: z.string().optional(), findings: z.array(z.string()).optional() },
    _meta: chat,
  },
  async (flow, extra) => structured(await whileTelling(extra, studio.show(flow, extra.signal))),
);

server.registerTool(
  "blueprint_plan_start",
  {
    ...texts.server.start,
    inputSchema: {
      ...folder,
      planId: z.string(),
      through: layerSchema.optional(),
      worktree: z.string().min(1).optional(),
    },
    outputSchema: {
      planId: z.string(),
      through: layerSchema,
      worktree: z.string(),
      layers: z.array(layerStatusSchema),
    },
    _meta: chat,
  },
  async (asked, extra) => structured(await whileTelling(extra, studio.start(asked, extra.signal))),
);

server.registerTool(
  "blueprint_plan_compare",
  {
    ...texts.server.compare,
    inputSchema: { ...folder, planId: z.string(), step: z.enum(workSteps) },
    outputSchema: {
      planId: z.string(),
      ...comparisonSchema.omit({ places: true }).shape,
      done: z.boolean(),
      pending: z.array(layerSchema),
    },
    _meta: chat,
  },
  async (asked, extra) => {
    const compared = await whileTelling(extra, studio.compare(asked, extra.signal));
    return structured(compared, texts.plan.compared(compared));
  },
);

server.registerTool(
  "studio_presentation",
  {
    ...texts.server.presentation,
    inputSchema: {
      seen: z.string().optional(),
      directory: opened.directory,
      planId: opened.planId,
    },
    outputSchema: {
      state: z.string(),
      directory: z.string().optional(),
      projects: z.array(z.array(z.string())).optional(),
      selection: selectionSchema.optional(),
      plan: planRecordSchema.optional(),
      progress: progressSchema.optional(),
    },
    annotations: { readOnlyHint: true },
    _meta: pageOnly,
  },
  async ({ seen, ...of }) => {
    const { progress, ...shown }: Partial<Presentation> = (await studio.presentation(of)) ?? {};
    const { directory, selection, plan } = shown;
    const state = JSON.stringify([directory, selection, plan?.id, plan?.revision]);
    return structured({
      state,
      ...(state === seen ? {} : { ...shown, projects: await studio.projects(directory) }),
      progress,
    });
  },
);

server.registerTool(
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
    return structured(settings);
  },
);
server.registerTool(
  "studio_settings_set",
  {
    title: texts.server.settingsSetTitle,
    description: texts.server.settingsSetDescription,
    // The whole schema, not its shape: the SDK wraps a shape in an object that drops the keys that it does not know, and a
    // change that names no row, or a key that is none, is to be refused.
    inputSchema: settingsChangeSchema,
    outputSchema: settingsSchema,
    _meta: pageOnly,
  },
  async (change) => {
    const settings = await writeSettings(change);
    return structured(settings);
  },
);

server.registerTool(
  "studio_source_file",
  {
    title: texts.server.sourceFileTitle,
    description: texts.server.sourceFileDescription,
    inputSchema: { ...folder, path: z.string().min(1), planId: z.string().optional() },
    outputSchema: {
      path: z.string(),
      uri: z.string(),
      text: z.string(),
      changes: z.array(z.strictObject({ at: z.number(), added: z.number(), removed: z.array(z.string()) })).optional(),
    },
    annotations: { readOnlyHint: true },
    _meta: pageOnly,
  },
  async ({ directory, path, planId }) => {
    const file = await studio.source({ directory, planId }, path);
    return { content: [{ type: "text", text: file.text }], structuredContent: file };
  },
);

// Whatever ends the server ends the processes that read the workspace for it: the host closing the connection, a signal that asks it to
// stop, and the end of the process.
process.once("exit", stopAnalyses);
process.stdin.once("close", stopAnalyses);
for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) {
  process.once(signal, () => {
    stopAnalyses();
    process.exit(128 + { SIGHUP: 1, SIGINT: 2, SIGTERM: 15 }[signal]);
  });
}

await server.connect(new StdioServerTransport());
