import type { TargetKind } from "../../src/graph.ts";
import type { PlanRecord } from "../../src/plans.ts";
import type { Settings } from "../../src/settings.ts";
import type { Opened } from "../../src/studio.ts";
import { texts } from "../../src/texts/index.ts";
import { hostChat } from "./chat.ts";
import type { ContainerGraph } from "./containers.ts";
import { hostPage } from "./host-page.ts";
import { hostSettings } from "./settings.ts";
import { connectStudio } from "./studio.ts";
import type {
  McpUiHostCapabilities,
  McpUiHostContext,
  McpUiMessageRequest,
  McpUiUpdateModelContextRequest,
} from "@modelcontextprotocol/ext-apps/app-bridge";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { build } from "esbuild";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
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

/**
 * A declaration that says what it requires as the analyzer does, in a section of its own for each thing that it requires: an
 * exposure its `guards` and its `handler`, a command its `requirements`. The views of a knot are read from these sections.
 */
export const declaring = (node: Definition, sections: Record<string, number[]>): Definition =>
  ({
    ...node,
    sections: Object.entries(sections).map(([name, ids]) => ({
      name,
      entries: ids.map((id) => ({ name: `entry${id}`, id })),
    })),
  }) as unknown as Definition;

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
    containers?: ContainerGraph[];
    applications?: { id: string; name: string; kind: TargetKind; file: string; line: number }[];
    /** The nodes that nothing in the target wires, as the graph says them. */
    unused?: number[];
    /** The target that the chat asked for when it opened the page, if it named one. */
    openingId?: string;
    containersGate?: (applicationId: string) => Promise<void> | undefined;
    capabilities?: McpUiHostCapabilities;
    /** The capabilities that the host has, and no others. */
    exactly?: McpUiHostCapabilities;
    height?: number;
    /** The theme of the host, which the page follows. */
    theme?: "light" | "dark";
    /** The settings that the server keeps: the defaults unless it says other. */
    settings?: Settings;
    /** The plan of the chat, with the flow that it shows, when the page opens. */
    plan?: PlanRecord;
    /** What the call that opened the page was answered: nothing when the user opened it by the menu of the host. */
    opened?: Opened;
    /** What the server kept of the workspace, when it was read before. */
    kept?: Parameters<ReturnType<typeof hostChat>["keep"]>[0];
    /** No chat has used Studio yet. */
    noChat?: boolean;
    /** What the host tells of itself besides its theme. */
    context?: McpUiHostContext;
    /** What runs in the frame of the page before the page does. */
    init?: () => void;
  },
) {
  const page = await hostPage(started.browser, options.height);
  t.after(() => page.close());
  page.setDefaultTimeout(8000);
  if (options.init) {
    await page.addInitScript(options.init);
  }
  const chat = hostChat(
    options.plan,
    options.openingId ? { selection: { applicationId: options.openingId } } : undefined,
  );
  if (options.kept) {
    chat.keep(options.kept);
  }
  if (options.noChat) {
    chat.turn(undefined);
  }
  const cancels = new Map<string, PromiseWithResolvers<void>>();
  const cancelOf = (name: string) => cancels.get(name) ?? cancels.set(name, Promise.withResolvers<void>()).get(name)!;
  const state = {
    /** What the host answers with, which a test may change before the page reads the graph again. */
    definitions: options.definitions,
    containers: options.containers ?? [],
    graphCalls: [] as { arguments?: Record<string, unknown> }[],
    /** The graphs of containers that the page asked for, and, while it is set, what holds the answer to one, by its ID. */
    containerCalls: [] as { arguments?: Record<string, unknown> }[],
    containerGate: undefined as ((id: string) => Promise<void> | undefined) | undefined,
    graphFailure: undefined as string | undefined,
    /** The application that the host answers with the answer that the server gives for a target that is gone. */
    missing: undefined as string | undefined,
    messages: [] as McpUiMessageRequest["params"][],
    links: [] as string[],
    /** The files of the workspace that the page asked for whole, by the paths that it asked with. */
    fileCalls: [] as string[],
    /** Why the host cannot open a link, while it is set. */
    linkFailure: undefined as string | undefined,
    /** The display modes that the page asked for. */
    modes: [] as string[],
    /** While it is set, what holds the answer to the list of the containers of a Flow, by its ID. */
    containersGate: options.containersGate,
    /** While it is set, the host does not answer the graph: the page has asked for it and waits. */
    gate: undefined as Promise<void> | undefined,
    /** While it is set, the host does not answer what was kept. */
    keptGate: undefined as Promise<void> | undefined,
    /** What the page told the chat of what is selected. */
    contexts: [] as McpUiUpdateModelContextRequest["params"][],
    /** What the host answers to a message: that it took it, unless a test says other. */
    messageAnswer: {} as { isError?: boolean },
    chat,
    /** While it is set, what holds the answer of what is shown, by the folder that it is asked for. */
    chatGate: undefined as ((directory: unknown) => Promise<void> | undefined) | undefined,
    /** Why the server cannot tell what the chat shows, while it is set. */
    chatFailure: undefined as string | undefined,
    /** The tools of which a call was cancelled by the page, by name, in the order that it cancelled them. */
    cancelled: [] as string[],
    /** Settles when the host is told that a call of the tool was cancelled; it fails when the host is not told in time. */
    cancellation: async (name: string) => {
      const waiting = new AbortController();
      try {
        await Promise.race([
          cancelOf(name).promise,
          sleep(5000, undefined, { signal: waiting.signal }).then(() => {
            throw new Error(`The host was not told that a call of ${name} was cancelled.`);
          }),
        ]);
      } finally {
        waiting.abort();
      }
    },
  };
  await page.exposeFunction("receiveCancel", (name: string) => {
    state.cancelled.push(name);
    cancelOf(name).resolve();
  });
  const applications = options.applications ?? [
    { id: "static:flow:app.ts", name: "flow", kind: "flow" as const, file: "app.ts", line: 1 },
  ];
  const answer = (asked?: { arguments?: Record<string, unknown> }): CallToolResult =>
    asked?.arguments?.applicationId !== undefined &&
    (asked.arguments.applicationId === state.missing ||
      !applications.some(({ id }) => id === asked.arguments?.applicationId))
      ? {
          content: [{ type: "text", text: texts.server.unknownApplication }],
          structuredContent: { applications, selectionMissing: true },
        }
      : {
          content: [],
          structuredContent: {
            applications,
            selectedApplicationId: (asked?.arguments?.applicationId as string | undefined) ?? applications[0]!.id,
            descriptionGraph: {
              root: "/",
              definitions: state.definitions,
              problems: [],
              ...(options.unused ? { unused: options.unused } : {}),
            },
          },
        };
  await page.exposeFunction("receiveMessage", async (params: McpUiMessageRequest["params"]) => {
    state.messages.push(params);
    return state.messageAnswer;
  });
  await page.exposeFunction("receiveContext", (params: McpUiUpdateModelContextRequest["params"]) => {
    state.contexts.push(params);
  });
  await page.exposeFunction("receiveLink", (url: string) => {
    if (state.linkFailure !== undefined) {
      throw new Error(state.linkFailure);
    }
    state.links.push(url);
    return {};
  });
  await page.exposeFunction("receiveDisplayMode", (mode: string) => {
    state.modes.push(mode);
  });
  const settings = hostSettings(options.settings);
  await page.exposeFunction("receiveTool", async (call: { name: string; arguments?: Record<string, unknown> }) => {
    if (call.name === "studio_graph") {
      state.graphCalls.push(call);
      await state.gate;
      if (state.graphFailure) {
        return { isError: true, content: [{ type: "text", text: state.graphFailure }] } satisfies CallToolResult;
      }
      return answer(call);
    }
    if (call.name === "studio_containers") {
      await state.containersGate?.(String(call.arguments?.applicationId));
      const entries = state.containers.map(({ graph: _graph, ...entry }) => entry);
      return { content: [], structuredContent: { containers: entries } } satisfies CallToolResult;
    }
    if (call.name === "studio_container") {
      state.containerCalls.push(call);
      await state.containerGate?.(String(call.arguments?.containerId));
      const graph = state.containers.find(({ id }) => id === call.arguments?.containerId)?.graph;
      return {
        content: [],
        structuredContent: graph ?? { missing: true },
      } satisfies CallToolResult;
    }
    // A whole file of the workspace, as the server reads it: a few numbered lines stand for its text. For a plan it says what the
    // plan changed in it: its second line is written, and a line is taken away before its fifth.
    if (call.name === "studio_source_file") {
      const path = String(call.arguments?.path);
      state.fileCalls.push(path);
      const text = Array.from({ length: 9 }, (_, line) => `// ${path} ${line + 1}`).join("\n");
      return {
        content: [],
        structuredContent: {
          path: `/${path}`,
          uri: `file:///${path}`,
          text,
          ...(call.arguments?.planId === undefined
            ? {}
            : {
                changes: [
                  { at: 2, added: 1, removed: [] },
                  { at: 5, added: 0, removed: ["// taken away"] },
                ],
              }),
        },
      } satisfies CallToolResult;
    }
    if (call.name === "studio_kept") {
      await state.keptGate;
    }
    if (call.name === "studio_presentation" && state.chatFailure !== undefined) {
      return { isError: true, content: [{ type: "text", text: state.chatFailure }] } satisfies CallToolResult;
    }
    if (call.name === "studio_presentation") {
      await state.chatGate?.(call.arguments?.directory);
    }
    return (
      chat.answer(call) ??
      settings.answer(call) ?? { isError: true, content: [{ type: "text", text: `Unknown tool ${call.name}` }] }
    );
  });
  await page.addScriptTag({ content: started.host });
  await page.evaluate((args) => openStudio(...args), [
    started.html,
    {
      content: [],
      structuredContent: options.opened ?? {},
    },
    { ...options.context, ...(options.theme ? { theme: options.theme } : {}) },
    options.exactly ?? {
      message: { text: {}, resourceLink: {} },
      serverTools: {},
      openLinks: {},
      ...options.capabilities,
    },
  ] as Parameters<typeof openStudio>);
  const studio = page.frameLocator("iframe");
  await studio.locator('#stage[aria-busy="false"]').waitFor();
  return { page, studio, state };
}
