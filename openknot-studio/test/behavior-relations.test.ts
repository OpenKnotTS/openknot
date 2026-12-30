import type { Graph, GraphNode } from "../src/graph.ts";
import { blueprintData } from "../src/ui/blueprint-data.ts";
import { applicationGraph } from "./fixtures/containers.ts";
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
async function graphOf(t: TestContext, text = source, files: Record<string, string> = {}) {
  const root = await temporaryWorkspace(t, "studio-relations-");
  await writeFile(join(root, "main.ts"), text);
  for (const [file, contents] of Object.entries(files)) {
    await writeFile(join(root, file), contents);
  }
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

test("a listener listens to the events that its message type is, and to none when its type does not say them", async (t) => {
  const root = await temporaryWorkspace(t, "studio-listens-");
  await writeFile(
    join(root, "main.ts"),
    `import { created, operation, success } from "@openknot-ts/behavior";
import { command, listener } from "@openknot-ts/flow";
import { defineApplication, runApplication } from "@openknot-ts/wire";
type Opened = { readonly type: "Opened" };
type Renamed = { readonly type: "Renamed" };
export const opening = operation<string, string, Opened | Renamed>()({
  run: (input) => success({ output: created(input), events: [{ type: "Opened" } as const] }),
});
export const onOpened = listener<Opened>()({ run: () => success(undefined) });
export const onEither = listener<Opened | Renamed>()({ run: () => success(undefined) });
const handle = command<Renamed, string>()({ run: () => success("done") });
export const forwarding = listener({ handler: handle });
export const onText = listener<string>()({ run: () => success(undefined) });
export const onLoose = listener<{ readonly type: string }>()({ run: () => success(undefined) });
export const onMixed = listener<Opened | string>()({ run: () => success(undefined) });
export const onNothing = listener({ run: () => success(undefined) });
runApplication(
  defineApplication({ inputs: [onOpened, onEither, forwarding, onText, onLoose, onMixed, onNothing, opening] }),
);
`,
  );
  const { structuredContent } = await applicationGraph(root);
  assert.ok("descriptionGraph" in structuredContent);
  const graph = structuredContent.descriptionGraph as Graph;
  const listens = (name: string) => {
    const found = graph.definitions.find((candidate) => candidate.names.includes(name));
    assert.ok(found, `the graph has ${name}`);
    return (found.listens ?? []).map(({ type }) => type).sort();
  };

  // The message type is the events that a listener listens to, written, in a union, or as what its handler takes.
  assert.deepEqual(listens("onOpened"), ["Opened"]);
  assert.deepEqual(listens("onEither"), ["Opened", "Renamed"]);
  assert.deepEqual(listens("forwarding"), ["Renamed"]);
  // Where the checker cannot say events, nothing is recorded: a message that is no event, one whose `type` is any string,
  // a union that has one such member, and a listener that says no message.
  for (const name of ["onText", "onLoose", "onMixed", "onNothing"]) {
    assert.deepEqual(listens(name), [], name);
  }
  // Where the type of the event is declared is said as it is for the events that an operation publishes.
  const source = graph.definitions.find((candidate) => candidate.names.includes("onOpened"))!.listens![0]!.source;
  assert.deepEqual([source?.file, source?.line], [join(root, "main.ts"), 4]);
});

test("a publisher publishes the events that its message type is, and none when its type does not say them", async (t) => {
  const root = await temporaryWorkspace(t, "studio-publishes-");
  await writeFile(
    join(root, "main.ts"),
    `import { command, expose, publisher } from "@openknot-ts/flow";
import { defineApplication, runApplication } from "@openknot-ts/wire";
type Opened = { readonly type: "Opened" };
type Renamed = { readonly type: "Renamed" };
export const one = publisher<Opened>();
export const either = publisher<Opened | Renamed>();
export const text = publisher<string>();
export const loose = publisher<{ readonly type: string }>();
export const mixed = publisher<Opened | string>();
export const untyped = publisher();
export const handler = command()({ requirements: { one, either, text, loose, mixed, untyped }, run: () => 1 });
runApplication(defineApplication({ inputs: [expose({ handler })] }));
`,
  );
  const { structuredContent } = await applicationGraph(root);
  assert.ok("descriptionGraph" in structuredContent);
  const graph = structuredContent.descriptionGraph as Graph;
  const publishes = (name: string) => {
    const found = graph.definitions.find(
      (candidate) => candidate.kind === "publisher" && candidate.names.includes(name),
    );
    assert.ok(found, `the graph has ${name}`);
    return (found.events ?? []).map(({ type }) => type).sort();
  };

  // The message type is the events that a publisher publishes, written or in a union.
  assert.deepEqual(publishes("one"), ["Opened"]);
  assert.deepEqual(publishes("either"), ["Opened", "Renamed"]);
  // Where the checker cannot say events, nothing is recorded, as it is for a listener.
  for (const name of ["text", "loose", "mixed", "untyped"]) {
    assert.deepEqual(publishes(name), [], name);
  }
  // Where the type of the event is declared is said as it is for the events that an operation publishes.
  const source = graph.definitions.find((candidate) => candidate.names.includes("one"))!.events![0]!.source;
  assert.deepEqual([source?.file, source?.line], [join(root, "main.ts"), 3]);
});

test("only the primitive of a publisher or a listener says its events, and not a factory that makes one", async (t) => {
  const root = await temporaryWorkspace(t, "studio-factories-");
  await writeFile(
    join(root, "audit.d.ts"),
    `import type { Publisher } from "@openknot-ts/flow";
export type Audited = { readonly type: "Audited" };
export declare function auditPublisher(): Publisher<Audited>;
`,
  );
  await writeFile(
    join(root, "main.ts"),
    `import { success } from "@openknot-ts/behavior";
import { command, expose, listener, publisher } from "@openknot-ts/flow";
import { defineApplication, runApplication } from "@openknot-ts/wire";
import { auditPublisher } from "./audit";
type Opened = { readonly type: "Opened" };
type Renamed = { readonly type: "Renamed" };
function makePublisher<M extends Opened | Renamed>() {
  const port = publisher<M>();
  return port;
}
function makeListener<M extends Opened | Renamed>() {
  return listener<M>()({ run: () => success(undefined) });
}
// A type that is named as the one of Flow, and is not it: what it wraps is the publisher.
interface Publisher<T> {
  readonly wrapped: unknown;
  readonly message?: T;
}
export const real = publisher<Opened>();
export const wrapper: Publisher<Renamed> = { wrapped: real };
export const opened = makePublisher<Opened>();
export const renamed = makePublisher<Renamed>();
export const audited = auditPublisher();
export const onOpened = makeListener<Opened>();
export const onRenamed = makeListener<Renamed>();
export const handler = command()({ requirements: { real, opened, renamed, audited }, run: () => 1 });
runApplication(defineApplication({ inputs: [expose({ handler }), onOpened, onRenamed] }));
`,
  );
  const { structuredContent } = await applicationGraph(root);
  assert.ok("descriptionGraph" in structuredContent);
  const graph = structuredContent.descriptionGraph as Graph;
  const named = (kind: string, name: string) => {
    const found = graph.definitions.find((candidate) => candidate.kind === kind && candidate.names.includes(name));
    assert.ok(found, `the graph has ${name}`);
    return found;
  };
  const types = (relations: { type: string }[] | undefined) => (relations ?? []).map(({ type }) => type);

  // The primitive is `publisher<Opened>()`, whatever else is declared of it.
  assert.deepEqual(types(named("publisher", "real").events), ["Opened"]);
  // What a generic factory makes is made by `publisher<M>()` and `listener<M>()`, where the message is a type parameter that
  // each instance resolves in its own way: the primitive says none, and so does the factory, as it is no primitive.
  for (const name of ["opened", "renamed"]) {
    assert.deepEqual(types(named("publisher", name).events), [], name);
  }
  for (const name of ["onOpened", "onRenamed"]) {
    assert.deepEqual(types(named("listener", name).listens), [], name);
  }
  // A function that a declaration file declares is no primitive, whatever it returns.
  assert.deepEqual(types(named("publisher", "audited").events), []);
});

test("an operation returns the model that its declared return type names with typeof, and none that it only looks like", async (t) => {
  const root = await temporaryWorkspace(t, "studio-returns-");
  await writeFile(
    join(root, "main.ts"),
    `import { created, model, operation, success } from "@openknot-ts/behavior";
import type { Created, OperationDraft, Outcome, StateOf, TypedError } from "@openknot-ts/behavior";
import { defineApplication, runApplication } from "@openknot-ts/wire";

const Activity = model<{ readonly id: string }>()({
  mutations: { create: (input: { readonly id: string }) => success(input) },
});
// Structurally the same as Activity, and a model of its own.
const Lookalike = model<{ readonly id: string }>()({
  mutations: { create: (input: { readonly id: string }) => success(input) },
});
const plain = { id: "plain" };
type Opened = StateOf<typeof Activity>;

export const declared = operation<string, StateOf<typeof Activity>>()({
  run: (input) => success({ output: created({ id: input }) }),
});
export const annotated = operation<string, { readonly id: string }>()({
  run: (input: string): Outcome<OperationDraft<Created<StateOf<typeof Activity>>>, TypedError<string>> =>
    success({ output: created({ id: input }) }),
});
export const aliased = operation<string, Opened>()({
  run: (input) => success({ output: created({ id: input }) }),
});
export const lookalike = operation<string, { readonly id: string }>()({
  run: (input) => success({ output: created({ id: input }) }),
});
export const inferred = operation({
  run: () => success({ output: created(Lookalike.create({ id: "x" }).isError ? { id: "x" } : { id: "y" }) }),
});
export const notModel = operation<string, typeof plain>()({
  run: () => success({ output: created(plain) }),
});
export const both = operation<string, StateOf<typeof Activity> | StateOf<typeof Lookalike>>()({
  run: (input) => success({ output: created({ id: input }) }),
});
runApplication(defineApplication({ inputs: [declared, annotated, aliased, lookalike, inferred, notModel, both] }));
`,
  );
  const { structuredContent } = await applicationGraph(root);
  assert.ok("descriptionGraph" in structuredContent);
  const graph = structuredContent.descriptionGraph as Graph;
  const named = (name: string) => {
    const found = graph.definitions.find((candidate) => candidate.names.includes(name));
    assert.ok(found, `the graph has ${name}`);
    return found;
  };
  const returns = (name: string) => (named(name).returns ?? []).map((model) => model.name);

  // A `typeof` of a declaration that a model() call initializes is the model, in the state of the head, in the return type
  // that the run is annotated with, and through a type alias that the head refers to.
  for (const name of ["declared", "annotated", "aliased"]) {
    assert.deepEqual(returns(name), ["Activity"], name);
  }
  assert.deepEqual(
    named("declared").returns?.map(({ id, source }) => [id === named("Activity").id, source?.file, source?.line]),
    [[true, join(root, "main.ts"), 5]],
  );
  // A type of the same shape is not the model: a return type that names no declaration, one that is only inferred, and a
  // `typeof` of a declaration that is no model say none.
  for (const name of ["lookalike", "inferred", "notModel"]) {
    assert.deepEqual(returns(name), [], name);
  }
  // Each model that the return type names is one, and the operation is not tied to the models that it returns.
  assert.deepEqual(returns("both"), ["Activity", "Lookalike"]);
  // The models of an operation are those that its run refers to and the one whose state its outcome is, which is the second type
  // argument, as the same type: a model of the same shape (Lookalike), and a `typeof` a value of that shape, are not.
  const models = (name: string) => (named(name).models ?? []).map((model) => model.name).sort();
  assert.deepEqual(models("declared"), ["Activity"]);
  assert.deepEqual(models("aliased"), ["Activity"]);
  assert.deepEqual(models("notModel"), []);
  assert.deepEqual(models("lookalike"), []);
});

test("an operation has the model whose state is its outcome, the second type argument, and the operation of no model's state has none", async (t) => {
  const root = await temporaryWorkspace(t, "studio-outcome-model-");
  await writeFile(
    join(root, "main.ts"),
    `import { created, model, operation, success } from "@openknot-ts/behavior";
import { defineApplication, runApplication } from "@openknot-ts/wire";

type Activity = { readonly id: string; readonly title: string };
type ActivityEvent = { readonly type: "ActivityUpdated" };
const activityModel = model<Activity>()({
  mutations: { rename: (input: Activity) => success(input) },
});
type Stranger = { readonly name: number };

export const updateActivity = operation<{ readonly activity: Activity; readonly title: string }, Activity, ActivityEvent>()({
  run: (input) => success({ output: created({ ...input.activity, title: input.title }) }),
});
export const describeStranger = operation<string, Stranger>()({
  run: () => success({ output: created({ name: 1 }) }),
});
export const unknownOutcome = operation<string, unknown>()({
  run: () => success({ output: created("x") }),
});
export const unresolved = operation({
  run: () => success({ output: created({ id: "x", title: "y" }) }),
});
runApplication(defineApplication({ inputs: [updateActivity, describeStranger, unknownOutcome, unresolved] }));
`,
  );
  const { structuredContent } = await applicationGraph(root);
  assert.ok("descriptionGraph" in structuredContent);
  const graph = structuredContent.descriptionGraph as Graph;
  const named = (name: string) => graph.definitions.find((candidate) => candidate.names.includes(name))!;
  const models = (name: string) => (named(name).models ?? []).map(({ name: model, id }) => [model, id]);

  // The outcome is the state of the model: the operation has it, by its node, though its run refers to no model.
  assert.deepEqual(models("updateActivity"), [["activityModel", named("activityModel").id]]);
  // An outcome that is the state of no model, one that says nothing and one that is only inferred, have none.
  for (const name of ["describeStranger", "unknownOutcome", "unresolved"]) {
    assert.deepEqual(models(name), [], name);
  }

  // So the operation is under the model in Behavior, and the others are under No model.
  const data = blueprintData(graph, { kind: "app", name: "application", file: "main.ts", line: 1 });
  const under = (root: string) =>
    data.graphLayouts["behavior:operation:grouped"]!.roots.find(({ id }) => id === root)!
      .children.filter(({ section }) => section === "usages")
      .map(({ id }) => data.N[id]!.name);
  assert.deepEqual(under(`n${named("activityModel").id}`), ["updateActivity"]);
  assert.deepEqual(
    data.graphLayouts["behavior:operation:grouped"]!.roots.find(({ id }) => id === "group:no-model")!
      .children.map(({ id }) => data.N[id]!.name)
      .sort(),
    ["describeStranger", "unknownOutcome", "unresolved"],
  );
});

test("an operation has the model whose state its outcome is as TypeScript has it: declared, StateOf, an intersection, a union, with capabilities", async (t) => {
  const root = await temporaryWorkspace(t, "studio-outcome-state-");
  await writeFile(
    join(root, "main.ts"),
    `import { capability, created, model, operation, success } from "@openknot-ts/behavior";
import type { StateOf } from "@openknot-ts/behavior";
import { defineApplication, runApplication } from "@openknot-ts/wire";

type Base = { readonly id: string };
type Order = Base & { readonly total: number };
type Pending = { readonly status: "pending" };
type Shipped = { readonly status: "shipped"; readonly at: string };
type Shipment = Pending | Shipped;
type Item = { readonly name: string };
declare const order: Order;
declare const shipment: Shipment;
declare const item: StateOf<typeof ItemModel>;

const OrderModel = model<Order>()({ mutations: { place: (input: Order) => success(input) } });
const ShipmentModel = model<Shipment>()({ mutations: { ship: (input: Shipment) => success(input) } });
const stamp = capability<{ readonly revision: number }>()({ name: "stamp", fields: ["revision"] });
const ItemModel = model<Item>()({ capabilities: [stamp], mutations: { rename: (input: Item) => success(input) } });

export const orderByState = operation<string, StateOf<typeof OrderModel>>()({ run: () => success({ output: created(order) }) });
export const orderByType = operation<string, Order>()({ run: () => success({ output: created(order) }) });
export const shipmentByState = operation<string, StateOf<typeof ShipmentModel>>()({ run: () => success({ output: created(shipment) }) });
export const shipmentByType = operation<string, Shipment>()({ run: () => success({ output: created(shipment) }) });
export const itemByState = operation<string, StateOf<typeof ItemModel>>()({ run: () => success({ output: created(item) }) });
export const itemByType = operation<string, Item>()({ run: () => success({ output: created(item) }) });
// A type of the same shape as the state of a model is not it, nor is a part of a state.
export const orderShape = operation<string, { readonly id: string; readonly total: number }>()({ run: () => success({ output: created(order) }) });
export const orderBase = operation<string, Base>()({ run: () => success({ output: created(order) }) });
runApplication(defineApplication({ inputs: [orderByState, orderByType, shipmentByState, shipmentByType, itemByState, itemByType, orderShape, orderBase] }));
`,
  );
  const { structuredContent } = await applicationGraph(root);
  assert.ok("descriptionGraph" in structuredContent);
  const graph = structuredContent.descriptionGraph as Graph;
  const models = (name: string) =>
    (graph.definitions.find((candidate) => candidate.names.includes(name))!.models ?? []).map((model) => model.name);

  assert.deepEqual(models("orderByState"), ["OrderModel"]);
  assert.deepEqual(models("orderByType"), ["OrderModel"]);
  assert.deepEqual(models("shipmentByState"), ["ShipmentModel"]);
  assert.deepEqual(models("shipmentByType"), ["ShipmentModel"]);
  assert.deepEqual(models("itemByState"), ["ItemModel"]);
  // The state of a model with capabilities, as it is declared, is not what StateOf gives it, but it is its state.
  assert.deepEqual(models("itemByType"), ["ItemModel"]);
  assert.deepEqual(models("orderShape"), []);
  assert.deepEqual(models("orderBase"), []);
});

test("an operation whose outcome is the state of a schema-inferred model with a row intersected to it is grouped under the model", async (t) => {
  const root = await temporaryWorkspace(t, "studio-outcome-row-");
  await writeFile(
    join(root, "main.ts"),
    `import { created, model, operation, success } from "@openknot-ts/behavior";
import { defineApplication, runApplication } from "@openknot-ts/wire";

// A schema whose output is the state, as a validation library gives it: the model takes its state from it.
const schemaOf = <State>() =>
  ({
    "~standard": {
      version: 1,
      vendor: "test",
      validate: (value: unknown) => ({ value: value as State }),
      types: undefined as unknown as { input: State; output: State },
    },
  }) as const;
type VersionedRow = { readonly version: number };
type ActivityState = { readonly id: string; readonly title: string };
type Activity = ActivityState & VersionedRow;
type Base = { readonly id: string };
type OrderState = Base & { readonly total: number };

const activityModel = model({ invariants: schemaOf<ActivityState>(), mutations: { rename: (input: ActivityState) => success(input) } });
const orderModel = model({ invariants: schemaOf<OrderState>(), mutations: { place: (input: OrderState) => success(input) } });
// A model whose state is a part of the state of another: an outcome of the one is not an outcome of the other for it.
const baseModel = model({ invariants: schemaOf<Base>(), mutations: { copy: (input: Base) => success(input) } });
declare const activity: Activity;
declare const order: OrderState & VersionedRow;
declare const reversed: VersionedRow & ActivityState;
declare const plain: Base;
declare const whole: OrderState;

export const updateActivity = operation<string, Activity>()({ run: () => success({ output: created(activity) }) });
// The row may come first: the checker has the types of the outcome in an order of its own.
export const updateReversed = operation<string, VersionedRow & ActivityState>()({ run: () => success({ output: created(reversed) }) });
// The state is itself an intersection, which the checker joins with the row into one: the model whose state accounts for more
// of it is the model, and the model of a part of it (Base) is not one beside it.
export const placeOrder = operation<string, OrderState & VersionedRow>()({ run: () => success({ output: created(order) }) });
// An outcome that is the state itself is the state of that model, and of no model of a part of it, or of a larger one.
export const wholeOrder = operation<string, OrderState>()({ run: () => success({ output: created(whole) }) });
export const plainBase = operation<string, Base>()({ run: () => success({ output: created(plain) }) });
export const baseWithRow = operation<string, VersionedRow & Base>()({ run: () => success({ output: created(plain) }) });
// Written out again, the same shape is a type of its own: it is the state of no model.
export const lookalike = operation<string, { readonly id: string; readonly title: string } & VersionedRow>()({
  run: () => success({ output: created(activity) }),
});
runApplication(defineApplication({ inputs: [updateActivity, updateReversed, placeOrder, wholeOrder, plainBase, baseWithRow, lookalike] }));
`,
  );
  const { structuredContent } = await applicationGraph(root);
  assert.ok("descriptionGraph" in structuredContent);
  const graph = structuredContent.descriptionGraph as Graph;
  const named = (name: string) => graph.definitions.find((candidate) => candidate.names.includes(name))!;
  const models = (name: string) => (named(name).models ?? []).map(({ name: model }) => model);

  assert.deepEqual(models("updateActivity"), ["activityModel"]);
  assert.deepEqual(models("updateReversed"), ["activityModel"]);
  assert.deepEqual(models("placeOrder"), ["orderModel"]);
  assert.deepEqual(models("wholeOrder"), ["orderModel"]);
  assert.deepEqual(models("plainBase"), ["baseModel"]);
  assert.deepEqual(models("baseWithRow"), ["baseModel"]);
  assert.deepEqual(models("lookalike"), []);

  // So Blueprint has each operation under its model, and the one of no model under No model.
  const data = blueprintData(graph, { kind: "app", name: "application", file: "main.ts", line: 1 });
  const under = (model: string) =>
    data.graphLayouts["behavior:operation:grouped"]!.roots.find(({ id }) => id === `n${named(model).id}`)!
      .children.filter(({ section }) => section === "usages")
      .map(({ id }) => data.N[id]!.name);
  assert.deepEqual(under("activityModel").sort(), ["updateActivity", "updateReversed"]);
  assert.deepEqual(under("orderModel").sort(), ["placeOrder", "wholeOrder"]);
  assert.deepEqual(under("baseModel").sort(), ["baseWithRow", "plainBase"]);
  assert.deepEqual(
    data.graphLayouts["behavior:operation:grouped"]!.roots.find(({ id }) => id === "group:no-model")!.children.map(
      ({ id }) => data.N[id]!.name,
    ),
    ["lookalike"],
  );
});

test("an operation whose outcome adds a row to every member of the union state of a model is grouped under the model, and not when it only looks like it", async (t) => {
  const root = await temporaryWorkspace(t, "studio-outcome-union-row-");
  await writeFile(
    join(root, "main.ts"),
    `import { created, model, operation, success } from "@openknot-ts/behavior";
import { defineApplication, runApplication } from "@openknot-ts/wire";

const schemaOf = <State>() =>
  ({
    "~standard": {
      version: 1,
      vendor: "test",
      validate: (value: unknown) => ({ value: value as State }),
      types: undefined as unknown as { input: State; output: State },
    },
  }) as const;
type VersionedRow = { readonly version: number };
type AuditRow = { readonly revision: number };
type Draft = { readonly status: "draft"; readonly title: string };
type Published = { readonly status: "published"; readonly title: string; readonly at: string };
type Archived = { readonly status: "archived"; readonly title: string; readonly reason: string };
type DocumentState = Draft | Published | Archived;
type Stored = (Draft & VersionedRow) | (Published & VersionedRow) | (Archived & VersionedRow);
// The same shapes, declared again: another set of types, though the checker would accept one for the other.
type LookDraft = { readonly status: "draft"; readonly title: string };
type LookPublished = { readonly status: "published"; readonly title: string; readonly at: string };
type LookArchived = { readonly status: "archived"; readonly title: string; readonly reason: string };
type LookStored = (LookDraft & VersionedRow) | (LookPublished & VersionedRow) | (LookArchived & VersionedRow);
// A second model over the union, with one row already: an outcome that adds a second row is the state of both models, with one
// row more for this one and two for the model of the bare union.
type Revised = (Draft & AuditRow) | (Published & AuditRow) | (Archived & AuditRow);
type RevisedStored = (Draft & AuditRow & VersionedRow) | (Published & AuditRow & VersionedRow) | (Archived & AuditRow & VersionedRow);

const documentModel = model({ invariants: schemaOf<DocumentState>(), mutations: { publish: (input: DocumentState) => success(input) } });
const revisedModel = model({ invariants: schemaOf<Revised>(), mutations: { revise: (input: Revised) => success(input) } });
declare const stored: Stored;
declare const whole: DocumentState;
declare const look: LookStored;
declare const revised: RevisedStored;

// The run never names the model nor its state: the second type argument is what ties the operation to it.
export const saveDocument = operation<string, Stored>()({ run: () => success({ output: created(stored) }) });
export const saveReversed = operation<string, (VersionedRow & Draft) | (VersionedRow & Published) | (VersionedRow & Archived)>()({
  run: () => success({ output: created(stored) }),
});
export const wholeDocument = operation<string, DocumentState>()({ run: () => success({ output: created(whole) }) });
// A union that lacks a member of the state, or adds another row to one of them, is not the state with a row.
export const incomplete = operation<string, (Draft & VersionedRow) | (Published & VersionedRow)>()({
  run: () => success({ output: created(stored) }),
});
export const unevenRows = operation<string, (Draft & VersionedRow) | (Published & VersionedRow) | (Archived & AuditRow)>()({
  run: () => success({ output: created(stored) }),
});
export const lookalikeUnion = operation<string, LookStored>()({ run: () => success({ output: created(look) }) });
// Both models fit it by what is added to each branch; the one that needs the fewest types added is the one it is of, alone.
export const reviseDocument = operation<string, RevisedStored>()({ run: () => success({ output: created(revised) }) });
runApplication(
  defineApplication({ inputs: [saveDocument, saveReversed, wholeDocument, incomplete, unevenRows, lookalikeUnion, reviseDocument] }),
);
`,
  );
  const { structuredContent } = await applicationGraph(root);
  assert.ok("descriptionGraph" in structuredContent);
  const graph = structuredContent.descriptionGraph as Graph;
  const named = (name: string) => graph.definitions.find((candidate) => candidate.names.includes(name))!;
  const models = (name: string) => (named(name).models ?? []).map(({ name: model }) => model);

  assert.deepEqual(models("saveDocument"), ["documentModel"]);
  assert.deepEqual(models("saveReversed"), ["documentModel"]);
  assert.deepEqual(models("wholeDocument"), ["documentModel"]);
  assert.deepEqual(models("incomplete"), []);
  assert.deepEqual(models("unevenRows"), []);
  assert.deepEqual(models("lookalikeUnion"), []);
  // Of two models that the outcome is the state of, with another row each, only the more specific is linked.
  assert.deepEqual(models("reviseDocument"), ["revisedModel"]);

  const data = blueprintData(graph, { kind: "app", name: "application", file: "main.ts", line: 1 });
  const usagesOf = (model: string) =>
    data.graphLayouts["behavior:operation:grouped"]!.roots.find(({ id }) => id === `n${named(model).id}`)!
      .children.filter(({ section }) => section === "usages")
      .map(({ id }) => data.N[id]!.name);
  assert.deepEqual(usagesOf("documentModel").sort(), ["saveDocument", "saveReversed", "wholeDocument"]);
  assert.deepEqual(usagesOf("revisedModel"), ["reviseDocument"]);
  assert.deepEqual(
    data.graphLayouts["behavior:operation:grouped"]!.roots.find(({ id }) => id === "group:no-model")!
      .children.map(({ id }) => data.N[id]!.name)
      .sort(),
    ["incomplete", "lookalikeUnion", "unevenRows"],
  );
});

const primitives = `import { error, failure, model, operation, reader, success, unchanged } from "@openknot-ts/behavior";
import { command, writer } from "@openknot-ts/flow";
import { defineApplication, runApplication } from "@openknot-ts/wire";

type AccountState = { readonly id: string; readonly balance: number };
type Page = { readonly limit: number };

const Schema = {
  "~standard": { version: 1, vendor: "test", validate: (value: unknown) => ({ value: value as AccountState }) },
} as const;

const Account = model<{ readonly id: string; readonly balance: number }>()({
  invariants: (state: Readonly<AccountState>) => success(undefined),
  mutations: {
    open: (input: AccountState) => success(input),
    close(input: AccountState) {
      return success(input);
    },
  },
  queries: { isEmpty: (state: AccountState) => state.balance === 0 },
});
const Checked = model({
  invariants: Schema,
  mutations: { rename: (input: AccountState) => success(input) },
});
const Queried = model<AccountState>()({ queries: { isEmpty: (state: AccountState) => state.balance === 0 } });
declare const computed: string;
const Dynamic = model<AccountState>()({ mutations: { [computed]: (input: AccountState) => success(input) } });
declare const extra: Record<string, (input: AccountState) => ReturnType<typeof success>>;
const Spread = model<AccountState>()({
  mutations: { ...extra, rename: (input: AccountState) => success(input) },
  queries: { isEmpty: (state: AccountState) => state.balance === 0 },
});

export const accounting = operation<AccountState, AccountState>()({
  run: (input) => {
    Account.open(input);
    Checked.rename(input);
    Queried.isEmpty;
    Dynamic.run;
    Spread.rename(input);
    Guarded.deposit(input);
    return success({ output: unchanged(input) });
  },
});

const Insufficient = error(
  "Insufficient",
  (needed: number, available: number) => ({ message: "not enough", needed, available }),
  { expected: true },
);
const Locked = error("Locked");

// A mutation fails with the errors that its result says, as an operation does; one that cannot fail, and a query, say none.
const Guarded = model<AccountState>()({
  mutations: {
    withdraw: (input: AccountState) => (input.balance < 1 ? failure(Insufficient(1, input.balance)) : success(input)),
    deposit: (input: AccountState) => success(input),
  },
  queries: { safe: (state: AccountState) => state.balance > 0 },
});

export const withdrawing = operation<{ readonly locked: boolean }, AccountState>()({
  run: (input) => {
    if (input.locked) {
      throw Locked();
    }
    return failure(Insufficient(1, 0));
  },
});

const findAccounts = reader<(account: AccountState, page: Page) => Promise<string>>();
const countAccounts = reader<() => number>();
const overloaded = reader<{ (value: string): string; (value: number): number }>();
const saveAccount = writer<(account: AccountState) => Promise<void>>();
const accountWriter = writer(Account);

export const closing = command<string, string>()({
  requirements: { findAccounts, countAccounts, overloaded, saveAccount, accountWriter },
  run: () => {
    throw Locked();
  },
});

runApplication(defineApplication({ inputs: [accounting, withdrawing, closing] }));
`;

/** The entries of a section of a node, none when it has no such section. */
const entriesOf = (node: GraphNode, section: string) =>
  node.sections?.find(({ name }) => name === section)?.entries ?? [];

test("exposures show the successful output of their final view, handler, reader or run", async (t) => {
  const { node, graph } = await graphOf(
    t,
    `import { error, failure, reader, success } from "@openknot-ts/behavior";
import { command, expose, query } from "@openknot-ts/flow";
import { defineApplication, runApplication } from "@openknot-ts/wire";
interface Team { id: string }
const denied = error("Denied");
const create = command<string, Team>()({ run: async (id) => id ? success<Team>({id}) : failure(denied()) });
const list = query<Team, readonly Team[]>()({ run: team => success<readonly Team[]>([team]) });
const item = expose({handler: create});
const viewed = expose({handler: create, view: list});
const feed = reader<() => Promise<AsyncIterable<Team>>>();
const stream = expose({handler: feed});
const direct = expose({run: async () => success<Team[]>([])});
const optional = expose({run: () => success<readonly Team[] | null>(null)});
const batches = expose({run: () => success((async function* () { yield [] as Team[]; })())});
const empty = expose({run: () => success()});
const rejected = expose({run: () => failure(denied())});
runApplication(defineApplication({inputs: [item, viewed, stream, direct, optional, batches, empty, rejected]}));`,
  );
  const data = blueprintData(graph, { kind: "app", name: "application", file: "main.ts", line: 1 });
  const output = (name: string) => data.N[`n${node(name).id}`]!.output;
  assert.equal(output("item"), "Team");
  assert.equal(output("viewed"), "Array[Team]");
  assert.equal(output("stream"), "Stream[Team]");
  assert.equal(output("direct"), "Array[Team]");
  assert.equal(output("optional"), "Array[Team] | null");
  assert.equal(output("batches"), "Stream[Array[Team]]");
  assert.equal(output("empty"), "void");
  assert.equal(output("rejected"), undefined);
  assert.equal(output("feed"), undefined);
});

test("an exposure lists the fields of its output under the name of their type", async (t) => {
  const { node, graph } = await graphOf(
    t,
    `import { success } from "@openknot-ts/behavior";
import { expose, query } from "@openknot-ts/flow";
import { defineApplication, runApplication } from "@openknot-ts/wire";
declare const brand: unique symbol;
type TeamId = string & { readonly [brand]: "TeamId" };
interface Place { readonly lat: number; readonly lng: number }
interface Base { readonly id: TeamId; readonly [brand]?: true }
interface Team extends Base {
  readonly place: Place;
  readonly members: readonly Place[];
  readonly image: string | null;
  readonly note?: string;
  readonly link?: string | null;
  readonly createdAt: Date;
}
interface Page<T> { readonly items: readonly T[]; readonly next: string | null }
type Shape = { kind: "circle"; radius: number } | { kind: "none" };
interface Tree { readonly children: readonly Tree[] }
const teams = query<string, readonly Team[]>()({ run: () => success<readonly Team[]>([]) });
const places = query<readonly Team[], readonly Place[]>()({ run: () => success<readonly Place[]>([]) });
const handled = expose({ handler: teams });
const viewed = expose({ handler: teams, view: places });
const paged = expose({ run: () => success<Page<Place>>({ items: [], next: null }) });
const optional = expose({ run: () => success<Place | null>(null) });
const shaped = expose({ run: () => success<Shape[]>([]) });
const inline = expose({ run: () => success({ ok: true as boolean }) });
const inlines = expose({ run: () => success([{ ok: true as boolean }]) });
const picked = expose({ run: () => success<Pick<Place, "lat">>({ lat: 1 }) });
const merged = expose({ run: () => success<Place & { label: string }>({ lat: 1, lng: 1, label: "" }) });
const tree = expose({ run: () => success<Tree>({ children: [] }) });
const text = expose({ run: () => success("text" as string) });
const texts = expose({ run: () => success<string[]>([]) });
const date = expose({ run: () => success(new Date()) });
const map = expose({ run: () => success(new Map<string, Place>()) });
const record = expose({ run: () => success<Record<string, Place>>({}) });
const nothing = expose({ run: () => success() });
runApplication(defineApplication({ inputs: [
  handled, viewed, paged, optional, shaped, inline, inlines, picked, merged, tree, text, texts, date, map, record, nothing,
] }));`,
  );
  const rows = (name: string) =>
    entriesOf(node(name), "output")[0]!.fields?.map(({ name, type, alternative }) =>
      [...(alternative ? ["or"] : []), ...(name ? [name] : []), type].join(" "),
    );
  const place = ["lat number", "lng number"];
  assert.deepEqual(rows("handled"), [
    "Array[Team]",
    "place Place",
    "members Array[Place]",
    "image string | null",
    "note? string",
    "link? string | null",
    "createdAt Date",
    "id TeamId",
  ]);
  assert.deepEqual(rows("viewed"), ["Array[Place]", ...place]);
  assert.deepEqual(rows("paged"), ["Page<Place>", "items Array[Place]", "next string | null"]);
  assert.deepEqual(rows("optional"), ["Place", ...place, "or null"]);
  assert.deepEqual(rows("shaped"), ["Array[Shape]", 'kind "circle"', "radius number", 'or kind "none"']);
  assert.deepEqual(rows("inline"), ["ok boolean"]);
  assert.deepEqual(rows("inlines"), ["Array[{…}]", "ok boolean"]);
  assert.deepEqual(rows("picked"), ['Pick<Place, "lat">', "lat number"]);
  assert.deepEqual(rows("merged"), [...place, "label string"]);
  assert.deepEqual(rows("tree"), ["Tree", "children Array[Tree]"]);
  for (const name of ["text", "texts", "date", "map", "record", "nothing"]) {
    assert.equal(rows(name), undefined, name);
  }
  const data = blueprintData(graph, { kind: "app", name: "application", file: "main.ts", line: 1 });
  const details = (name: string) => data.N[`metadata:n${node(name).id}`]!.details!;
  assert.deepEqual(
    details("viewed").map(({ label }) => label),
    ["Input", "Output"],
  );
  assert.deepEqual(details("viewed")[1]!.fields, entriesOf(node("viewed"), "output")[0]!.fields);
  assert.deepEqual(details("texts"), [{ label: "Output", value: "Array[string]" }]);
});

test("an operation preserves its full declared input and omits the field when there is no input", async (t) => {
  const input = `{
    readonly department: string;
    readonly organization: string;
    readonly category: string;
    readonly data: Record<string, unknown>;
    readonly templateId?: string;
  }`;
  const { node } = await graphOf(
    t,
    `import { operation, success, unchanged } from "@openknot-ts/behavior";
import { defineApplication, runApplication } from "@openknot-ts/wire";
const creating = operation<${input}, string>()({
  run: (input) => success({ output: unchanged(input.department) }),
});
const reading = operation({ run: () => success({ output: unchanged("read") }) });
runApplication(defineApplication({ inputs: [creating, reading] }));`,
  );
  assert.equal(entriesOf(node("creating"), "input")[0]?.value, input);
  assert.deepEqual(entriesOf(node("creating"), "input")[0]?.fields, [
    { name: "department", type: "string" },
    { name: "organization", type: "string" },
    { name: "category", type: "string" },
    { name: "data", type: "Record<string, unknown>" },
    { name: "templateId?", type: "string" },
  ]);
  assert.deepEqual(entriesOf(node("reading"), "input"), []);
});

test("inline fields in intersections keep their paths and named types", async (t) => {
  const { node } = await graphOf(
    t,
    `import { operation, success, unchanged } from "@openknot-ts/behavior";
import { defineApplication, runApplication } from "@openknot-ts/wire";
type Owner = {id:string};
const creating = operation<{ profile: Owner & { label?: string } } & Owner, string>()({
  run: (input) => success({ output: unchanged(input.id) }),
});
runApplication(defineApplication({ inputs: [creating] }));`,
  );
  assert.deepEqual(entriesOf(node("creating"), "input")[0]?.fields, [
    { name: "profile", type: "Owner" },
    { name: "profile.label?", type: "string" },
    { name: "", type: "Owner" },
  ]);
});

test("Readonly inline inputs and multiline unions normalize to readable field rows", async (t) => {
  const { node } = await graphOf(
    t,
    `import { operation, success, unchanged } from "@openknot-ts/behavior";
import { defineApplication, runApplication } from "@openknot-ts/wire";
const creating = operation<
  Readonly<{
    readonly title: string;
    readonly priority:
      | "low"
      | "high";
  }>,
  string
>()({
  run: (input) => success({ output: unchanged(input.title) }),
});
runApplication(defineApplication({ inputs: [creating] }));`,
  );
  assert.deepEqual(entriesOf(node("creating"), "input")[0]?.fields, [
    { name: "title", type: "string" },
    { name: "priority", type: '"low" | "high"' },
  ]);
});

test("model queries include imported functions and respect overrides across spreads", async (t) => {
  const { root, node } = await graphOf(
    t,
    `import { model, operation, success, unchanged } from "@openknot-ts/behavior";
import { defineApplication, runApplication } from "@openknot-ts/wire";
import * as queries from "./queries.ts";
const Direct = model<string>()({ queries });
const Combined = model<string>()({ queries: { ...queries, byId: (state: string) => state, lengthOf: (state: string) => state.length } });
export const reading = operation<string, string>()({
  run: (input) => {
    const Alias = Direct;
    Alias.byId(input);
    Direct.byId(input);
    Combined.lengthOf(input);
    return success({ output: unchanged(input) });
  },
});
runApplication(defineApplication({ inputs: [reading] }));`,
    {
      "queries.ts": `export interface Options { readonly limit: number }
export const limit = 10;
export function byId(state: string) { return state; }
export const isEmpty = (state: string) => state.length === 0;`,
    },
  );
  const uses = (model: string) => entriesOf(node(model), "queries").map(({ usedBy }) => usedBy ?? []);
  const reading = { id: node("reading").id };
  assert.deepEqual(uses("Direct"), [[reading], []]);
  assert.deepEqual(uses("Combined"), [[], [], [reading]]);
  const queriesOf = (name: string) => entriesOf(node(name), "queries").map(({ name, source }) => [name, source?.file]);
  const queries = join(root, "queries.ts");
  const main = join(root, "main.ts");
  assert.deepEqual(queriesOf("Direct"), [
    ["byId", queries],
    ["isEmpty", queries],
  ]);
  assert.deepEqual(queriesOf("Combined"), [
    ["byId", main],
    ["isEmpty", queries],
    ["lengthOf", main],
  ]);
});

test("model members link to calls in the same module and through a namespace import", async (t) => {
  const { node } = await graphOf(
    t,
    `import { model, operation, success, unchanged } from "@openknot-ts/behavior";
import { defineApplication, runApplication } from "@openknot-ts/wire";
import * as queries from "./queries.ts";
const Account = model<string>()({ queries });
function check(value:string){ return queries.valid(value); }
export const reading = operation<string,string>()({ run: input=>success({output: unchanged(Account.read(input))}) });
runApplication(defineApplication({ inputs: [reading] }));`,
    {
      "queries.ts": `export function valid(value:string){return value.length>0;}
export function read(value:string){return valid(value)?value:"empty";}`,
    },
  );
  const account = node("Account");
  const uses = entriesOf(account, "queries").find((entry) => entry.name === "valid")!.usedBy!;
  assert.ok(
    uses.some((use) => "id" in use && use.id === account.id && use.section === "queries" && use.name === "read"),
  );
  assert.ok(uses.some((use) => "source" in use && use.name === "check" && use.value.includes("queries.valid")));
  assert.equal(uses.length, 2);
});

test("shorthand model query functions track direct calls and internal member calls", async (t) => {
  const { node } = await graphOf(
    t,
    `import { model, operation, success, unchanged } from "@openknot-ts/behavior";
import { defineApplication, runApplication } from "@openknot-ts/wire";
const helper = (state: string) => state.trim();
const read = (state: string) => helper(state);
const Account = model<string>()({ queries: { helper, read } });
export const reading = operation<string, string>()({
  run: (input) => success({ output: unchanged(Account.read(input)) }),
});
runApplication(defineApplication({ inputs: [reading] }));`,
  );
  const account = node("Account");
  const helperUses = entriesOf(account, "queries").find((entry) => entry.name === "helper")!.usedBy!;
  assert.ok(
    helperUses.some((use) => "id" in use && use.id === account.id && use.section === "queries" && use.name === "read"),
  );
});

test("a model says the names of its mutations and of its queries apart, and its state and invariants", async (t) => {
  const { root, node } = await graphOf(t, primitives);
  const lineOf = (text: string) => primitives.split("\n").findIndex((line) => line.includes(text)) + 1;

  const account = node("Account");
  assert.deepEqual(
    entriesOf(account, "mutations").map(({ name, value }) => [name, value]),
    // What a mutation says is the declaration of it, as the member is written.
    [
      ["open", "open: (input: AccountState) => success(input)"],
      ["close", "close(input: AccountState) {\n      return success(input);\n    }"],
    ],
  );
  assert.deepEqual(
    entriesOf(account, "mutations").map(({ source }) => [source?.file, source?.line]),
    [
      [join(root, "main.ts"), lineOf("open: (input")],
      [join(root, "main.ts"), lineOf("close(input")],
    ],
  );
  assert.deepEqual(
    entriesOf(account, "queries").map(({ name }) => name),
    ["isEmpty"],
  );
  assert.deepEqual(
    entriesOf(account, "state").map(({ value }) => value),
    ["{ readonly id: string; readonly balance: number }"],
  );
  assert.deepEqual(
    entriesOf(account, "invariants").map(({ value }) => value),
    ["function"],
  );
});

test("a mutation says the errors that its outcome can fail with, as the nodes of their definitions, and the others say none", async (t) => {
  const { node } = await graphOf(t, primitives);
  const errors = (model: string, section: string) =>
    entriesOf(node(model), section).map(({ name, errors }) => [name, errors ?? []]);

  assert.deepEqual(errors("Guarded", "mutations"), [
    ["withdraw", [node("Insufficient").id]],
    ["deposit", []],
  ]);
  assert.deepEqual(errors("Guarded", "queries"), [["safe", []]]);
  // A model whose mutations cannot fail says none.
  assert.deepEqual(errors("Account", "mutations"), [
    ["open", []],
    ["close", []],
  ]);
  // The error is a node of the graph, as one that an operation raises is: it has its own knot.
  assert.equal(node("Insufficient").kind, "error");
});

test("a model of a schema says its invariants are one and has no state of its own, and one without mutations has none", async (t) => {
  const { node } = await graphOf(t, primitives);

  const checked = node("Checked");
  assert.equal(entriesOf(checked, "invariants")[0]?.name, "Schema");
  assert.deepEqual(
    entriesOf(checked, "invariants").map(({ value }) => value),
    ["schema"],
  );
  assert.deepEqual(entriesOf(checked, "state"), []);
  assert.deepEqual(
    entriesOf(checked, "mutations").map(({ name }) => name),
    ["rename"],
  );
  // What it does not declare is no section.
  const queried = node("Queried");
  assert.deepEqual(entriesOf(queried, "mutations"), []);
  assert.deepEqual(entriesOf(queried, "invariants"), []);
  assert.ok(!queried.sections?.some(({ name }) => name === "mutations"));
  assert.deepEqual(
    entriesOf(queried, "queries").map(({ name }) => name),
    ["isEmpty"],
  );
});

test("mutations that the source does not name are not recorded, and not as the text of what declares them", async (t) => {
  const { node } = await graphOf(t, primitives);

  assert.deepEqual(entriesOf(node("Dynamic"), "mutations"), []);
  // A map that has a spread that the source does not resolve is not enumerated: the names after it are not recorded either, and the
  // queries, which are a map of their own and are resolved, are.
  assert.deepEqual(entriesOf(node("Spread"), "mutations"), []);
  assert.deepEqual(
    entriesOf(node("Spread"), "queries").map(({ name }) => name),
    ["isEmpty"],
  );
  assert.ok(!node("Dynamic").sections?.some(({ entries }) => entries.some(({ value }) => value?.includes("computed"))));
});

test("a reader and a writer of a function say what it takes and what it returns, when it is one function", async (t) => {
  const { node } = await graphOf(t, primitives);
  const contract = (name: string) => [
    entriesOf(node(name), "input").map(({ value }) => value),
    entriesOf(node(name), "output").map(({ value }) => value),
  ];

  assert.deepEqual(contract("findAccounts"), [["account: AccountState, page: Page"], ["Promise<string>"]]);
  assert.deepEqual(contract("saveAccount"), [["account: AccountState"], ["Promise<void>"]]);
  // A function without parameters has no input; one of several signatures has no contract.
  assert.deepEqual(contract("countAccounts"), [[], ["number"]]);
  assert.deepEqual(contract("overloaded"), [[], []]);
  // A writer of a model has the contract of its model, which is not a function.
  assert.deepEqual(contract("accountWriter"), [[], []]);
});

test("an operation of a generic factory has the model that the factory is given for its outcome, though its run calls none", async (t) => {
  const { graph, node } = await graphOf(
    t,
    `import { deleted, model, operation, success } from "@openknot-ts/behavior";
import type { Outcome } from "@openknot-ts/behavior";
import { defineApplication, runApplication } from "@openknot-ts/wire";
interface Entity<Id extends string> { readonly id: Id }
interface EntityModel<State> { readonly create: (state: State) => Outcome<State, never> }
interface Auditing<State> { readonly stamp: (state: State) => Outcome<State, never> }
const Role = model<Entity<string> & { readonly name: string }>()({
  mutations: { create: (state: Entity<string> & { readonly name: string }) => success(state) },
});
const Audit = model<{ readonly at: number }>()({ mutations: { stamp: (state: { readonly at: number }) => success(state) } });
function operations<Extra extends object>() {
  return function build<Id extends string>(Model: EntityModel<Entity<Id> & Extra>, Log: Auditing<{ readonly at: number }>) {
    type State = Entity<Id> & Extra;
    const remove = operation<{ readonly state: State }, State>()({
      run: ({ state }) => success({ output: deleted(state) }),
    });
    return { remove };
  };
}
const { remove } = operations<{ readonly name: string }>()(Role, Audit);
runApplication(defineApplication({ inputs: [remove] }));`,
  );
  const [remove] = graph.definitions.filter(({ kind }) => kind === "operation");
  assert.deepEqual(
    remove?.models?.map(({ id }) => id),
    [node("Role").id],
  );
});

test("an error that a run throws is told apart from one that it fails with", async (t) => {
  const { node } = await graphOf(t, primitives);
  const names = (owner: string, section: string) => entriesOf(node(owner), section).map(({ id }) => id);

  // An operation fails with an error as its result says, and throws the one that no result says.
  assert.deepEqual(names("withdrawing", "errors"), [node("Insufficient").id]);
  assert.deepEqual(names("withdrawing", "throws"), [node("Locked").id]);
  assert.deepEqual(
    node("withdrawing").raises?.map(({ type }) => type),
    ["Insufficient"],
  );
  // A command that only throws is the place that its error is thrown at, and no outcome of it.
  assert.deepEqual(names("closing", "throws"), [node("Locked").id]);
  assert.deepEqual(names("closing", "errors"), []);
});

test("operations built by one factory use only the members of the model passed to each call", async (t) => {
  const { graph, node } = await graphOf(
    t,
    `import { model, operation, success, unchanged } from "@openknot-ts/behavior";
import { defineApplication, runApplication } from "@openknot-ts/wire";
const First = model<string>()({ queries: { read: (s: string) => s }, mutations: { save: (s: string) => success(s) } });
const Second = model<string>()({ queries: { read: (s: string) => s }, mutations: { save: (s: string) => success(s) } });
function operations() {
  function build(Entity: typeof First) {
    type State = string;
    interface Input { value: State }
    const change = operation<Input, State>()({
      run: ({ value }) => {
        Entity.save(value);
        return success({ output: unchanged(Entity.read(value)) });
      },
    });
    return { change };
  }
  return build;
}
const { change: one } = operations()(First);
const { change: two } = operations()(Second);
runApplication(defineApplication({ inputs: [one, two] }));`,
  );
  assert.deepEqual(graph.problems, []);
  const operations = graph.definitions.filter(({ kind }) => kind === "operation");
  assert.equal(operations.length, 2);
  for (const name of ["First", "Second"]) {
    const model = node(name);
    const operation = operations.find((op) => op.models?.[0]?.id === model.id);
    assert.ok(operation);
    assert.deepEqual(
      operation.models?.map((m) => m.name),
      [name],
    );
    for (const section of ["queries", "mutations"]) {
      assert.deepEqual(entriesOf(model, section)[0]?.usedBy, [{ id: operation.id }]);
    }
  }
});

test("renamed model members link calls to their original functions", async (t) => {
  const { node } = await graphOf(
    t,
    `import { model, operation, success, unchanged } from "@openknot-ts/behavior";
import { defineApplication, runApplication } from "@openknot-ts/wire";
import * as helpers from "./helpers.ts";
const saveState = (s: string) => success(s);
const Account = model<string>()({ queries: { read: helpers.lookup }, mutations: { save: saveState } });
const update = operation<string, string>()({
  run: input => {
    saveState(input);
    return success({ output: unchanged(helpers.lookup(input)) });
  },
});
runApplication(defineApplication({ inputs: [update] }));`,
    {
      "helpers.ts": "export function lookup(value: string) { return value; }",
    },
  );
  for (const section of ["queries", "mutations"]) {
    assert.deepEqual(entriesOf(node("Account"), section)[0]?.usedBy, [{ id: node("update").id }]);
  }
});

test("model member aliases identify their callers and keep factory instances separate", async (t) => {
  const { node, graph } = await graphOf(
    t,
    `import { model, operation, success, unchanged } from "@openknot-ts/behavior";
import { defineApplication, runApplication } from "@openknot-ts/wire";
const First = model<string>()({ queries: { read: (s: string) => s }, mutations: { save: (s: string) => success(s) } });
const Second = model<string>()({ queries: { read: (s: string) => s }, mutations: { save: (s: string) => success(s) } });
const { read: lookup } = First;
const saveFirst = (First.save as typeof First.save);
const direct = operation<string, number>()({ run: input => {
  saveFirst(input);
  return success({ output: unchanged(lookup(input).length) });
} });
function make(Entity: typeof First) {
  const Alias = Entity;
  const { save: write } = Alias;
  return operation<string, number>()({ run: input => {
    write(input);
    return success({ output: unchanged(Alias.read(input).length) });
  } });
}
const one = make(First);
const two = make(Second);
const ambiguous = operation<string, string>()({ run: input => success({ output: unchanged(input) }) });
runApplication(defineApplication({ inputs: [direct, one, two, ambiguous] }));`,
  );
  assert.deepEqual(graph.problems, []);
  for (const [operation, model] of [
    ["direct", "First"],
    ["one", "First"],
    ["two", "Second"],
  ] as const) {
    assert.deepEqual(
      node(operation).models?.map((m) => m.id),
      [node(model).id],
    );
  }
  for (const [model, op] of [
    ["First", "one"],
    ["Second", "two"],
  ] as const) {
    const expected = [...(model === "First" ? [{ id: node("direct").id }] : []), { id: node(op).id }];
    for (const section of ["queries", "mutations"]) {
      assert.deepEqual(entriesOf(node(model), section)[0]?.usedBy, expected);
    }
  }
  assert.deepEqual(node("ambiguous").models ?? [], []);
  const data = blueprintData(graph, { kind: "app", name: "app", file: "main.ts", line: 1 });
  const grouped = data.graphLayouts["behavior:operation:grouped"]!.roots;
  assert.deepEqual(
    grouped
      .filter((group) => group.children.some((child) => data.N[child.id]!.name === "ambiguous"))
      .map((group) => group.id),
    ["group:no-model"],
  );
});

test("discriminated operation inputs keep alternatives separate and field unions intact", async (t) => {
  const { node } = await graphOf(
    t,
    `import { operation, success, unchanged } from "@openknot-ts/behavior";
import { defineApplication, runApplication } from "@openknot-ts/wire";
const edit = operation<{ kind: "set"; value: string | number } | Readonly<{ kind: "reset"; force?: boolean }>, string>()({
  run: input => success({ output: unchanged(input.kind) }),
});
runApplication(defineApplication({ inputs: [edit] }));`,
  );
  assert.deepEqual(entriesOf(node("edit"), "input")[0]?.fields, [
    { name: "kind", type: '"set"' },
    { name: "value", type: "string | number" },
    { name: "kind", type: '"reset"', alternative: true },
    { name: "force?", type: "boolean" },
  ]);
});

test("an operation changes state when a change that its run returns can be other than unchanged, alone or in a list", async (t) => {
  const root = await temporaryWorkspace(t, "studio-changes-");
  await writeFile(
    join(root, "main.ts"),
    `import { created, deleted, error, failure, operation, success, unchanged, updated } from "@openknot-ts/behavior";
import { defineApplication, runApplication } from "@openknot-ts/wire";
type State = { readonly id: string };
const Denied = error("Denied");
export const creating = operation<State, State>()({ run: (input) => success({ output: created(input) }) });
export const updating = operation<State, State>()({
  run: (input) => (input.id ? success({ output: updated(input) }) : success({ output: unchanged(input) })),
});
export const deleting = operation<State, State>()({
  run(input) {
    const output = input.id ? deleted(input) : unchanged(input);
    return success({ output });
  },
});
export const merging = operation<State, State>()({
  run: (input) => success({ output: [updated(input), deleted(input)] }),
});
export const checking = operation<State, State>()({
  run: (input) => (input.id ? success({ output: unchanged(input) }) : failure(Denied())),
});
export const listing = operation<State, State>()({ run: (input) => success({ output: [unchanged(input)] }) });
export const nothing = operation<State, State>()({ run: () => success({ output: [] }) });
runApplication(
  defineApplication({ inputs: [creating, updating, deleting, merging, checking, listing, nothing] }),
);
`,
  );
  const { structuredContent } = await applicationGraph(root);
  assert.ok("descriptionGraph" in structuredContent);
  const graph = structuredContent.descriptionGraph as Graph;
  const operations = graph.definitions.filter(({ kind }) => kind === "operation");

  assert.equal(operations.length, 7);
  assert.deepEqual(
    operations
      .filter(({ changes }) => changes)
      .map(({ names }) => names[0])
      .sort(),
    ["creating", "deleting", "merging", "updating"],
  );
});
