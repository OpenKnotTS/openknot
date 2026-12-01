import type { Graph, GraphNode } from "../src/graph.ts";
import { blueprintData } from "../src/ui/blueprint-data.ts";
import { categories, categoryKinds, categoryOf, defaultCategory, modeOf } from "../src/ui/categories.ts";
import assert from "node:assert/strict";
import { test } from "node:test";

const node = (id: number, kind: string, name: string, extra: Partial<GraphNode> = {}): GraphNode => ({
  id,
  kind,
  names: [name],
  binding: "unknown",
  lifetime: "unknown",
  dependencies: [],
  references: [],
  decorations: [],
  location: { file: `/work/src/${name}.ts`, line: id, uri: `file:///work/src/${name}.ts#L${id}` },
  ...extra,
});
const entry = { kind: "app", name: "application", file: "src/main.ts", line: 1 };
const at = (file: string, line: number) => ({ file: `/work/src/${file}.ts`, line });
const account = { name: "Account", id: 1, source: at("models", 1) };
const order = { name: "Order", id: 2 };
const closed = { type: "Closed", expected: true, id: 7, source: at("errors", 1) };
const frozen = { type: "Frozen", expected: false, source: at("errors", 2) };
const opened = { type: "AccountOpened", source: at("events", 3) };

// Two models, and three operations: one with a model, one with both, one with none. They share an event and two errors.
const graph: Graph = {
  root: "/work",
  problems: [],
  definitions: [
    node(1, "model", "Account"),
    node(2, "model", "Order"),
    node(3, "operation", "open", {
      models: [account],
      events: [opened],
      raises: [closed, frozen, { type: "Unknown" }],
    }),
    node(4, "operation", "transfer", {
      models: [account, order],
      events: [opened, { type: "Transferred" }],
      raises: [closed, frozen],
    }),
    node(5, "operation", "ping"),
    node(6, "expose", "api"),
    node(7, "error", "Closed", { expected: true }),
    node(8, "command", "transferCommand"),
    node(9, "plug", "db"),
    node(10, "resource", "pool"),
    node(11, "config", "env"),
    node(12, "query", "balance"),
  ],
};
type Layout = ReturnType<typeof blueprintData>["graphLayouts"][string]["roots"];
const shape = (roots: Layout) => roots.map(({ p: _p, ...ref }) => ref);
const publishes = (id: string) => ({ id, relation: "publishes", children: [] });
const raises = (id: string) => ({ id, relation: "raises", children: [] });

test("a kind of node is shown by the category of the package that declares it, and the Application is first shown", () => {
  assert.equal(defaultCategory, "application");
  assert.deepEqual(categories, ["container", "application", "flow", "behavior", "infrastructure"]);
  assert.deepEqual(
    [
      "app",
      "expose",
      "command",
      "query",
      "listener",
      "unit-of-work",
      "model",
      "operation",
      "event",
      "error",
      "plug",
    ].map(categoryOf),
    [
      "container",
      "flow",
      "flow",
      "flow",
      "flow",
      "flow",
      "behavior",
      "behavior",
      "behavior",
      "behavior",
      "infrastructure",
    ],
  );
  assert.deepEqual(["reader", "capability"].map(categoryOf), ["behavior", "behavior"]);
  assert.deepEqual(["resource", "config", "unit", "hook"].map(categoryOf), Array(4).fill("infrastructure"));
  assert.equal(categoryOf("unheard-of"), undefined);
  assert.deepEqual(categoryKinds("application"), []);
  assert.deepEqual(
    [modeOf("application"), modeOf("container"), modeOf("flow"), modeOf("flow", "command"), modeOf("behavior", null)],
    ["architecture", "container", "flow", "flow:command", "behavior"],
  );
});

