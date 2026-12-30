import type { Graph, GraphNode } from "../src/graph.ts";
import { blueprintData } from "../src/ui/blueprint-data.ts";
import { categories, categoryKinds, categoryOf, defaultCategory, defaultKind, modeOf } from "../src/ui/categories.ts";
import { PAGE_SIZE } from "../src/ui/layout-grid.ts";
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
    node(8, "command", "transferCommand", { dependencies: [{ name: "requirements", id: 4, optional: false }] }),
    node(9, "plug", "db"),
    node(10, "resource", "pool"),
    node(11, "config", "env"),
    node(12, "query", "balance"),
  ],
};
type Layout = ReturnType<typeof blueprintData>["graphLayouts"][string]["roots"];
const shape = (roots: Layout) => roots;
/** The knots that an open operation or event says around it: each is of the section that says it, and none has knots of its own. */
const knot = (id: string, section: string, relation: string, children: object[] = []) => ({
  id,
  section,
  relation,
  children,
});
const publishes = (id: string) => knot(id, "publishes", "publishes");
const raises = (id: string) => knot(id, "raises", "raises");
const model = (id: string) => knot(id, "models", "models");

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

test("the picker of a category lists the kinds that it has knots of, and the Container and the Application pick none", () => {
  const { pickers, graphLayouts } = blueprintData(graph, entry);
  const kinds = (category: keyof typeof pickers) => pickers[category].map(({ pick, label }) => [pick, label]);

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
  assert.deepEqual(defaultKind, { flow: "expose", behavior: "operation" });
  assert.ok(kinds("flow").some(([pick]) => pick === defaultKind.flow));
  assert.ok(kinds("behavior").some(([pick]) => pick === defaultKind.behavior));
  // The Application is the architecture itself, not a layer behind it.
  assert.equal(graphLayouts.application, undefined);
});

test("choosing a kind keeps the knots of that kind, and All keeps every knot that a category has", () => {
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
  assert.deepEqual(roots("behavior"), ["n1", "n2", "n3", "n4", "n5"]);
  assert.deepEqual(roots("behavior:model"), ["n1", "n2"]);
  assert.deepEqual(roots("behavior:operation"), ["n3", "n4", "n5"]);
  assert.deepEqual(roots("behavior:event"), ["event:AccountOpened", "event:Transferred"]);
  assert.deepEqual(roots("behavior:error"), ["n7", "error:Frozen", "error:Unknown"]);
  assert.deepEqual(roots("infrastructure"), ["n9", "n10", "n11"]);
  assert.deepEqual(roots("infrastructure:resource"), ["n10"]);
  assert.deepEqual([graphLayouts["flow:command"]!.title, graphLayouts.flow!.title], ["Flow · Command", "Flow"]);
  assert.deepEqual(
    [graphLayouts["flow:command"]!.category, graphLayouts["flow:command"]!.pick, graphLayouts.flow!.pick],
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
      key: "publishes",
      title: "Publishes",
      groups: [
        {
          rows: [
            { text: "AccountOpened", detail: "src/events.ts:3", title: "src/events.ts:3", id: "event:AccountOpened" },
          ],
        },
      ],
    },
    {
      key: "raises",
      title: "Raises",
      groups: [
        {
          label: "Expected",
          rows: [{ text: "Closed", detail: "src/errors.ts:1", title: "src/errors.ts:1", id: "n7" }],
        },
        {
          label: "Unexpected",
          rows: [{ text: "Frozen", detail: "src/errors.ts:2", title: "src/errors.ts:2", id: "error:Frozen" }],
        },
        // The definition of an error that does not say, is not guessed to be either.
        { label: "Unclassified", rows: [{ text: "Unknown", id: "error:Unknown" }] },
      ],
    },
    {
      key: "model",
      title: "Model",
      groups: [{ rows: [{ text: "Account", detail: "src/models.ts:1", title: "src/models.ts:1", id: "n1" }] }],
    },
  ]);
  assert.deepEqual(
    N.n4!.sections!.map(({ title, groups }) => [title, groups.map(({ rows }) => rows.map(({ text }) => text))]),
    [
      ["Used by", [["transferCommand"]]],
      ["Publishes", [["AccountOpened", "Transferred"]]],
      ["Raises", [["Closed"], ["Frozen"]]],
      ["Model", [["Account", "Order"]]],
    ],
  );
  // What uses an operation is the node that declares it, with the name that its declaration gives the relation.
  assert.deepEqual(N.n4!.sections![0]!.groups, [
    { rows: [{ text: "transferCommand", detail: "requirements", id: "n8" }] },
  ]);
  assert.equal(N.n5!.sections, undefined);
});

