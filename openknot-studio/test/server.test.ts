import { graphSchema } from "../src/application-graph.ts";
import type { Graph } from "../src/graph.ts";
import { connectStudio, serverPath } from "./fixtures/studio.ts";
import { moduleManifest } from "./fixtures/workspace.ts";
import { isToolVisibilityAppOnly } from "@modelcontextprotocol/ext-apps/app-bridge";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { cp, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { text } from "node:stream/consumers";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const packagePath = fileURLToPath(new URL("..", import.meta.url));
const repositoryPath = fileURLToPath(new URL("../..", import.meta.url));

test("the graph tool declares the Studio UI resource, and the tools of a proposal are visible to the app and to the model", async () => {
  const { client, errors } = await connectStudio();
  const { tools } = await client.listTools();
  const { resources } = await client.listResources();
  await client.close();

  assert.deepEqual(
    tools.map(({ name }) => name),
    [
      "graph",
      "blueprint_propose_architecture",
      "blueprint_approve_architecture",
      "blueprint_propose",
      "blueprint_status",
      "blueprint_apply",
      "studio_settings_get",
      "studio_settings_set",
    ],
  );
  assert.equal(tools[0]?.title, "OpenKnot Studio");
  assert.deepEqual(tools[0]?._meta?.ui, { resourceUri: "ui://openknot/studio.html" });
  // The user's approvals are the page's: only the page calls them.
  const pageOnly = ["blueprint_approve_architecture", "blueprint_apply", "studio_settings_get", "studio_settings_set"];
  for (const tool of tools.slice(1)) {
    assert.deepEqual(
      tool._meta?.ui,
      { visibility: pageOnly.includes(tool.name) ? ["app"] : ["model", "app"] },
      tool.name,
    );
    assert.ok(tool.description && tool.outputSchema, tool.name);
  }
  assert.equal(tools.find(({ name }) => name === "blueprint_status")?.annotations?.readOnlyHint, true);
  assert.deepEqual(
    resources.map(({ uri }) => uri),
    ["ui://openknot/studio.html"],
  );
  assert.deepEqual(errors, []);
});

test("a host offers the model the tools that are not the page's, and so never the approval or the apply", async () => {
  const { client } = await connectStudio();
  const { tools } = await client.listTools();
  await client.close();

  // A host takes the tools that are visible to the model by the visibility that each tool declares.
  const offered = tools.filter((tool) => !isToolVisibilityAppOnly(tool)).map(({ name }) => name);

  assert.deepEqual(offered, ["graph", "blueprint_propose_architecture", "blueprint_propose", "blueprint_status"]);
  assert.deepEqual(
    tools.filter(isToolVisibilityAppOnly).map(({ name }) => name),
    ["blueprint_approve_architecture", "blueprint_apply", "studio_settings_get", "studio_settings_set"],
  );
});

test("a client that declares no MCP Apps extension, as Theia's does, is listed the page's tools and can call them for the page", async (t) => {
  // The client of Theia declares only its roots: that is what the host of an app lists the tools of the server with.
  const { client, errors } = await connectStudio(undefined, { roots: { listChanged: true } });
  t.after(() => client.close());

  const { tools } = await client.listTools();

  assert.deepEqual(
    tools.map(({ name }) => name),
    [
      "graph",
      "blueprint_propose_architecture",
      "blueprint_approve_architecture",
      "blueprint_propose",
      "blueprint_status",
      "blueprint_apply",
      "studio_settings_get",
      "studio_settings_set",
    ],
  );
  // The model is not offered them, by what each declares, and the page can call each: a host calls what it lists for the app.
  assert.deepEqual(
    tools.filter((tool) => !isToolVisibilityAppOnly(tool)).map(({ name }) => name),
    ["graph", "blueprint_propose_architecture", "blueprint_propose", "blueprint_status"],
  );
  const settings = await client.callTool({ name: "studio_settings_get", arguments: {} });
  assert.notEqual(settings.isError, true);
  assert.ok(settings.structuredContent);
  assert.deepEqual(errors, []);
});

test("the project's .mcp.json starts Studio from the repository root", async () => {
  const { mcpServers } = JSON.parse(await readFile(join(repositoryPath, ".mcp.json"), "utf8"));
  const { command, args } = mcpServers["openknot-studio"];
  const { client, errors } = await connectStudio({ command, args, cwd: repositoryPath });
  const { tools } = await client.listTools();
  await client.close();

  assert.deepEqual(
    tools.map(({ name, _meta }) => [name, _meta?.ui]),
    [
      ["graph", { resourceUri: "ui://openknot/studio.html" }],
      ["blueprint_propose_architecture", { visibility: ["model", "app"] }],
      ["blueprint_approve_architecture", { visibility: ["app"] }],
      ["blueprint_propose", { visibility: ["model", "app"] }],
      ["blueprint_status", { visibility: ["model", "app"] }],
      ["blueprint_apply", { visibility: ["app"] }],
      ["studio_settings_get", { visibility: ["app"] }],
      ["studio_settings_set", { visibility: ["app"] }],
    ],
  );
  assert.deepEqual(errors, []);
});

test("reading the UI resource returns one self-contained MCP App page", async () => {
  const { client } = await connectStudio();
  const { contents } = await client.readResource({ uri: "ui://openknot/studio.html" });
  await client.close();

  const [page] = contents;
  assert.ok(page && "text" in page);
  assert.equal(contents.length, 1);
  assert.equal(page.mimeType, "text/html;profile=mcp-app");
  assert.match(page.text, /^<!doctype html>/i);
  assert.doesNotMatch(page.text, /<script[^>]*\ssrc=|<link\b|@import/);
});

test("Studio discovers and describes applications from the server's working directory", async (t) => {
  const project = await mkdtemp(join(tmpdir(), "studio-project-"));
  t.after(() => rm(project, { recursive: true }));
  const dependencies = join(project, "node_modules", "@openknot-ts");
  await mkdir(dependencies, { recursive: true });
  await symlink(join(repositoryPath, "openknot-wire"), join(dependencies, "wire"));
  await writeFile(join(project, "package.json"), moduleManifest);
  await writeFile(
    join(project, "application.ts"),
    `import { defineApplication, runApplication } from "@openknot-ts/wire";
export const externalFirst = defineApplication({ modules: [] });
export const externalSecond = defineApplication({ modules: [] }); runApplication(externalFirst); runApplication(externalSecond);\n`,
  );

  const { client, errors } = await connectStudio({ command: process.execPath, args: [serverPath], cwd: project });
  try {
    const result = await client.callTool({ name: "graph" });
    assert.equal(result.isError, undefined);
    const graph = graphSchema.parse(result.structuredContent);
    assert.equal(graph.applications.length, 2);
    assert.ok(graph.applications.every(({ id }) => id.startsWith("static:app:")));
    assert.ok(graph.descriptionGraph);
    const selected = await client.callTool({ name: "graph", arguments: { applicationId: graph.applications[1]!.id } });
    assert.ok(graphSchema.parse(selected.structuredContent).descriptionGraph);
    assert.deepEqual(errors, []);
  } finally {
    await client.close();
  }
});

test("startup graph requests never execute workspace code", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "studio-read-only-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, "node_modules/@openknot-ts"), { recursive: true });
  await symlink(join(repositoryPath, "openknot-wire"), join(root, "node_modules/@openknot-ts/wire"));
  await writeFile(join(root, "package.json"), moduleManifest);
  await writeFile(
    join(root, "application.ts"),
    `import { writeFileSync } from "node:fs";
import { defineApplication, runApplication } from "@openknot-ts/wire";
writeFileSync(new URL("./executed", import.meta.url), "yes");
export const application = defineApplication({ modules: [] }); runApplication(application);`,
  );
  const { client } = await connectStudio({ command: process.execPath, args: [serverPath], cwd: root });
  t.after(() => client.close());
  const result = await client.callTool({ name: "graph" });
  assert.ok(graphSchema.parse(result.structuredContent).descriptionGraph);
  await assert.rejects(readFile(join(root, "executed")), { code: "ENOENT" });
});

