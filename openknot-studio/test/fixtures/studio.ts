import { EXTENSION_ID, RESOURCE_MIME_TYPE } from "@modelcontextprotocol/ext-apps/server";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import type { StdioServerParameters } from "@modelcontextprotocol/sdk/client/stdio.js";
import { fileURLToPath } from "node:url";

export const serverPath = fileURLToPath(new URL("../../src/server.ts", import.meta.url));
const repositoryPath = fileURLToPath(new URL("../../..", import.meta.url));

/** What a client that shows pages (MCP Apps) says when it initializes. */
export const appsCapabilities = { extensions: { [EXTENSION_ID]: { mimeTypes: [RESOURCE_MIME_TYPE] } } };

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
  await client.connect(new StdioClientTransport({ ...start, stderr: "inherit" }));
  return { client, errors };
}