test("the picker of a category lists the kinds that it has cards of, and the Container and the Application pick none", () => {
  const { pickers, graphLayouts } = blueprintData(graph, entry);
  const kinds = (category: keyof typeof pickers) => pickers[category].map(({ kind, label }) => [kind, label]);

  assert.deepEqual(pickers.container, []);
  assert.deepEqual(pickers.application, []);
  assert.deepEqual(kinds("flow"), [
    ["expose", "Exposure"],
    ["command", "Command"],
    ["query", "Query"],
  ]);
  assert.deepEqual(kinds("behavior"), [
    ["model", "Model"],
    ["operation", "Operation"],
    ["event", "Event"],
    ["error", "Error"],
  ]);
  assert.deepEqual(kinds("infrastructure"), [
    ["plug", "Plug"],
    ["resource", "Resource"],
    ["config", "Config"],
  ]);
  // The Application is the architecture itself, not a layer behind it.
  assert.equal(graphLayouts.application, undefined);
});

test("choosing a kind keeps the cards of that kind, and All keeps every card that a category has", () => {
  const { graphLayouts } = blueprintData(graph, entry);
  const roots = (mode: string) => graphLayouts[mode]!.roots.map(({ id }) => id);

  assert.deepEqual(
    Object.keys(graphLayouts).filter((mode) => mode.startsWith("flow")),
    ["flow", "flow:expose", "flow:command", "flow:query"],
  );
  assert.deepEqual(roots("flow"), ["n6", "n8", "n12"]);
  assert.deepEqual(roots("flow:expose"), ["n6"]);
  assert.deepEqual(roots("flow:command"), ["n8"]);
  assert.deepEqual(roots("flow:query"), ["n12"]);
  assert.deepEqual(roots("behavior"), ["n1", "n2", "group:no-model"]);
  assert.deepEqual(roots("behavior:model"), ["n1", "n2"]);
  assert.deepEqual(roots("behavior:operation"), ["n1", "n2", "group:no-model"]);
  assert.deepEqual(roots("behavior:event"), ["event:AccountOpened", "event:Transferred"]);
  assert.deepEqual(roots("behavior:error"), ["n7", "error:Frozen", "error:Unknown"]);
  assert.deepEqual(roots("infrastructure"), ["n9", "n10", "n11"]);
  assert.deepEqual(roots("infrastructure:resource"), ["n10"]);
  assert.deepEqual(
    [graphLayouts["flow:command"]!.title, graphLayouts["flow:command"]!.rootLabel, graphLayouts.flow!.title],
    ["Flow · Command", "FLOW · COMMAND", "Flow"],
  );
  assert.deepEqual(
    [graphLayouts["flow:command"]!.category, graphLayouts["flow:command"]!.kind, graphLayouts.flow!.kind],
    ["flow", "command", undefined],
  );
});

test("the Container shows the application, with the inputs and modules that it declares", () => {
  const app = node(20, "app", "application", {
    sections: [{ name: "inputs", entries: [{ name: "api", id: 6 }] }],
  });
  const { graphLayouts, N } = blueprintData({ ...graph, app }, entry);

  assert.deepEqual(shape(graphLayouts.container!.roots), [
    { id: "n20", children: [{ id: "n6", relation: "inputs", children: [] }] },
  ]);
  assert.equal(N.n20!.type, "App");
});

test("an operation says what it publishes, what it raises, and the model that it uses", () => {
  const { N } = blueprintData(graph, entry);

  assert.deepEqual(N.n3!.sections, [
    {
      title: "Publishes",
      groups: [{ rows: [{ text: "AccountOpened", detail: "src/events.ts:3", id: "event:AccountOpened" }] }],
    },
    {
      title: "Raises",
      groups: [
        { label: "Expected", rows: [{ text: "Closed", detail: "src/errors.ts:1", id: "n7" }] },
        { label: "Unexpected", rows: [{ text: "Frozen", detail: "src/errors.ts:2", id: "error:Frozen" }] },
        // The definition of an error that does not say, is not guessed to be either.
        { label: "Unclassified", rows: [{ text: "Unknown", id: "error:Unknown" }] },
      ],
    },
    { title: "Model", groups: [{ rows: [{ text: "Account", detail: "src/models.ts:1", id: "n1" }] }] },
  ]);
  assert.deepEqual(
    N.n4!.sections!.map(({ title, groups }) => [title, groups.map(({ rows }) => rows.map(({ text }) => text))]),
    [
      ["Publishes", [["AccountOpened", "Transferred"]]],
      ["Raises", [["Closed"], ["Frozen"]]],
      ["Model", [["Account", "Order"]]],
    ],
  );
  assert.equal(N.n5!.sections, undefined);
});

