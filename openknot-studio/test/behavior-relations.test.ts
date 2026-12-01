import { applicationGraph } from "../src/application-graph.ts";
import type { Graph, GraphNode } from "../src/graph.ts";
import { temporaryWorkspace } from "./fixtures/workspace.ts";
import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import type { TestContext } from "node:test";

const source = `import { created, error, failure, model, operation, success, unchanged } from "@openknot-ts/behavior";
import { command, expose, query } from "@openknot-ts/flow";
import { defineApplication, runApplication } from "@openknot-ts/wire";

type RoleCreated = { readonly type: "RoleCreated" };
type RoleRenamed = { readonly type: "RoleRenamed" };

export const publishing = operation<string, string, RoleCreated | RoleRenamed>()({
  run: (input) =>
    success({ output: created(input), events: [{ type: "RoleCreated" } as const, { type: "RoleRenamed" } as const] }),
});

const Denied = error("Denied", () => ({ message: "denied" }), { expected: true });
const Broken = error("Broken");

export const failing = operation<string, string>()({
  run: (input) => (input === "denied" ? failure(Denied()) : input === "broken" ? failure(Broken()) : success({ output: unchanged(input) })),
});

export const quiet = operation<string, string>()({
  run: (input) => success({ output: unchanged(input) }),
});

const Role = model<{ readonly id: string }>()({
  mutations: { create: (input: { readonly id: string }) => success(input) },
});
const Audit = model<{ readonly at: number }>()({
  mutations: { stamp: (input: { readonly at: number }) => success(input) },
});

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

export const forwarding = expose({ handler: create });
export const composing = expose({
  requirements: { create, find },
  run: async (_input: void, ctx) => success([await ctx.create("x"), await ctx.find()]),
});

runApplication(defineApplication({ inputs: [forwarding, composing, publishing, failing, quiet, modelled, touching] }));
`;

/** The graph of a workspace that has the fixture, and the node that a name declares. */
async function graphOf(t: TestContext) {
  const root = await temporaryWorkspace(t, "studio-relations-");
  await writeFile(join(root, "main.ts"), source);
  const { structuredContent } = await applicationGraph(root);
  assert.ok("descriptionGraph" in structuredContent);
  const graph = structuredContent.descriptionGraph as Graph;
  const node = (name: string): GraphNode => {
    const found = graph.definitions.find((candidate) => candidate.names.includes(name));
    assert.ok(found, `the graph has ${name}`);
    return found;
  };
  return { root, graph, node };
}

test("an operation publishes the events of its contract, each with where its type is declared", async (t) => {
  const { root, node } = await graphOf(t);

  const events = node("publishing").events;

  assert.deepEqual(
    events?.map(({ type }) => type),
    ["RoleCreated", "RoleRenamed"],
  );
  assert.deepEqual(
    events?.map(({ source }) => [source?.file, source?.line]),
    [
      [join(root, "main.ts"), 5],
      [join(root, "main.ts"), 6],
    ],
  );
});

test("an operation raises the errors of its result, which are expected when their definition says so", async (t) => {
  const { root, node } = await graphOf(t);

  const raises = node("failing").raises;

  assert.deepEqual(
    raises?.map(({ type, expected }) => [type, expected]),
    [
      ["Broken", false],
      ["Denied", true],
    ],
  );
  // They are the nodes that the graph has of these definitions, and the lines that define them.
  assert.deepEqual(
    raises?.map(({ id, source }) => [id, source?.file, source?.line]),
    [
      [node("Broken").id, join(root, "main.ts"), 14],
      [node("Denied").id, join(root, "main.ts"), 13],
    ],
  );
  assert.equal(node("Denied").expected, true);
  assert.equal(node("Broken").expected, false);
  assert.equal(node("create").expected, undefined);
});

test("an operation that publishes nothing and cannot fail has no events and no errors", async (t) => {
  const { node } = await graphOf(t);

  assert.deepEqual(node("quiet").events, []);
  assert.deepEqual(node("quiet").raises, []);
  assert.deepEqual(node("quiet").models, []);
});