test("MCP graph selects App, flow and behavior with evidenced factory relationships", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "studio-mcp-tiers-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const scope = join(root, "node_modules/@openknot-ts");
  await mkdir(scope, { recursive: true });
  for (const name of ["wire", "flow", "behavior"]) {
    await symlink(join(repositoryPath, `openknot-${name}`), join(scope, name));
  }
  await writeFile(join(root, "package.json"), moduleManifest);
  await writeFile(
    join(root, "tsconfig.json"),
    JSON.stringify({
      compilerOptions: { module: "nodenext", moduleResolution: "nodenext", allowImportingTsExtensions: true },
      include: ["*.ts"],
    }),
  );
  await writeFile(
    join(root, "api.ts"),
    'export { runApplication as start, defineApplication, providePlugs, plug as adapter } from "@openknot-ts/wire";',
  );
  const file = join(root, "main.ts");
  const behavior = 'import { operation } from "@openknot-ts/behavior";\nexport const action = operation({});\n';
  const flow =
    'import { command } from "@openknot-ts/flow";\nexport const handler = command()({ requirements: { action }, run: () => {} });\n';
  const project =
    'import { start, defineApplication, providePlugs, adapter } from "./api.ts";\nconst create = (port: unknown) => { const transport = adapter({ port, bind: () => ({}) }); return defineApplication({ inputs: [port], modules: [providePlugs([transport]), runtimeModule] }); };\ndeclare const runtimeModule: unknown;\nstart(create(handler));\n';
  await writeFile(file, behavior + flow + project);
  const { client } = await connectStudio({ command: process.execPath, args: [serverPath], cwd: root });
  t.after(() => client.close());
  const call = async (applicationId?: string) => {
    const result = await client.callTool({ name: "graph", ...(applicationId ? { arguments: { applicationId } } : {}) });
    assert.equal(result.isError, undefined);
    return result.structuredContent as {
      applications: { id: string; name: string }[];
      selectedApplicationId: string;
      descriptionGraph: Graph;
    };
  };
  const initial = await call();
  const projectTarget = initial.applications.find((item) => item.id.startsWith("static:app:"));
  const flowTarget = initial.applications.find((item) => item.name === "handler" && item.id.startsWith("static:flow:"));
  const behaviorTarget = initial.applications.find(
    (item) => item.name === "action" && item.id.startsWith("static:behavior:"),
  );
  assert.ok(projectTarget && flowTarget && behaviorTarget);
  assert.equal(initial.selectedApplicationId, projectTarget.id);
  const graph = (await call(projectTarget.id)).descriptionGraph;
  const handler = graph.definitions.find((item) => item.kind === "command");
  const action = graph.definitions.find((item) => item.kind === "operation");
  const adapter = graph.definitions.find((item) => item.kind === "plug");
  assert.ok(handler?.location && action?.location && adapter?.location);
  assert.equal(handler.dependencies.find((edge) => edge.name === "action")?.id, action.id);
  assert.deepEqual(adapter.references, [handler.id]);
  assert.ok(graph.problems.some((item) => item.includes("runtimeModule")));
  for (const target of [flowTarget, behaviorTarget]) {
    const selected = await call(target.id);
    assert.equal(selected.selectedApplicationId, target.id);
    assert.ok(
      selected.descriptionGraph.definitions.some(
        (item) => item.names.includes(target.name) && item.location?.file === file,
      ),
    );
  }
  await writeFile(file, behavior + flow);
  assert.equal((await call()).selectedApplicationId, flowTarget.id);
  await writeFile(file, behavior);
  assert.equal((await call()).selectedApplicationId, behaviorTarget.id);
});