test("in Behavior, an operation is under its model, under each of its models, and under No model without one", () => {
  const { graphLayouts, N } = blueprintData(graph, entry);
  const open = {
    id: "n3",
    relation: "operation",
    children: [publishes("event:AccountOpened"), raises("n7"), raises("error:Frozen"), raises("error:Unknown")],
  };
  const transfer = {
    id: "n4",
    relation: "operation",
    children: [publishes("event:AccountOpened"), publishes("event:Transferred"), raises("n7"), raises("error:Frozen")],
  };

  assert.deepEqual(shape(graphLayouts.behavior!.roots), [
    { id: "n1", children: [open, transfer] },
    { id: "n2", children: [transfer] },
    { id: "group:no-model", children: [{ id: "n5", relation: "operation", children: [] }] },
  ]);
  assert.deepEqual(shape(graphLayouts["behavior:operation"]!.roots), shape(graphLayouts.behavior!.roots));
  assert.deepEqual([N["group:no-model"]!.name, N["group:no-model"]!.type], ["No model", "Group"]);
  // Without an operation that uses none, there is no group of them.
  assert.equal(
    blueprintData({ ...graph, definitions: graph.definitions.filter(({ id }) => id !== 5) }, entry).N["group:no-model"],
    undefined,
  );
});

test("an event or an error that several operations share is one card, below each of them", () => {
  const { graphLayouts, N } = blueprintData(graph, entry);
  const parents = new Map<string, Set<string>>();
  const visit = (refs: Layout, parent?: string): void => {
    for (const { id, children } of refs) {
      parents.set(id, (parents.get(id) ?? new Set()).add(parent ?? ""));
      visit(children as Layout, id);
    }
  };
  visit(graphLayouts.behavior!.roots);
  const cards = (type: string) => Object.values(N).flatMap((card) => (card.type === type ? [card.name] : []));

  assert.deepEqual(cards("Event"), ["AccountOpened", "Transferred"]);
  assert.deepEqual(cards("Error"), ["Closed", "Frozen", "Unknown"]);
  assert.deepEqual([...parents.get("event:AccountOpened")!], ["n3", "n4"]);
  assert.deepEqual([...parents.get("n7")!], ["n3", "n4"]);
  assert.deepEqual([...parents.get("error:Frozen")!], ["n3", "n4"]);
  assert.deepEqual([...parents.get("event:Transferred")!], ["n4"]);
  assert.deepEqual(N["event:AccountOpened"]!.detail, "src/events.ts:3");
});

test("in Behavior, an error that no operation raises is under a group of such errors, and not loose among the models", () => {
  const orphan = node(13, "error", "Orphan", { expected: false });
  const { graphLayouts, N } = blueprintData({ ...graph, definitions: [...graph.definitions, orphan] }, entry);

  assert.deepEqual(
    graphLayouts.behavior!.roots.map(({ id }) => id),
    ["n1", "n2", "group:no-model", "group:no-operation"],
  );
  assert.deepEqual(shape(graphLayouts.behavior!.roots).at(-1), {
    id: "group:no-operation",
    children: [{ id: "n13", children: [] }],
  });
  assert.deepEqual([N["group:no-operation"]!.name, N["group:no-operation"]!.type], ["No operation", "Group"]);
  assert.deepEqual(N["group:no-operation"]!.children, ["n13"]);
  // The error that operations raise is below them, and makes no such group when every error is raised.
  assert.equal(blueprintData(graph, entry).N["group:no-operation"], undefined);
});