test("in Behavior, an operation is under its model, under each of its models, and under No model without one", () => {
  const { graphLayouts, N } = blueprintData(graph, entry);
  // One event is a knot of it, and its errors are one knot that counts them, as the events are when there are two or more.
  // The operations that a model has are what uses it, as knots of their own, which it holds.
  const open = {
    id: "n3",
    relation: "operation",
    section: "usages",
    children: [model("n1"), publishes("event:AccountOpened"), raises("errors:n3")],
  };
  const transfer = {
    id: "n4",
    relation: "operation",
    section: "usages",
    children: [
      // What uses an operation is the knot that declares it, and its line says that it is a use, by the relation that it declares it by.
      knot("n8", "usedBy", "used by"),
      model("n1"),
      model("n2"),
      publishes("event:AccountOpened"),
      publishes("event:Transferred"),
      raises("errors:n4"),
    ],
  };

  // `open` is under Account; `transfer` uses both models, and is under each; `ping` uses none, and is under No model.
  assert.deepEqual(shape(graphLayouts["behavior:operation:grouped"]!.roots), [
    { id: "n1", children: [open, transfer] },
    { id: "n2", children: [transfer] },
    { id: "group:no-model", children: [{ id: "n5", relation: "operation", children: [] }] },
  ]);
  // With the Operations picked, the models that have none are not listed, and the group of the others is.
  assert.deepEqual(
    shape(graphLayouts["behavior:model"]!.roots).map((root) => root.children),
    [[], []],
  );
  assert.deepEqual([N["group:no-model"]!.name, N["group:no-model"]!.type], ["No model", "Group"]);
  // Without an operation that has no model, there is no group of them.
  assert.equal(
    blueprintData({ ...graph, definitions: graph.definitions.filter(({ id }) => id !== 5) }, entry).N["group:no-model"],
    undefined,
  );
});

test("in Behavior, an operation that returns a model by typeof is under it, once, whether it also uses it or not", () => {
  const account = { name: "Account", id: 1 };
  const order = { name: "Order", id: 2 };
  const { graphLayouts, N } = blueprintData(
    {
      root: "/work",
      problems: [],
      definitions: [
        node(1, "model", "Account"),
        node(2, "model", "Order"),
        node(3, "operation", "report", { returns: [order] }),
        node(4, "operation", "audit", { models: [account], returns: [account] }),
        node(5, "operation", "both", { models: [account], returns: [order] }),
      ],
    },
    entry,
  );
  const operation = (id: string, models: string[] = []) => ({
    id,
    relation: "operation",
    section: "usages",
    children: models.map(model),
  });

  // An operation that has a model by what it uses and by what it returns is under it once, and `both` is under each model. What
  // an operation returns is not a model that it says around it, which is the one that it uses.
  assert.deepEqual(shape(graphLayouts["behavior:operation:grouped"]!.roots), [
    { id: "n1", children: [operation("n4", ["n1"]), operation("n5", ["n1"])] },
    { id: "n2", children: [operation("n3"), operation("n5", ["n1"])] },
  ]);
  // Each of them has a model, so there is no group of the operations that have none.
  assert.equal(N["group:no-model"], undefined);
  assert.deepEqual(
    N.n3!.sections!.map(({ key }) => key),
    ["returns"],
  );
});

test("in Behavior, a name or a type that is like a model is not a model: only what the symbols resolve groups an operation", () => {
  // The graph says what the checker resolved: `inferred` has an alias of the schema of Account (a `z.infer` type named as the
  // model), and events and errors named as it, and none of them is a model that it uses or returns, so it has none.
  const { graphLayouts, N } = blueprintData(
    {
      root: "/work",
      problems: [],
      definitions: [
        node(1, "model", "Account"),
        node(2, "operation", "inferred", {
          events: [{ type: "Account" }],
          raises: [{ type: "Account" }],
        }),
        node(3, "operation", "resolved", { models: [account] }),
      ],
    },
    entry,
  );

  assert.deepEqual(shape(graphLayouts["behavior:operation:grouped"]!.roots), [
    { id: "n1", children: [{ id: "n3", relation: "operation", section: "usages", children: [model("n1")] }] },
    {
      id: "group:no-model",
      children: [
        {
          id: "n2",
          relation: "operation",
          children: [publishes("event:Account"), raises("error:Account")],
        },
      ],
    },
  ]);
  assert.equal(N["group:no-model"]!.name, "No model");
});

