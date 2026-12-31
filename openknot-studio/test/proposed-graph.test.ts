import { nodeName } from "../src/graph.ts";
import type { Graph, GraphNode } from "../src/graph.ts";
import type { PlanKnot } from "../src/plan-knot.ts";
import { planContext } from "../src/plan.ts";
import { blueprintData, proposedGraph, settled } from "../src/ui/blueprint-data.ts";
import { applicationGraph, flowGraph } from "./fixtures/containers.ts";
import { packageManifest, temporaryWorkspace } from "./fixtures/workspace.ts";
import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { describe, test } from "node:test";
import type { TestContext } from "node:test";

const entry = { kind: "app", name: "application", file: "main.ts", line: 1 };

/** A Flow with every kind of relation that a node can have, and an application that runs it with a plug. */
const files = {
  "packages/flow/package.json": packageManifest({ name: "@acme/flow", type: "module" }),
  "packages/flow/src/index.ts": `import { created, error, failure, model, operation, reader, success } from "@openknot-ts/behavior";
import { command, expose, guard, hook, listener, publisher, query, scheduler, topic, unitOfWork, writer } from "@openknot-ts/flow";
import { provideFlow } from "@openknot-ts/flow/wire";
type Opened = { readonly type: "Opened" };
const Gone = error("Gone", (id: string) => ({ message: "gone", id, reason: "gone" }), { expected: true });
const Account = model<{ readonly id: string }>()({
  mutations: { open: (input: { id: string }) => success(input) },
  queries: { byId: (input: { id: string }) => input.id },
});
export const opening = operation<string, string, Opened>()({
  run: (input) => {
    const account = Account.open({ id: input });
    return account.isError ? failure(Gone(input)) : success({ output: created(input), events: [{ type: "Opened" } as const] });
  },
});
export const store = writer<(id: string) => Promise<void>>()();
export const find = reader<(id: string) => Promise<string>>()();
export const events = publisher<Opened>();
const audit = hook<{ status: string }>()({ run: () => success() });
const database = unitOfWork({ hooks: { beforeCommit: [audit] } });
const open = command<string, string>()({ unitOfWork: database, requirements: { opening, store, events, find }, run: async (input) => success(input) });
const first = guard()({ requirements: { find }, run: () => failure(Gone("denied")) });
const second = guard()({ run: () => success() });
const view = query<string, string>()({ requirements: { find }, run: (input) => success(input) });
export const openEp = expose({ handler: open, view, guards: { first, second } });
// The handlers of these have no name of their own.
export const readEp = expose({ guards: { first }, handler: query<string, string>()({ requirements: { find }, run: async (input) => success(input) }) });
export const listEp = expose({ handler: query<string, string>()({ run: async (input) => success(input) }) });
export const updates = topic<string, string>()({ guards: { first } });
export const onOpened = listener<Opened>()({ requirements: { updates }, run: async () => success(undefined) });
export const tick = scheduler({ schedule: { every: { minutes: 5 } }, handler: command<void, string>()({ run: () => success("tick") }) });
const group = expose.compose({ openEp, readEp });
export const accountFlow = provideFlow([group, listEp, updates, onOpened, tick]);
// Nothing wires the exposure, nor the guard that it alone has.
const spareGuard = guard()({ run: () => success() });
export const spareEp = expose({ handler: view, guards: { spareGuard } });`,
  "packages/direct/package.json": packageManifest({ name: "@acme/direct", type: "module" }),
  "packages/direct/src/main.ts": `import { defineApplication, runApplication } from "@openknot-ts/wire";
import { command, expose } from "@openknot-ts/flow";
const handler = command()({ run() { return 1; } });
const one = expose({ handler });
const two = expose({ handler });
const three = expose({ handler });
const group = expose.compose({ one, two });
runApplication(defineApplication({ inputs: [group, three] }));`,
  "packages/app/package.json": packageManifest({ name: "@acme/app", type: "module" }),
  "packages/app/src/main.ts": `import { defineApplication, plug, providePlugs, runApplication } from "@openknot-ts/wire";
import { accountFlow, events, find, store } from "../../flow/src/index.ts";
const eventsPlug = plug({ port: events, bind: () => () => {} });
const storePlug = plug({ port: store, bind: () => async () => {} });
const findPlug = plug({ port: find, bind: () => async (id: string) => id });
runApplication(defineApplication({ modules: [accountFlow, providePlugs([eventsPlug, storePlug, findPlug])] }));`,
};