test("an operation is tied to the models that its run refers to, none or several", async (t) => {
  const { root, node } = await graphOf(t);

  assert.deepEqual(
    node("modelled").models?.map(({ name, id, source }) => [name, id === node("Role").id, source?.file]),
    [["Role", true, join(root, "main.ts")]],
  );
  assert.deepEqual(
    node("touching").models?.map(({ name }) => name),
    ["Role", "Audit"],
  );
  assert.equal(
    node("touching").models?.every(({ source }) => typeof source?.line === "number"),
    true,
  );
});

test("an operation emits only the events that its run returns, whatever its contract allows", async (t) => {
  const root = await temporaryWorkspace(t, "studio-emitted-");
  await writeFile(
    join(root, "main.ts"),
    `import { created, operation, success, unchanged } from "@openknot-ts/behavior";
import type { Event } from "@openknot-ts/behavior";
import { defineApplication, runApplication } from "@openknot-ts/wire";

type Opened = { readonly type: "Opened" };
type Renamed = { readonly type: "Renamed" };
type Closed = { readonly type: "Closed" };

export const opening = operation<string, string, Opened | Renamed | Closed>()({
  run: (input) => success({ output: created(input), events: [{ type: "Opened" } as const] }),
});
export const either = operation<string, string, Opened | Renamed | Closed>()({
  run: (input) =>
    input === "" ? success({ output: created(input), events: [{ type: "Renamed" } as const] }) : success({ output: created(input), events: [{ type: "Closed" } as const] }),
});
export const silent = operation<string, string, Opened | Renamed | Closed>()({
  run: (input) => success({ output: unchanged(input) }),
});
export const broad = operation<string, string, Event>()({
  run: (input) => success({ output: created(input), events: [{ type: "Opened" }] }),
});
runApplication(defineApplication({ inputs: [opening, either, silent, broad] }));
`,
  );
  const { structuredContent } = await applicationGraph(root);
  assert.ok("descriptionGraph" in structuredContent);
  const graph = structuredContent.descriptionGraph as Graph;
  const events = (name: string) =>
    graph.definitions.find((candidate) => candidate.names.includes(name))?.events?.map(({ type }) => type);

  assert.deepEqual(events("opening"), ["Opened"]);
  assert.deepEqual([...(events("either") ?? [])].sort(), ["Closed", "Renamed"]);
  assert.deepEqual(events("silent"), []);
  // A contract of the base type names no event, so nothing that it allows is one.
  assert.deepEqual(events("broad"), []);
});

test("an operation emits the events that its draft names, whether its result is annotated or the list is a union", async (t) => {
  const root = await temporaryWorkspace(t, "studio-drafts-");
  await writeFile(
    join(root, "main.ts"),
    `import { created, operation, success } from "@openknot-ts/behavior";
import type { Created, OperationDraft, Outcome } from "@openknot-ts/behavior";
import { defineApplication, runApplication } from "@openknot-ts/wire";

type Opened = { readonly type: "Opened" };
type Closed = { readonly type: "Closed" };

export const annotated = operation<string, string, Opened | Closed>()({
  run: (input: string): Outcome<OperationDraft<Created<string>, Opened | Closed>, never> =>
    success({ output: created(input), events: [{ type: "Opened" } as const] }),
});
export const ternary = operation<string, string, Opened | Closed>()({
  run: (input) =>
    success({ output: created(input), events: input ? [{ type: "Opened" } as const] : [{ type: "Closed" } as const] }),
});
export const drafted = operation<string, string, Opened | Closed>()({
  run: (input) => {
    const draft = { output: created(input), events: [{ type: "Closed" } as const] };
    return success(draft);
  },
});
runApplication(defineApplication({ inputs: [annotated, ternary, drafted] }));
`,
  );
  const { structuredContent } = await applicationGraph(root);
  assert.ok("descriptionGraph" in structuredContent);
  const graph = structuredContent.descriptionGraph as Graph;
  const events = (name: string) =>
    [
      ...(graph.definitions.find((candidate) => candidate.names.includes(name))?.events?.map(({ type }) => type) ?? []),
    ].sort();

  assert.deepEqual(events("annotated"), ["Opened"]);
  assert.deepEqual(events("ternary"), ["Closed", "Opened"]);
  assert.deepEqual(events("drafted"), ["Closed"]);
});