test("a composition is one card that holds its members, among the cards that are not grouped", () => {
  const members = Array.from({ length: 10 }, (_, i) => node(20 + i, "expose", `route${i}`));
  const composition = node(40, "composition", "routes", {
    composition: "expose",
    members: members.map(({ id }) => id),
  });
  const data = blueprintData(
    { ...graph, definitions: [...members, node(41, "expose", "alone"), node(42, "expose", "other"), composition] },
    entry,
  );

  // The composition stands where its first member stood, and the cards that are not in it are as they were.
  assert.deepEqual(
    data.graphLayouts.flow!.roots.map(({ id }) => id),
    ["n40", "n41", "n42"],
  );
  assert.deepEqual(
    data.graphLayouts.flow!.roots[0]!.members!.map(({ id }) => id),
    members.map(({ id }) => `n${id}`),
  );
  assert.deepEqual([data.N.n40!.name, data.N.n40!.type], ["routes", "Composition"]);
  assert.deepEqual(
    data.N.n40!.children,
    members.map(({ id }) => `n${id}`),
  );
  // The members are what they are: each is a card of the exposures, and a pick of the exposures lists every one.
  assert.deepEqual(
    data.graphLayouts["flow:expose"]!.roots.map(({ id }) => id),
    [...members.map(({ id }) => `n${id}`), "n41", "n42"],
  );
  // The picker is as it was: a composition is no kind of it, and with a kind picked its members are what they were.
  assert.deepEqual(
    data.pickers.flow.map(({ kind }) => kind),
    ["expose"],
  );
  assert.equal(data.graphLayouts["flow:composition"], undefined);
  // Nothing of it is in the Application: the members are the roots that they were.
  assert.equal(
    data.rootLayout.nodes.some(({ id }) => id === "n40"),
    false,
  );
});

test("a composition of readers is in Behavior, and one that is in another is a group of it", () => {
  const readers = [node(50, "reader", "listA"), node(51, "reader", "listB"), node(52, "reader", "other")];
  const inner = node(60, "composition", "inner", { composition: "reader", members: [50, 51] });
  const outer = node(61, "composition", "outer", { composition: "reader", members: [60, 52] });
  const { graphLayouts, pickers } = blueprintData({ ...graph, definitions: [...readers, inner, outer] }, entry);

  assert.deepEqual(
    graphLayouts.behavior!.roots.map(({ id }) => id),
    ["n61"],
  );
  assert.deepEqual(
    graphLayouts.behavior!.roots[0]!.members!.map(({ id, members }) => [id, members?.map((m) => m.id)]),
    [
      ["n60", ["n50", "n51"]],
      ["n52", undefined],
    ],
  );
  assert.deepEqual(
    pickers.behavior.map(({ kind }) => kind),
    ["reader"],
  );
  // With the kind picked, the readers are the cards that they were, composed or not.
  assert.deepEqual(
    graphLayouts["behavior:reader"]!.roots.map(({ id }) => id),
    ["n50", "n51", "n52"],
  );
});

test("a composition that names a member twice holds it once", () => {
  const members = [node(70, "expose", "one"), node(71, "expose", "two")];
  const routes = node(72, "composition", "routes", { composition: "expose", members: [70, 70, 71, 70] });
  const data = blueprintData({ ...graph, definitions: [...members, routes] }, entry);

  assert.deepEqual(
    data.graphLayouts.flow!.roots.map(({ id, members }) => [id, members?.map((member) => member.id)]),
    [["n72", ["n70", "n71"]]],
  );
  assert.deepEqual(data.N.n72!.children, ["n70", "n71"]);
});