/** The node of a graph that has a name. */
const named = (graph: Graph, name: string): GraphNode => {
  const found = nodesOf(graph).find((node) => nodeName(node) === name);
  assert.ok(found, `the graph has ${name}`);
  return found;
};
const nodesOf = (graph: Graph) => [...graph.definitions, ...(graph.app ? [graph.app] : [])];

/** The knots of a plan that says of each node of the graph what the planner is told of it, and changes nothing. */
function asItIs(graph: Graph): PlanKnot[] {
  const { identityOf, linkIndex } = planContext(graph);
  return nodesOf(graph).map((node) => ({
    status: "modify",
    kind: node.kind,
    name: node.names[0] ?? "",
    identity: identityOf(node),
    description: "",
    links: linkIndex
      .filter((link) => identityOf(link.node) === identityOf(node))
      .map(({ relation, target }) => ({ rel: relation, to: identityOf(target) })),
  }));
}

function assertUnchanged(graph: Graph) {
  const { graph: proposed, removed } = proposedGraph(graph, asItIs(graph));
  assert.deepEqual(removed, []);
  assert.deepEqual(blueprintData(proposed, entry), blueprintData(graph, entry));
}

/** The knot that the plan has of a node, with its links as `change` leaves them. */
function modified(graph: Graph, node: GraphNode, change: (links: PlanKnot["links"]) => PlanKnot["links"]): PlanKnot {
  const knot = asItIs(graph)[nodesOf(graph).indexOf(node)]!;
  return { ...knot, links: change(knot.links) };
}

const namesOf = (graph: Graph, ids: number[] = []) =>
  ids.map((id) => nodeName(graph.definitions.find((node) => node.id === id)!));

