import { graphSchema } from "../src/application-graph.ts";
import type { ContainerEntry, Graph } from "../src/graph.ts";
import type { Presentation } from "../src/studio.ts";
import { texts } from "../src/texts/index.ts";
import type { Presented } from "../src/ui/presentation.ts";
import { checkout } from "./fixtures/app.ts";
import { connectStudio, serverPath } from "./fixtures/studio.ts";
import { moduleManifest } from "./fixtures/workspace.ts";
import { isToolVisibilityAppOnly } from "@modelcontextprotocol/ext-apps/app-bridge";
import { CallToolResultSchema } from "@modelcontextprotocol/sdk/types.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { cp, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { text } from "node:stream/consumers";
import { test } from "node:test";
import { setTimeout } from "node:timers/promises";
import { fileURLToPath } from "node:url";

/** The containers that `studio_containers` lists for a target. */
const containersOf = async (client: Awaited<ReturnType<typeof connectStudio>>["client"], applicationId: string) => {
  const result = await client.callTool({ name: "studio_containers", arguments: { applicationId } });
  assert.equal(result.isError, undefined);
  return (result.structuredContent as { containers: ContainerEntry[] }).containers;
};

/** What the answer of `blueprint_read` calls the graph, which the chat gives back with what it says of it. */
const graphIn = ({ content: [block] }: CallToolResult) =>
  /^graph: (.+)$/m.exec(block?.type === "text" ? block.text : "")![1]!;

const packagePath = fileURLToPath(new URL("..", import.meta.url));
const repositoryPath = fileURLToPath(new URL("../..", import.meta.url));

/** Every tool of the server, and who may call it: the chat, the page, or both. The page is of none of them: `graph` opens it. */
const tools = {
  graph: undefined,
  skill: ["model"],
  studio_graph: ["app"],
  studio_kept: ["app"],
  studio_containers: ["model", "app"],
  studio_container: ["app"],
  blueprint_read: ["model"],
  blueprint_plan_submit: ["model"],
  blueprint_show: ["model"],
  blueprint_plan_start: ["model"],
  blueprint_plan_compare: ["model"],
  studio_presentation: ["app"],
  studio_settings_get: ["app"],
  studio_settings_set: ["app"],
  studio_source_file: ["app"],
};
const uiOf = Object.entries(tools).map(([name, visibility]) => [
  name,
  visibility ? { visibility } : { resourceUri: "ui://openknot/studio.html" },
]);

test("the server declares the page and its tools, and what each is for", async () => {
  const { client, errors } = await connectStudio();
  const listed = (await client.listTools()).tools;
  const { resources } = await client.listResources();
  await client.close();

  assert.deepEqual(
    listed.map(({ name, _meta }) => [name, _meta?.ui]),
    uiOf,
  );
  assert.equal(listed[0]?.title, "OpenKnot Studio");
  for (const { name, title, description } of listed) {
    assert.ok(title && description, name);
  }
  // Nothing that the chat calls writes in the workspace: what is told of the rest is that it only reads.
  assert.deepEqual(
    listed.filter(({ annotations }) => !annotations?.readOnlyHint).map(({ name }) => name),
    [
      "blueprint_plan_submit",
      "blueprint_show",
      "blueprint_plan_start",
      "blueprint_plan_compare",
      "studio_settings_set",
    ],
  );
  assert.deepEqual(
    resources.map(({ uri }) => uri),
    ["ui://openknot/studio.html"],
  );
  assert.deepEqual(errors, []);
});

