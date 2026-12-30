import { EXTENSION_ID, RESOURCE_MIME_TYPE } from "@modelcontextprotocol/ext-apps/server";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { getDefaultEnvironment, StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import type { StdioServerParameters } from "@modelcontextprotocol/sdk/client/stdio.js";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * The Plans that Studio keeps, and its settings, are in the directory of Studio in the configuration of the user, and what it read of
 * a workspace is in the cache: the tests keep theirs in directories of their own, in this process and in the servers that it starts,
 * and they are removed when they are done.
 */
const config = mkdtempSync(join(tmpdir(), "studio-tests-config-"));
const cache = mkdtempSync(join(tmpdir(), "studio-tests-cache-"));
process.env.XDG_CONFIG_HOME = config;
process.env.XDG_CACHE_HOME = cache;
process.on("exit", () => {
  for (const directory of [config, cache]) {
    rmSync(directory, { recursive: true, force: true });
  }
});

export const serverPath = fileURLToPath(new URL("../../src/server.ts", import.meta.url));
export const repositoryPath = fileURLToPath(new URL("../../..", import.meta.url));

/** What a client that shows pages (MCP Apps) says when it initializes. */
export const appsCapabilities = { extensions: { [EXTENSION_ID]: { mimeTypes: [RESOURCE_MIME_TYPE] } } };

/** The tools that read a project, which the page tells which: the tests mean the folder that they started the server in. */
const ofProject = new Set([
  "graph",
  "studio_graph",
  "studio_kept",
  "studio_containers",
  "studio_container",
  "studio_source_file",
]);

/**
 * Starts the real server and collects everything on stdout that is not the protocol. The client shows pages, unless
 * `capabilities` say what else it declares.
 */
export async function connectStudio(
  start: StdioServerParameters = { command: process.execPath, args: [serverPath], cwd: repositoryPath },
  capabilities: object = appsCapabilities,
) {
  const client = new Client({ name: "studio-test", version: "0.0.0" }, { capabilities });
  const errors: Error[] = [];
  client.onerror = (error) => errors.push(error);
  await client.connect(
    new StdioClientTransport({
      ...start,
      env: { ...getDefaultEnvironment(), XDG_CONFIG_HOME: config, XDG_CACHE_HOME: cache, ...start.env },
      stderr: "inherit",
    }),
  );
  const callTool = client.callTool.bind(client);
  client.callTool = (call, ...rest) =>
    callTool(
      start.cwd !== undefined && ofProject.has(call.name)
        ? { ...call, arguments: { directory: start.cwd, ...call.arguments } }
        : call,
      ...rest,
    );
  return { client, errors };
}