describe("a Plan changes the graph by what it says, and by nothing else", () => {
  // The workspace is read once, by the first test that needs it.
  let loaded: Promise<{ graphs: Graph[]; direct: Graph }> | undefined;
  const load = (t: TestContext) =>
    (loaded ??= (async () => {
      const root = await temporaryWorkspace(t, "studio-proposed-graph-");
      for (const [file, text] of Object.entries(files)) {
        await mkdir(dirname(join(root, file)), { recursive: true });
        await writeFile(join(root, file), text);
      }
      const { applications } = (await applicationGraph(root)).structuredContent;
      const read = async (name: string) => {
        const flow = await flowGraph(root, applications.find((target) => target.name === name)!.id);
        assert.equal(flow.containers.length, 1);
        return { flow, app: flow.containers[0]!.graph };
      };
      const [account, direct] = [await read("flow"), await read("direct")];
      return { graphs: [account.flow, account.app, direct.flow, direct.app], direct: direct.app };
    })());

  test("a Plan that says of each knot what it has already leaves a Flow and its applications as they are", async (t) => {
    const { graphs } = await load(t);
    const kinds = new Set(graphs.flatMap(nodesOf).map(({ kind }) => kind));
    for (const kind of [
      "expose",
      "guard",
      "query",
      "topic",
      "unit-of-work",
      "flow-hook",
      "operation",
      "model",
      "composition",
      "plug",
      "app",
    ]) {
      assert.ok(kinds.has(kind), `the workspace has a ${kind}`);
    }
    for (const graph of graphs) {
      assertUnchanged(graph);
    }
  });

  test("the input that a Plan takes out of an application is gone, with the members of a composition", async (t) => {
    const { direct } = await load(t);
    assert.deepEqual(namesOf(direct, direct.inputs), ["one", "two", "three"]);
    const { identityOf } = planContext(direct);
    const inputsWithout = (name: string) => {
      const left = identityOf(named(direct, name));
      const knot = modified(direct, direct.app!, (links) => links.filter(({ to }) => to !== left));
      const { graph, removed } = proposedGraph(direct, [knot]);
      assert.deepEqual(
        removed.map(({ relation, name: gone }) => [relation, gone]),
        [["inputs", name]],
      );
      return namesOf(graph, graph.inputs);
    };
    assert.deepEqual(inputsWithout("three"), ["one", "two"]);
    assert.deepEqual(inputsWithout("group"), ["three"]);
  });

  test("the input that a Plan gives an application comes after those that it has", async (t) => {
    const { direct } = await load(t);
    const added: PlanKnot = {
      status: "new",
      kind: "expose",
      name: "four",
      description: "",
      links: [{ rel: "handler", to: planContext(direct).identityOf(named(direct, "handler")) }],
    };
    const knot = modified(direct, direct.app!, (links) => [{ rel: "inputs", to: "four" }, ...links]);
    const { graph, removed } = proposedGraph(direct, [added, knot]);
    assert.deepEqual(namesOf(graph, graph.inputs), ["one", "two", "three", "four"]);
    assert.deepEqual(removed, []);
  });

  test("what nothing wires is wired with all that it leads to, when the Plan gives it to a knot that is", () => {
    const node = (id: number, kind: string, name: string, extra: Partial<GraphNode> = {}): GraphNode => ({
      id,
      kind,
      names: [name],
      binding: "unknown",
      lifetime: "unknown",
      dependencies: [],
      references: [],
      decorations: [],
      location: { file: `/work/${name}.ts`, line: id, uri: `file:///work/${name}.ts#L${id}`, declaration: name },
      ...extra,
    });
    const graph: Graph = {
      root: "/work",
      problems: [],
      definitions: [
        node(1, "command", "open"),
        node(2, "expose", "api", { sections: [{ name: "handler", entries: [{ name: "open", id: 1 }] }] }),
        node(3, "reader", "find"),
        node(4, "guard", "access", { sections: [{ name: "requirements", entries: [{ name: "find", id: 3 }] }] }),
        node(5, "guard", "other"),
      ],
      unused: [3, 4, 5],
    };
    const access = planContext(graph).identityOf(named(graph, "access"));
    const guarded = modified(graph, named(graph, "api"), (links) => [...links, { rel: "guards", to: access }]);
    const { graph: proposed, removed } = proposedGraph(graph, [guarded]);
    assert.deepEqual(namesOf(proposed, proposed.unused), ["other"]);
    assert.deepEqual(removed, []);
  });

  test("what the code got or lost since the Plan was decided is no change of the Plan", () => {
    const reader = (id: number, name: string): GraphNode => ({
      id,
      kind: "reader",
      names: [name],
      binding: "unknown",
      lifetime: "unknown",
      dependencies: [],
      references: [],
      decorations: [],
      location: { file: "/work/look.ts", line: id, uri: "", declaration: name },
    });
    const requiring = (...ids: number[]): Graph => ({
      root: "/work",
      problems: [],
      definitions: [
        reader(1, "find"),
        reader(2, "list"),
        reader(3, "count"),
        reader(4, "check"),
        {
          ...reader(5, "look"),
          kind: "query",
          sections: [{ name: "requirements", entries: ids.map((id) => ({ name: `r${id}`, id })) }],
        },
      ],
    });
    const before = requiring(1, 2);
    const { identityOf } = planContext(before);
    const link = (id: number) => ({ rel: "requirements", to: identityOf(before.definitions[id - 1]!) });
    // The Plan takes `find` away and adds `check`, and the code has `count` in place of `list` by now.
    const knot = modified(before, before.definitions[4]!, () => [link(2), link(4)]);
    const { graph, removed } = proposedGraph(requiring(1, 3), [knot], { [knot.identity!]: [link(1), link(2)] });
    assert.deepEqual(
      named(graph, "look").sections!.flatMap(({ entries }) => entries.map(({ id }) => id)),
      [3, 4],
    );
    assert.deepEqual(
      removed.map(({ name }) => name),
      ["find"],
    );
  });

  test("the nodes that are one subject lose together what the Plan leaves out, and each keeps the rest of its own", () => {
    const twin = (id: number, requires: number[]): GraphNode => ({
      id,
      kind: "query",
      names: ["look"],
      binding: "unknown",
      lifetime: "unknown",
      dependencies: [],
      references: [],
      decorations: [],
      sections: [{ name: "requirements", entries: requires.map((to) => ({ name: `r${to}`, id: to })) }],
      location: { file: "/work/look.ts", line: 1, uri: "file:///work/look.ts#L1", declaration: "look" },
    });
    const reader = (id: number, name: string): GraphNode => ({
      ...twin(id, []),
      kind: "reader",
      names: [name],
      location: { file: `/work/${name}.ts`, line: 1, uri: `file:///work/${name}.ts#L1`, declaration: name },
    });
    const graph: Graph = {
      root: "/work",
      problems: [],
      definitions: [reader(1, "find"), reader(2, "list"), reader(3, "count"), twin(4, [1, 2]), twin(5, [1, 3])],
    };
    const { identityOf } = planContext(graph);
    assert.equal(identityOf(graph.definitions[3]!), identityOf(graph.definitions[4]!));
    assertUnchanged(graph);
    const find = identityOf(graph.definitions[0]!);
    const knot = modified(graph, graph.definitions[3]!, (links) => links.filter(({ to }) => to !== find));
    const { graph: proposed, removed } = proposedGraph(graph, [knot]);
    const required = (id: number) =>
      proposed.definitions
        .find((node) => node.id === id)!
        .sections!.flatMap(({ entries }) => entries.map((entry) => entry.id));
    assert.deepEqual([required(4), required(5)], [[2], [3]]);
    assert.deepEqual(
      removed.map(({ from, name }) => [from, name]),
      [
        [4, "find"],
        [5, "find"],
      ],
    );
  });
});