test("the server gives the chat the OpenKnot skill, whole, and sends it there first", async (t) => {
  const { client, errors } = await connectStudio();
  t.after(() => client.close());
  const skillPath = join(repositoryPath, "openknot/skills/openknot");
  const read = async (args: { file?: string }) =>
    ((await client.callTool({ name: "skill", arguments: args })) as CallToolResult).content;

  // Codex was seen to cut the instructions of a server within its first 1500 characters.
  const instructions = client.getInstructions()!;
  assert.match(instructions, /`skill`/);
  assert.ok(instructions.length < 500, `${instructions.length} characters`);

  const entry = await readFile(join(skillPath, "SKILL.md"), "utf8");
  const listed = (await client.listTools()).tools.find(({ name }) => name === "skill");
  assert.ok(entry.includes(`description: ${listed?.description}\n`));
  assert.deepEqual(await read({}), [{ type: "text", text: entry }]);

  // Every file that the skill names can be read by the path that it names it with.
  const named = [...new Set([...entry.matchAll(/\]\((references\/[^)#]+)/g)].map(([, path]) => path!))];
  assert.ok(named.length > 0);
  for (const file of named) {
    assert.deepEqual(await read({ file }), [{ type: "text", text: await readFile(join(skillPath, file), "utf8") }]);
  }
  assert.equal((await client.callTool({ name: "skill", arguments: { file: "../../package.json" } })).isError, true);
  assert.deepEqual(errors, []);
});

test("a client that declares no MCP Apps extension, as Theia's does, is listed the page's tools and can call them for the page", async (t) => {
  // The client of Theia declares only its roots: that is what the host of an app lists the tools of the server with.
  const { client, errors } = await connectStudio(undefined, { roots: { listChanged: true } });
  t.after(() => client.close());

  const listed = (await client.listTools()).tools;

  assert.deepEqual(
    listed.map(({ name }) => name),
    Object.keys(tools),
  );
  // The model is not offered the page's, by what each declares.
  assert.deepEqual(
    listed.filter(isToolVisibilityAppOnly).map(({ name }) => name),
    [
      "studio_graph",
      "studio_kept",
      "studio_container",
      "studio_presentation",
      "studio_settings_get",
      "studio_settings_set",
      "studio_source_file",
    ],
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
  const listed = (await client.listTools()).tools;
  await client.close();

  assert.deepEqual(
    listed.map(({ name, _meta }) => [name, _meta?.ui]),
    uiOf,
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

test("the graph tool has the page show the folder that it is told, else the project that it was started in, else what it showed last", async (t) => {
  // One server is in no project, as in a host that has none, and the other is started in one.
  const nowhere = await mkdtemp(join(tmpdir(), "studio-nowhere-"));
  t.after(() => rm(nowhere, { recursive: true }));
  const { root } = await checkout(t);
  const start = { command: process.execPath, args: [serverPath] };
  const { client } = await connectStudio({ ...start, cwd: nowhere });
  const { client: inProject } = await connectStudio({ ...start, cwd: root });
  t.after(() => Promise.all([client.close(), inProject.close()]));
  const shown = async (of = {}) =>
    (await client.callTool({ name: "studio_presentation", arguments: of })).structuredContent as Presented;
  const untold = { name: "graph", arguments: { directory: undefined } };
  const opened = await client.callTool(untold);
  assert.deepEqual([opened.isError, opened.structuredContent], [undefined, {}]);

  const asked = { directory: repositoryPath, applicationId: "static:flow:a.ts:0" };
  const { planId, ...at } = (await client.callTool({ name: "graph", arguments: asked })).structuredContent as {
    planId: string;
  };
  assert.deepEqual(at, { ...asked, directory: await realpath(repositoryPath) });
  assert.ok(planId);
  await client.callTool(untold);
  const { directory, selection } = await shown();
  assert.deepEqual([directory, selection], [await realpath(repositoryPath), { applicationId: asked.applicationId }]);

  const [here, there] = [await realpath(root), await realpath(repositoryPath)];
  const ofProject = (await inProject.callTool(untold)).structuredContent!;
  assert.deepEqual(ofProject, { directory: here });
  const { directory: started, projects } = await shown(ofProject);
  assert.equal(started, here);
  assert.ok(projects[0]?.includes(there));
  assert.deepEqual(projects.at(-1), [here]);
  // The page that the user opened is of no chat, and leaves what the chats have shown as it was.
  assert.equal((await shown()).directory, there);

  for (const refused of [{ planId: "a" }, { applicationId: "a" }, { directory: "." }]) {
    const asked = { directory: undefined, ...refused };
    assert.equal((await client.callTool({ name: "graph", arguments: asked })).isError, true, JSON.stringify(refused));
  }
  for (const name of ["studio_graph", "blueprint_read"]) {
    const asked = { name, arguments: { directory: undefined } };
    assert.equal((await client.callTool(asked)).isError, true, `${name} is told no folder`);
  }
});

test("the answer that opens a page is what the page asks with, and is of its chat alone whichever server answers it", async (t) => {
  const { root, selection } = await checkout(t);
  const servers = await Promise.all([connectStudio(), connectStudio()]);
  t.after(() => Promise.all(servers.map(({ client }) => client.close())));
  const [one, two] = servers.map(({ client }) => client);
  const open = async (client: typeof one) =>
    (await client!.callTool({ name: "graph", arguments: { directory: root, ...selection } })) as CallToolResult;
  const [mine, other] = [await open(one), await open(two)];
  const { directory, planId } = mine.structuredContent as { directory: string; planId: string };
  // The model reads the text: it is told the plan to pass on there.
  assert.deepEqual(mine.content[0], { type: "text", text: texts.plans.opened(planId) });
  assert.notEqual(planId, other.structuredContent?.planId);

  const steps = [{ knot: "handler", text: "It answers." }];
  const read = (await one!.callTool({
    name: "blueprint_read",
    arguments: { directory, planId, ...selection },
  })) as CallToolResult;
  const graph = graphIn(read);
  const flow = {
    name: "blueprint_show",
    arguments: { directory, planId, ...selection, graph, title: "Answer", steps },
  };
  assert.equal(((await one!.callTool(flow)).structuredContent as { planId: string }).planId, planId);
  const shown = async (of: Record<string, unknown>) =>
    ((await two!.callTool({ name: "studio_presentation", arguments: of })).structuredContent as Partial<Presented>).plan
      ?.id;
  assert.equal(await shown({ directory, planId }), planId);
  assert.equal(await shown({ directory, planId: other.structuredContent?.planId }), undefined);
});

test("Studio discovers and describes the applications of the folder that it is told", async (t) => {
  const project = await mkdtemp(join(tmpdir(), "studio-project-"));
  t.after(() => rm(project, { recursive: true }));
  const dependencies = join(project, "node_modules", "@openknot-ts");
  await mkdir(dependencies, { recursive: true });
  await symlink(join(repositoryPath, "openknot-wire"), join(dependencies, "wire"));
  await symlink(join(repositoryPath, "openknot-flow"), join(dependencies, "flow"));
  await writeFile(join(project, "package.json"), moduleManifest);
  await writeFile(
    join(project, "application.ts"),
    `import { expose } from "@openknot-ts/flow";
import { provideFlow } from "@openknot-ts/flow/wire";
import { defineApplication, runApplication } from "@openknot-ts/wire";
export const firstFlow = provideFlow([expose({})]);
export const secondFlow = provideFlow([expose({})]);
runApplication(defineApplication({ modules: [firstFlow] }));
runApplication(defineApplication({ modules: [secondFlow] }));\n`,
  );

  const { client, errors } = await connectStudio({ command: process.execPath, args: [serverPath], cwd: project });
  try {
    const result = await client.callTool({ name: "studio_graph" });
    assert.equal(result.isError, undefined);
    const graph = graphSchema.parse(result.structuredContent);
    assert.equal(graph.applications.length, 2);
    assert.ok(graph.applications.every(({ kind }) => kind === "flow"));
    assert.ok(graph.descriptionGraph);
    assert.ok(!("containers" in (graph.descriptionGraph as object)), "the graph holds no container");
    assert.equal((await containersOf(client, graph.selectedApplicationId!)).length, 1);
    const selected = await client.callTool({
      name: "studio_graph",
      arguments: { applicationId: graph.applications[1]!.id },
    });
    const second = graphSchema.parse(selected.structuredContent);
    assert.ok(second.descriptionGraph);
    assert.equal((await containersOf(client, second.selectedApplicationId!)).length, 1);
    assert.deepEqual(errors, []);
  } finally {
    await client.close();
  }
});

test("the graph tool answers through its process of analysis as it does in process: the first application, none, and one that is missing", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "studio-graph-child-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, "node_modules/@openknot-ts"), { recursive: true });
  await symlink(join(repositoryPath, "openknot-wire"), join(root, "node_modules/@openknot-ts/wire"));
  await symlink(join(repositoryPath, "openknot-flow"), join(root, "node_modules/@openknot-ts/flow"));
  await writeFile(join(root, "package.json"), moduleManifest);
  await writeFile(
    join(root, "application.ts"),
    `import { expose } from "@openknot-ts/flow";
import { provideFlow } from "@openknot-ts/flow/wire";
import { defineApplication, runApplication } from "@openknot-ts/wire";
export const mainFlow = provideFlow([expose({})]);
export const application = defineApplication({ modules: [mainFlow] }); runApplication(application);\n`,
  );
  const { client, errors } = await connectStudio({ command: process.execPath, args: [serverPath], cwd: root });
  t.after(() => client.close());

  // No selection: the first application is the one selected.
  const first = graphSchema.parse((await client.callTool({ name: "studio_graph" })).structuredContent);
  assert.equal(first.applications.length, 1);
  assert.equal(first.selectedApplicationId, first.applications[0]!.id);
  assert.ok(first.descriptionGraph);

  // A selection that the workspace does not have is told, with the applications that it has.
  const missing = await client.callTool({
    name: "studio_graph",
    arguments: { applicationId: "static:app:nowhere.ts:0" },
  });
  assert.equal(missing.isError, undefined);
  const told = graphSchema.parse(missing.structuredContent);
  assert.equal(told.selectionMissing, true);
  assert.equal(told.descriptionGraph, undefined);
  assert.equal(told.applications.length, 1);

  // A host that asks to be told of the progress is told at once, before the answer, and no more once it is answered: a notification
  // that came after would be of a token that is gone, which the client reports.
  const progress: { progress: number }[] = [];
  const read = graphSchema.parse(
    (await client.callTool({ name: "studio_graph" }, undefined, { onprogress: (event) => progress.push(event) }))
      .structuredContent,
  );
  assert.ok(read.descriptionGraph);
  assert.ok(progress.length >= 1, "the host was not told of the progress");
  const toldBefore = progress.length;
  await setTimeout(7_000);
  assert.equal(progress.length, toldBefore);
  assert.deepEqual(errors, []);

  // A call that is given up ends, and the server goes on answering. The workspace has changed, so it is given up while it is read:
  // the answer of what was read already may cross with the word that it is given up.
  await writeFile(join(root, "changed.ts"), "export {};\n");
  const given = new AbortController();
  const call = client.callTool({ name: "studio_graph" }, undefined, { signal: given.signal });
  given.abort(new Error("Given up."));
  await assert.rejects(call);
  assert.ok(graphSchema.parse((await client.callTool({ name: "studio_graph" })).structuredContent).descriptionGraph);
  assert.deepEqual(errors, []);
});

test("startup graph requests never execute workspace code", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "studio-read-only-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, "node_modules/@openknot-ts"), { recursive: true });
  await symlink(join(repositoryPath, "openknot-wire"), join(root, "node_modules/@openknot-ts/wire"));
  await symlink(join(repositoryPath, "openknot-flow"), join(root, "node_modules/@openknot-ts/flow"));
  await writeFile(join(root, "package.json"), moduleManifest);
  await writeFile(
    join(root, "application.ts"),
    `import { writeFileSync } from "node:fs";
import { expose } from "@openknot-ts/flow";
import { defineApplication, runApplication } from "@openknot-ts/wire";
writeFileSync(new URL("./executed", import.meta.url), "yes");
export const endpoint = expose({});
export const application = defineApplication({ inputs: [endpoint] }); runApplication(application);`,
  );
  const { client } = await connectStudio({ command: process.execPath, args: [serverPath], cwd: root });
  t.after(() => client.close());
  const result = await client.callTool({ name: "studio_graph" });
  assert.ok(graphSchema.parse(result.structuredContent).descriptionGraph);
  await assert.rejects(readFile(join(root, "executed")), { code: "ENOENT" });
});

test("MCP graph selects flow and behavior with evidenced factory container relationships", async (t) => {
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
    const result = await client.callTool({
      name: "studio_graph",
      ...(applicationId ? { arguments: { applicationId } } : {}),
    });
    assert.equal(result.isError, undefined);
    return result.structuredContent as {
      applications: { id: string; name: string; kind: string }[];
      selectedApplicationId: string;
      descriptionGraph: Graph;
    };
  };
  const initial = await call();
  // The file declares a command and an operation: its package is one Flow, which has both, and no Behavior or App target besides.
  const flowTarget = initial.applications.find((item) => item.id.startsWith("static:package:"));
  assert.ok(flowTarget);
  assert.equal(initial.applications.length, 1);
  assert.equal(initial.selectedApplicationId, flowTarget.id);
  const [container, ...others] = await containersOf(client, flowTarget.id);
  assert.ok(container);
  assert.deepEqual(others, []);
  assert.ok(container.id.startsWith("static:app:"));
  const read = await client.callTool({
    name: "studio_container",
    arguments: { applicationId: flowTarget.id, containerId: container.id },
  });
  assert.equal(read.isError, undefined);
  const graph = read.structuredContent as unknown as Graph;
  const handler = graph.definitions.find((item) => item.kind === "command");
  const action = graph.definitions.find((item) => item.kind === "operation");
  const adapter = graph.definitions.find((item) => item.kind === "plug");
  assert.ok(handler?.location && action?.location && adapter?.location);
  assert.equal(handler.dependencies.find((edge) => edge.name === "action")?.id, action.id);
  assert.deepEqual(adapter.references, [handler.id]);
  assert.ok(graph.problems.some(({ message }) => message.includes("runtimeModule")));
  const selected = await call(flowTarget.id);
  assert.equal(selected.selectedApplicationId, flowTarget.id);
  for (const name of ["handler", "action"]) {
    assert.ok(
      selected.descriptionGraph.definitions.some((item) => item.names.includes(name) && item.location?.file === file),
      name,
    );
  }
  await writeFile(file, behavior + flow);
  const withoutLaunch = await call();
  assert.equal(withoutLaunch.selectedApplicationId, flowTarget.id);
  assert.deepEqual(await containersOf(client, flowTarget.id), []);
  const gone = await client.callTool({
    name: "studio_container",
    arguments: { applicationId: flowTarget.id, containerId: container.id },
  });
  assert.deepEqual(gone.structuredContent, { missing: true });
  // With the command gone the package declares an operation alone, and is a Behavior: it is the same target, which is no more of a
  // kind than of another, so that the selection stays, and Behavior has no containers.
  await writeFile(file, behavior);
  const alone = await call();
  assert.equal(alone.selectedApplicationId, flowTarget.id);
  assert.equal(alone.applications.find((item) => item.id === flowTarget.id)?.kind, "behavior");
  assert.deepEqual(await containersOf(client, flowTarget.id), []);
});

test("applications discovered from the OpenKnot root produce their own descriptions", async (t) => {
  const { client } = await connectStudio();
  t.after(() => client.close());
  // As the page asks: a workspace this large is read for longer than the timeout of a request, which goes on while the server tells of it.
  const asPage = { onprogress: () => {}, resetTimeoutOnProgress: true };
  const first = await client.callTool({ name: "studio_graph" }, undefined, asPage);
  assert.equal(first.isError, undefined);
  const data = first.structuredContent as Record<string, any>;
  assert.ok(data.applications.every((app: any) => app.kind === "flow" || app.kind === "behavior"));
  assert.ok(data.selectedApplicationId);
  assert.ok(data.descriptionGraph);
  const other = data.applications.find((app: any) => app.id !== data.selectedApplicationId);
  assert.ok(other);
  const second = await client.callTool(
    { name: "studio_graph", arguments: { applicationId: other.id } },
    undefined,
    asPage,
  );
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

test("a chat plans with the tools, and the page of its host shows what it does", async (t) => {
  const { root, selection } = await checkout(t);
  // The chat and the page have a server each, as in a host that starts one for each.
  const start = { command: process.execPath, args: [serverPath] };
  const [{ client }, { client: page }] = [await connectStudio(start), await connectStudio(start)];
  t.after(() => Promise.all([client.close(), page.close()]));
  const call = async (name: string, args: Record<string, unknown>) =>
    CallToolResultSchema.parse(await client.callTool({ name, arguments: { directory: root, ...args } }));
  const textOf = ({ content: [block] }: CallToolResult) => (block?.type === "text" ? block.text : "");
  const shown = async (seen?: string) =>
    (await page.callTool({ name: "studio_presentation", arguments: { seen } }))
      .structuredContent as unknown as Partial<Presentation> & { state: string };

  const answer = await call("blueprint_read", selection);
  const [read, graph] = [textOf(answer), graphIn(answer)];
  const policy = read
    .split("\n")
    .find((line) => line.includes(" guard policy "))!
    .split(" ")[0]!;
  const submitted = await call("blueprint_plan_submit", {
    ...selection,
    graph,
    title: "Refuse all",
    decisions: [{ status: "modify", identities: [policy], does: "Refuses everything." }],
  });
  assert.equal(submitted.isError, undefined, textOf(submitted));
  const { planId } = submitted.structuredContent as { planId: string };
  const { state, directory, plan } = await shown();
  assert.equal(directory, await realpath(root));
  assert.deepEqual([plan?.title, plan?.knots.map(({ name }) => name)], ["Refuse all", ["policy"]]);
  // The page is told nothing again of what it has.
  assert.deepEqual(await shown(state), { state });

  const steps = [{ knot: policy, text: "It is asked first." }];
  await call("blueprint_show", { planId, graph, title: "The way in", steps });
  assert.deepEqual((await shown(state)).plan?.flow?.title, "The way in");
  assert.equal((await call("blueprint_plan_start", { planId })).isError, undefined);
  const compared = await call("blueprint_plan_compare", { planId, step: "end" });
  assert.equal((compared.structuredContent as { agreed: boolean }).agreed, false);
  assert.match(textOf(compared), /policy/);
  const refused = await call("blueprint_read", { ...selection, planId: "none" });
  assert.equal(refused.isError, true);
});