test("an operation whose run is a method, or names a function, is read as one whose run is an arrow", async (t) => {
  const root = await temporaryWorkspace(t, "studio-methods-");
  await writeFile(
    join(root, "handlers.ts"),
    `import { created, error, failure, success } from "@openknot-ts/behavior";

export const Gone = error("Gone", () => ({ message: "gone" }), { expected: true });

export function renamingRun(input: string) {
  return input ? failure(Gone()) : success({ output: created(input), events: [{ type: "Renamed" } as const] });
}
export const closingRun = (input: string) =>
  input ? failure(Gone()) : success({ output: created(input), events: [{ type: "Closed" } as const] });
`,
  );
  await writeFile(
    join(root, "main.ts"),
    `import { created, error, failure, operation, success } from "@openknot-ts/behavior";
import type { Created, OperationDraft, Outcome, TypedError } from "@openknot-ts/behavior";
import { defineApplication, runApplication } from "@openknot-ts/wire";
import { closingRun, renamingRun as moved } from "./handlers";

type Opened = { readonly type: "Opened" };
type Renamed = { readonly type: "Renamed" };
type Closed = { readonly type: "Closed" };

const Denied = error("Denied", () => ({ message: "denied" }), { expected: true });

export const arrowWide = operation<string, string, Opened>()({
  run: (input: string): Outcome<OperationDraft<Created<string>, Opened>, TypedError<string>> =>
    input ? failure(Denied()) : success({ output: created(input), events: [{ type: "Opened" } as const] }),
});
export const methodWide = operation<string, string, Opened>()({
  run(input: string): Outcome<OperationDraft<Created<string>, Opened>, TypedError<string>> {
    return input ? failure(Denied()) : success({ output: created(input), events: [{ type: "Opened" }] });
  },
});
export const method = operation<string, string, Opened | Renamed>()({
  run(input) {
    return success({ output: created(input), events: [{ type: "Renamed" } as const] });
  },
});
export const imported = operation<string, string, Renamed | Closed>()({ run: moved });
export const named = operation<string, string, Renamed | Closed>()({ run: closingRun });
const run = (input: string) => success({ output: created(input), events: [{ type: "Opened" } as const] });
export const shorthand = operation<string, string, Opened | Closed>()({ run });
runApplication(defineApplication({ inputs: [arrowWide, methodWide, method, imported, named, shorthand] }));
`,
  );
  const { structuredContent } = await applicationGraph(root);
  assert.ok("descriptionGraph" in structuredContent);
  const graph = structuredContent.descriptionGraph as Graph;
  const operationOf = (name: string) => graph.definitions.find((candidate) => candidate.names.includes(name))!;
  const events = (name: string) => (operationOf(name).events ?? []).map(({ type }) => type).sort();
  const raised = (name: string) => (operationOf(name).raises ?? []).map(({ type, expected }) => [type, expected]);

  assert.deepEqual([events("arrowWide"), raised("arrowWide")], [["Opened"], [["Denied", true]]]);
  // A method is the same as an arrow.
  assert.deepEqual([events("methodWide"), raised("methodWide")], [["Opened"], [["Denied", true]]]);
  assert.deepEqual([events("method"), raised("method")], [["Renamed"], []]);
  // A function that run names, in another file or in this, through an import or a shorthand, is read where it is declared.
  assert.deepEqual([events("imported"), raised("imported")], [["Renamed"], [["Gone", true]]]);
  assert.deepEqual([events("named"), raised("named")], [["Closed"], [["Gone", true]]]);
  assert.deepEqual([events("shorthand"), raised("shorthand")], [["Opened"], []]);
});