describe("a Plan that is being implemented is of the code as far as the code has it", () => {
  const node = (id: number, kind: string, name: string, file = "app.ts"): GraphNode => ({
    id,
    kind,
    names: [name],
    binding: "unknown",
    lifetime: "unknown",
    dependencies: [],
    references: [],
    decorations: [],
    location: { file: `/${file}`, line: id, uri: `file:///${file}#L${id}`, declaration: name },
  });
  const graphOf = (...definitions: GraphNode[]): Graph => ({ root: "/", definitions, problems: [] });
  const identityIn = (graph: Graph, name: string) =>
    [...planContext(graph).byIdentity].find(([, found]) => nodeName(found) === name)![0];
  const added = (name: string, links: PlanKnot["links"] = []): PlanKnot => ({
    status: "new",
    kind: "command",
    name,
    description: "d",
    links,
  });

  test("a knot that the code has already is of its node, and the links to it follow", () => {
    const code = graphOf(node(1, "command", "save"));
    const save = identityIn(code, "save");
    const [saved, sent] = settled(code, [added("save"), added("send", [{ rel: "operations", to: "save" }])]);
    assert.equal(saved!.identity, save);
    assert.equal(sent!.identity, undefined);
    assert.deepEqual(sent!.links, [{ rel: "operations", to: save }]);
    // The knot that is written is drawn once, as the code has it, and the other as the plan says it.
    const { graph } = proposedGraph(code, settled(code, [added("save"), added("send")]));
    assert.deepEqual(graph.definitions.map(nodeName).sort(), ["save", "send"]);
  });

  test("a knot that is renamed is found by its new name, once the old one is gone", () => {
    const before = graphOf(node(1, "command", "save"));
    const knot: PlanKnot = {
      ...added("save"),
      status: "modify",
      identity: identityIn(before, "save"),
      renamed: "store",
    };
    assert.equal(settled(before, [knot])[0]!.identity, knot.identity);
    const after = graphOf(node(1, "command", "store"));
    assert.equal(settled(after, [knot])[0]!.identity, identityIn(after, "store"));
  });

  test("a name that two nodes have tells nothing", () => {
    assert.equal(
      settled(graphOf(node(1, "command", "save"), node(2, "command", "save", "other.ts")), [added("save")])[0]!
        .identity,
      undefined,
    );
  });

  test("a knot that the plan adds has what it takes and gives on the graph", () => {
    const { graph } = proposedGraph(graphOf(node(1, "command", "save")), [
      { ...added("send"), contract: { input: "Message", output: "void" } },
    ]);
    const sent = graph.definitions.find((found) => nodeName(found) === "send")!;
    assert.deepEqual(
      sent.sections?.map(({ name, entries }) => [name, entries[0]?.value]),
      [
        ["input", "Message"],
        ["output", "void"],
      ],
    );
  });

  test("the fields of a type go with it when a plan gives a knot another", () => {
    const save: GraphNode = {
      ...node(1, "command", "save"),
      sections: [
        {
          name: "input",
          entries: [{ name: "input", value: "{ id: string }", fields: [{ name: "id", type: "string" }] }],
        },
      ],
    };
    const before = graphOf(save);
    const { graph } = proposedGraph(before, [
      { ...added("save"), status: "modify", identity: identityIn(before, "save"), contract: { input: "Message" } },
    ]);
    assert.deepEqual(graph.definitions[0]!.sections, [
      { name: "input", entries: [{ name: "input", value: "Message" }] },
    ]);
  });
});