test("applications discovered from the OpenKnot root produce their own descriptions", async () => {
  const { client } = await connectStudio();
  const first = await client.callTool({ name: "graph" });
  assert.equal(first.isError, undefined);
  const data = first.structuredContent as Record<string, any>;
  assert.match(data.selectedApplicationId, /^static:app:/);
  assert.ok(data.descriptionGraph);
  const other = data.applications.find(
    (app: any) => app.id.startsWith("static:app:") && app.id !== data.selectedApplicationId,
  );
  assert.ok(other);
  const second = await client.callTool({ name: "graph", arguments: { applicationId: other.id } });
  await client.close();
  assert.equal(second.isError, undefined);
  const graph = second.structuredContent as Record<string, any>;
  assert.equal(graph.file, other.file);
  assert.ok(graph.descriptionGraph.definitions.length);
  assert.notDeepEqual(graph.descriptionGraph, data.descriptionGraph);
  for (const description of [data.descriptionGraph, graph.descriptionGraph]) {
    assert.ok(Array.isArray(description.problems));
  }
});

test("without a build the server stops with a clear message and an empty stdout", async (t) => {
  const unbuilt = await mkdtemp(join(tmpdir(), "openknot-studio-"));
  t.after(() => rm(unbuilt, { recursive: true }));
  await cp(join(packagePath, "src"), join(unbuilt, "src"), { recursive: true });
  await cp(join(packagePath, "package.json"), join(unbuilt, "package.json"));
  await symlink(join(packagePath, "node_modules"), join(unbuilt, "node_modules"));

  const server = spawn(process.execPath, [join(unbuilt, "src/server.ts")], { stdio: ["ignore", "pipe", "pipe"] });
  const [stdout, stderr, [code]] = await Promise.all([text(server.stdout), text(server.stderr), once(server, "exit")]);

  assert.equal(code, 1);
  assert.equal(stdout, "");
  assert.equal(
    stderr,
    "OpenKnot Studio has no UI build. Run `pnpm --filter @openknot-ts/studio build` and start the server again.\n",
  );
});