test("in Behavior, the operations of a model that are more than a page are its children, which are in pages of 3 by 4", () => {
  const operations = Array.from({ length: PAGE_SIZE + 1 }, (_, i) =>
    node(100 + i, "operation", `job${i}`, { models: [account] }),
  );
  const { graphLayouts } = blueprintData(
    { root: "/work", problems: [], definitions: [node(1, "model", "Account"), ...operations] },
    entry,
  );
  const [accountRoot, ...others] = graphLayouts["behavior:operation:grouped"]!.roots;

  assert.equal(accountRoot!.id, "n1");
  assert.deepEqual(others, []);
  assert.equal(accountRoot!.children.length, PAGE_SIZE + 1);
  assert.equal(Math.ceil(accountRoot!.children.length / PAGE_SIZE), 2);
  assert.deepEqual(
    accountRoot!.children.map(({ id }) => id),
    operations.map(({ id }) => `n${id}`),
  );
});

test("events are individual knots shared by their operations and errors are grouped per operation", () => {
  const { graphLayouts, N } = blueprintData(graph, entry);
  const parents = new Map<string, Set<string>>();
  const visit = (refs: Layout, parent?: string): void => {
    for (const { id, children } of refs) {
      parents.set(id, (parents.get(id) ?? new Set()).add(parent ?? ""));
      visit(children as Layout, id);
    }
  };
  visit(graphLayouts.behavior!.roots);
  const knots = (type: string) => Object.values(N).flatMap((knot) => (knot.type === type ? [knot.name] : []));

  assert.deepEqual(knots("Event"), ["AccountOpened", "Transferred"]);
  assert.deepEqual(knots("Error"), ["Closed", "Frozen", "Unknown"]);
  assert.deepEqual([...parents.get("event:AccountOpened")!], ["n3", "n4"]);
  assert.deepEqual([...parents.get("event:Transferred")!], ["n4"]);
  assert.equal(N["event:Transferred"]!.expandable, undefined);
  assert.deepEqual([...parents.get("errors:n3")!], ["n3"]);
  assert.deepEqual([...parents.get("errors:n4")!], ["n4"]);

  const listed = (id: string) => N[id]!.expandable!.map(({ text, id: knot }) => [text, knot]);
  assert.deepEqual(listed("errors:n4"), [
    ["Closed", "n7"],
    ["Frozen", "error:Frozen"],
  ]);
  assert.deepEqual(listed("errors:n3").length, 3);
  assert.deepEqual(
    [N["errors:n4"]!.name, N["errors:n4"]!.type, N["errors:n4"]!.passive, N["errors:n4"]!.style],
    ["Errors (2)", "Errors", true, "errors"],
  );
  assert.deepEqual(N["event:AccountOpened"]!.detail, "src/events.ts:3");
});

test("in Behavior, an error that no operation raises is under a group of such errors, and not loose among the models", () => {
  const orphan = node(13, "error", "Orphan", { expected: false });
  const { graphLayouts, N } = blueprintData({ ...graph, definitions: [...graph.definitions, orphan] }, entry);

  assert.deepEqual(
    graphLayouts.behavior!.roots.map(({ id }) => id),
    ["n1", "n2", "n3", "n4", "n5", "group:no-operation"],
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

test("a composition is one knot that holds its members, among the knots that are not grouped", () => {
  const members = Array.from({ length: 10 }, (_, i) => node(20 + i, "expose", `route${i}`));
  const composition = node(40, "composition", "routes", {
    composition: "expose",
    members: members.map(({ id }) => id),
  });
  const data = blueprintData(
    { ...graph, definitions: [...members, node(41, "expose", "alone"), node(42, "expose", "other"), composition] },
    entry,
  );

  // The composition stands where its first member stood, and the knots that are not in it are as they were.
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
  // With the exposures picked it is the same knot in the same place.
  assert.deepEqual(data.graphLayouts["flow:expose"]!.roots, data.graphLayouts.flow!.roots);
  // A composition is no kind of the picker.
  assert.deepEqual(
    data.pickers.flow.map(({ pick }) => pick),
    ["expose"],
  );
  assert.equal(data.graphLayouts["flow:composition"], undefined);
  // The Application has it in the column of the exposures, whose label counts what it holds.
  assert.deepEqual(data.rootLayout.columns, [["n40", "n41", "n42"], []]);
  assert.deepEqual(data.rootLayout.members, { n40: members.map(({ id }) => `n${id}`) });
  assert.deepEqual(
    data.rootLayout.labels.map(({ text, count }) => [text, count]),
    [["EXPOSURES", "12"]],
  );
});

test("in the Application a composition has one line to each Unit of Work of its members, and holds only those that are wired", () => {
  const { rootLayout } = blueprintData(
    {
      root: "/work",
      problems: [],
      definitions: [
        node(1, "expose", "save", { references: [4] }),
        node(2, "expose", "rename", { references: [4] }),
        node(3, "expose", "forgotten"),
        node(4, "unit-of-work", "transaction"),
        node(5, "composition", "inner", { composition: "expose", members: [2, 3] }),
        node(6, "composition", "routes", { composition: "expose", members: [1, 5] }),
      ],
      unused: [3],
    },
    entry,
  );
  assert.deepEqual(rootLayout.columns, [["n6"], ["n4"]]);
  assert.deepEqual(rootLayout.edges, [["n6", "n4"]]);
  assert.deepEqual(rootLayout.members, { n5: ["n2"], n6: ["n1", "n5"] });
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
    pickers.behavior.map(({ pick }) => pick),
    ["reader"],
  );
  // With the kind picked, the composition is the same knot.
  assert.deepEqual(graphLayouts["behavior:reader"]!.roots, graphLayouts.behavior!.roots);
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

test("in Behavior, the errors of an operation are one knot that counts them when there are two or more, and the knot of the error when there is one", () => {
  const raising = (count: number) =>
    blueprintData(
      {
        root: "/work",
        problems: [],
        definitions: [
          node(1, "operation", "save", {
            raises: Array.from({ length: count }, (_, i) => ({ type: `Failure${i}` })),
          }),
        ],
      },
      entry,
    );
  const errors = (data: ReturnType<typeof raising>) =>
    data.graphLayouts["behavior:operation"]!.roots[0]!.children.filter(({ section }) => section === "raises");

  const five = raising(5);
  assert.deepEqual(
    errors(five).map(({ id }) => id),
    ["errors:n1"],
  );
  // The knot lists the errors, each as the knot that it leads to, and is no group that holds them.
  assert.deepEqual(
    five.N["errors:n1"]!.expandable!.map(({ id }) => id),
    Array.from({ length: 5 }, (_, i) => `error:Failure${i}`),
  );
  assert.equal(five.N["errors:n1"]!.children.length, 0);
  assert.equal(Object.keys(five.N).filter((id) => id.startsWith("group:errors")).length, 0);
  assert.deepEqual(
    errors(raising(1)).map(({ id }) => id),
    ["error:Failure0"],
  );
  assert.deepEqual(errors(raising(0)), []);
});

test("in Behavior, an event has the publishers that publish it, and no operation, and the listeners that listen to it as its knots, and the event of an operation has none", () => {
  const { graphLayouts } = blueprintData(
    {
      root: "/work",
      problems: [],
      definitions: [
        node(1, "operation", "open", { events: [opened] }),
        node(2, "operation", "reopen", { events: [opened] }),
        node(3, "listener", "onOpened", { listens: [opened] }),
        node(4, "listener", "onNothing"),
        node(5, "publisher", "store", { events: [opened] }),
        node(6, "publisher", "audit", { events: [opened] }),
        node(7, "publisher", "silent"),
      ],
    },
    entry,
  );

  const sections = [
    // The operations emit the event, and are not what publishes it: the publishers are.
    knot("n5", "publishedBy", "published by"),
    knot("n6", "publishedBy", "published by"),
    knot("n3", "listenedBy", "listened by"),
  ];
  assert.deepEqual(graphLayouts["behavior:event"]!.roots, [{ id: "event:AccountOpened", children: sections }]);
  // The event that an operation says leads to the knot of the event, which has them: it carries none of its own.
  assert.deepEqual(graphLayouts["behavior:operation"]!.roots[0]!.children, [
    knot("event:AccountOpened", "publishes", "publishes"),
  ]);
});

test("the knots of Behavior grow in number with the operations that publish one event, and not with their square", () => {
  const publishing = (count: number) =>
    blueprintData(
      {
        root: "/work",
        problems: [],
        definitions: [
          ...Array.from({ length: count }, (_, i) => node(1 + i, "operation", `job${i}`, { events: [opened] })),
          ...Array.from({ length: count }, (_, i) => node(2000 + i, "publisher", `store${i}`, { events: [opened] })),
          node(1000, "listener", "onOpened", { listens: [opened] }),
        ],
      },
      entry,
    );
  const count = (refs: Layout): number =>
    refs.reduce(
      (sum, { children, members }) => sum + 1 + count(children as Layout) + count((members ?? []) as Layout),
      0,
    );
  const sizes = [10, 40, 160].map((operations) => {
    const { graphLayouts } = publishing(operations);
    return Object.fromEntries(Object.entries(graphLayouts).map(([mode, { roots }]) => [mode, count(roots)]));
  });

  for (const mode of Object.keys(sizes[0]!)) {
    // The knots of a view are a constant number for each operation: the same for the next 30 operations as for the 120 after them.
    assert.equal((sizes[1]![mode]! - sizes[0]![mode]!) * 4, sizes[2]![mode]! - sizes[1]![mode]!, mode);
  }
  assert.ok(sizes[2]!["behavior"]! < 160 * 6);
  assert.ok(sizes[2]!["behavior:event"]! < 160 * 2);
});
