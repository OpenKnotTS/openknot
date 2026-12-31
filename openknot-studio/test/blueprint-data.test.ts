import type { ContainerEntry, Graph, GraphNode } from "../src/graph.ts";
import { blueprintData } from "../src/ui/blueprint-data.ts";
import type { BlueprintData } from "../src/ui/blueprint-data/types.ts";
import { columnPitch } from "../src/ui/knot-size.ts";
import { defaultAspect, placeOverview } from "../src/ui/layout-grid.ts";
import { connectStudio } from "./fixtures/studio.ts";
import assert from "node:assert/strict";
import { test } from "node:test";

const node = (
  id: number,
  kind: string,
  name: string,
  dependencies: number[] = [],
  extra: Partial<GraphNode> = {},
): GraphNode => ({
  id,
  kind,
  names: [name],
  binding: "unknown",
  lifetime: "unknown",
  dependencies: dependencies.map((dependency) => ({ name: "requires", id: dependency, optional: false })),
  references: [],
  decorations: [],
  location: {
    file: `/work/src/${name}.ts`,
    line: id,
    uri: `file:///work/src/${name}.ts#L${id}`,
    // Real nodes carry the declaration that names them, which is what their identity is made of.
    declaration: JSON.stringify([kind, name]),
    source: `const ${name} = 1;`,
  },
  ...extra,
});
const entry = { kind: "app", name: "application", file: "src/main.ts", line: 1 };

// An exposure guarded and handled by a command, which a listener shares; the command runs in a Unit of Work.
const definitions = [
  node(1, "expose", "endpoint", [3, 2]),
  node(2, "guard", "access"),
  node(3, "command", "handler", [4, 5]),
  node(4, "unit-of-work", "uow"),
  node(5, "reader", "roles"),
  node(6, "listener", "onRole", [3]),
];
const graph: Graph = { root: "/work", definitions, problems: [], inputs: [1, 6] };

/** Where the knots of the overview lie, as the page lays it out. */
const placesIn = ({ rootLayout, infrastructure }: Pick<BlueprintData, "rootLayout" | "infrastructure">) => {
  const { nodes } = placeOverview(rootLayout, infrastructure, defaultAspect);
  return (id: string) => nodes.find((root) => root.id === id)!.p;
};

test("the knots are the declarations of the graph, with what the Blueprint draws of them", () => {
  const { N } = blueprintData(graph, entry);

  assert.deepEqual(
    [N.n1!, N.n2!, N.n4!].map(({ name, type, icon }) => [name, type, icon]),
    [
      ["endpoint", "Exposure", "expose"],
      ["access", "Guard", "shield"],
      ["uow", "Unit of Work", "layers"],
    ],
  );
  assert.deepEqual(N.n1!.source, {
    path: "src/endpoint.ts",
    line: 1,
    text: "const endpoint = 1;",
    uri: "file:///work/src/endpoint.ts#L1",
  });
  assert.match(N.n1!.summary, /Exposure · src\/endpoint\.ts:1/);
});

test("a knot says its own description, and a knot that has none says none", () => {
  const { N } = blueprintData(graph, entry, new Map([[1, "Takes the request in."]]));

  assert.equal(N.n1!.description, "Takes the request in.");
  assert.equal("description" in N.n2!, false);
});

test("an exposure shows its guards before its handler, and a Unit of Work is a scope, not a child", () => {
  const { N, uowByPath, rootLayout } = blueprintData(graph, entry);

  assert.deepEqual(N.n1!.children, ["n2", "n3"]);
  assert.deepEqual(N.n3!.children, ["n5"]);
  assert.deepEqual(uowByPath, { n3: ["n4"], n1: ["n4"], n6: ["n4"] });
  assert.deepEqual(rootLayout.edges, [
    ["n1", "n4"],
    ["n6", "n4"],
  ]);
});

test("the inputs are the roots: exposures to the left, listeners to the right, Units of Work above them", () => {
  const data = blueprintData(graph, entry);
  const { rootLayout } = data;
  const at = placesIn(data);

  assert.ok(at("n1").x < at("n6").x);
  assert.ok(at("n4").y > at("n1").y && at("n4").y > at("n6").y);
  assert.deepEqual(
    rootLayout.labels.map(({ text, count }) => [text, count]),
    [
      ["EXPOSURES", "1"],
      ["UNITS OF WORK", "1"],
      ["LISTENERS", "1"],
    ],
  );
});

test("a unit of work groups its inputs by kind and excludes unrelated inputs", () => {
  const { graphLayouts, rootLayout } = blueprintData(
    {
      ...graph,
      definitions: [
        ...definitions,
        node(7, "scheduler", "tick", [3]),
        node(8, "listener", "unrelated"),
        node(9, "broadcast", "update", [3]),
        node(10, "topic", "news", [3]),
      ],
      inputs: [1, 6, 7, 8, 9, 10],
    },
    entry,
  );
  const scope = graphLayouts["flow:unit-of-work"]!.roots[0]!;
  assert.deepEqual(
    scope.children.map(({ id }) => id),
    ["n1", "n6", "n7", "n10", "n9"],
  );
  assert.deepEqual(rootLayout.columns, [["n1"], ["n4"], ["n6", "n8"], ["n7"], ["n10"], ["n9"]]);
});

test("a Flow with inputs starts at them alone, and what no input reaches is in the view of its kind", () => {
  const { rootLayout, graphLayouts } = blueprintData(
    {
      root: "/work",
      problems: [],
      definitions: [
        node(1, "reader", "findScope"),
        node(2, "writer", "saveScope"),
        node(3, "publisher", "events"),
        node(4, "expose", "getScope", [6]),
        node(5, "topic", "scopeFeed"),
        node(6, "command", "publishScope", [5]),
        node(7, "guard", "checkScope"),
        node(8, "query", "readScope"),
        node(9, "operation", "updateScope"),
      ],
    },
    entry,
  );
  assert.deepEqual(rootLayout.columns, [["n4"], [], ["n5"]]);
  assert.deepEqual(
    rootLayout.labels.map(({ text, count }) => [text, count]),
    [
      ["EXPOSURES", "1"],
      ["TOPICS", "1"],
    ],
  );
  assert.deepEqual(
    ["flow:guard", "flow:query", "behavior:operation"].map((mode) => graphLayouts[mode]!.roots.map(({ id }) => id)),
    [["n7"], ["n8"], ["n9"]],
  );
});

test("a target without inputs starts at the knots that no other uses", () => {
  const { rootLayout } = blueprintData(
    {
      root: "/work",
      problems: [],
      definitions: [node(1, "query", "readScope", [2]), node(2, "reader", "findScope"), node(3, "model", "Scope")],
    },
    entry,
  );
  assert.deepEqual(rootLayout.columns, [["n1"], []]);
  assert.deepEqual(
    rootLayout.labels.map(({ text, count }) => [text, count]),
    [["Knots", "1"]],
  );
});

test("a unit that another input already has is one unit, and a cycle is cut where it closes", () => {
  const cyclic: Graph = {
    ...graph,
    definitions: [...definitions.slice(0, 2), node(3, "command", "handler", [4, 5, 1]), ...definitions.slice(3)],
  };
  const { N } = blueprintData(cyclic, entry);

  // The listener has the handler too, and the exposure has it below it as the one unit: each lists it.
  assert.deepEqual(N.n6!.children, ["n3"]);
  assert.deepEqual(N.n1!.children, ["n2", "n3"]);
  assert.deepEqual(N.n3!.children, ["n5"]);
});

test("a view with nothing to show says so, and the others are the same knots from another side", () => {
  const { graphLayouts } = blueprintData(graph, entry);

  assert.deepEqual(Object.keys(graphLayouts), [
    "container",
    "flow",
    "flow:expose",
    "flow:listener",
    "flow:command",
    "flow:guard",
    "flow:unit-of-work",
    "behavior",
    "behavior:reader",
    "infrastructure",
  ]);
  assert.deepEqual(graphLayouts.infrastructure!.roots, []);
  assert.match(graphLayouts.infrastructure!.summary, /No knots in this view\./);
  // Flow shows every knot of its kinds as a root, each with the knots around it: what it runs is below it, with what that runs in
  // turn (see the views of the primitives), and what only refers to a knot is a reference to it, which is opened where it is.
  assert.deepEqual(
    graphLayouts.flow!.roots.map(({ id }) => id),
    ["n1", "n2", "n3", "n4", "n6"],
  );
});

// The same flow with its infrastructure: plugs that bind ports, a unit and a resource that they need, a hook of the
// Unit of Work, and a publisher that the command publishes through.
const wired: Graph = {
  ...graph,
  definitions: [
    ...definitions.slice(0, 2),
    node(3, "command", "handler", [4, 5, 7]),
    node(4, "unit-of-work", "uow", [12]),
    ...definitions.slice(4),
    node(7, "publisher", "events", [], {
      sections: [{ name: "message type", entries: [{ name: "message type", value: "RoleEvent" }] }],
    }),
    node(8, "plug", "readers", [9], { references: [5] }),
    node(9, "unit", "transaction", [10]),
    node(10, "resource", "database"),
    node(11, "plug", "feed", [], { references: [6] }),
    node(12, "flow-hook", "audit"),
    node(13, "plug", "idle"),
  ],
};

test("a plug waits in the bay of the side where it meets the flow, with a binding knot for each port it binds", () => {
  const { N, infrastructure, plugByPort, bindingByUnit, rootLayout } = blueprintData(wired, entry);

  assert.deepEqual(infrastructure, {
    n8: { side: "output", title: "readers · src/readers.ts:8", bindings: ["n8-n5"] },
    n11: { side: "input", title: "feed · src/feed.ts:11", bindings: ["n11-n6"] },
  });
  assert.deepEqual(plugByPort, { n5: { root: "n8", unit: "n8-n5" }, n6: { root: "n11", unit: "n11-n6" } });
  assert.deepEqual(bindingByUnit, { "n8-n5": { root: "n8", port: "n5" }, "n11-n6": { root: "n11", port: "n6" } });
  assert.deepEqual(
    ["n8", "n8-n5"].map((id) => [N[id]!.name, N[id]!.type, N[id]!.detail]),
    [
      ["readers", "Plug", "src/readers.ts:8"],
      ["roles", "Binding", "Reader port"],
    ],
  );
  assert.equal(N["n8-n5"]!.source?.uri, "file:///work/src/readers.ts#L8");
  // A port that a plug serves still says where it is itself: `plugByPort` tells the plug.
  assert.equal(N.n5!.detail, "src/roles.ts:5");
  assert.equal(infrastructure.n13, undefined);

  const at = placesIn({ rootLayout, infrastructure });
  assert.deepEqual([at("n11").x, at("n8").x], [-2 * columnPitch, 2 * columnPitch]);
  assert.deepEqual(
    rootLayout.labels.filter(({ text }) => text.endsWith("PLUGS")).map(({ text, count }) => [text, count]),
    [
      ["INPUT PLUGS", "1"],
      ["OUTPUT PLUGS", "1"],
    ],
  );
});

test("the unit that a plug needs, and the resource of that unit, are inside the plug", () => {
  const { N } = blueprintData(wired, entry);

  assert.deepEqual(N.n8!.children, ["n8-n5", "n9"]);
  assert.deepEqual(N.n9!.children, ["n10"]);
});

test("without an app, the plugs are not roots of the flow, since they sit in their bays", () => {
  const { inputs: _inputs, ...unrooted } = wired;
  const data = blueprintData(unrooted, entry);
  const { rootLayout } = data;
  const at = placesIn(data);

  assert.deepEqual(rootLayout.columns, [["n1"], ["n4"], ["n6"]]);
  assert.ok(Math.abs(at("n1").x - at("n11").x - 1.5 * columnPitch) < 1e-9);
  assert.ok(Math.abs(at("n8").x - at("n6").x - 1.5 * columnPitch) < 1e-9);
});

test("the hooks of a Unit of Work are inside it", () => {
  const { N } = blueprintData(wired, entry);

  assert.deepEqual(N.n4!.children, ["n12"]);
  assert.deepEqual(blueprintData(graph, entry).N.n4!.children, []);
});

test("a knot publishes the type of the message that its publisher takes", () => {
  const { publications, N } = blueprintData(wired, entry);

  assert.deepEqual(publications, { n3: [{ message: "RoleEvent", publisher: "n7" }] });
  assert.ok(N.n3!.children.includes("n7"));
  assert.deepEqual(blueprintData(graph, entry).publications, {});
});

test("a unit that requires the exposures is an input transport: it waits in the input bay, and binds them", () => {
  const transported: Graph = { ...wired, definitions: [...wired.definitions, node(14, "unit", "router", [1])] };
  const { N, infrastructure, plugByPort, bindingByUnit, rootLayout } = blueprintData(transported, entry);

  assert.deepEqual(infrastructure.n14, { side: "input", title: "router · src/router.ts:14", bindings: ["n14-n1"] });
  assert.deepEqual(plugByPort.n1, { root: "n14", unit: "n14-n1" });
  assert.deepEqual(bindingByUnit["n14-n1"], { root: "n14", port: "n1" });
  assert.deepEqual(N.n14!.children, ["n14-n1"]);
  // The exposure is still the root of its own flow, and still shows its guard and handler.
  assert.deepEqual(N.n1!.children, ["n2", "n3"]);
  assert.deepEqual(
    rootLayout.labels.filter(({ text }) => text === "INPUT PLUGS").map(({ count }) => count),
    ["2"],
  );

  const { inputs: _inputs, ...unrooted } = transported;
  const at = placesIn(blueprintData(unrooted, entry));
  // The input bay lies beside the columns, which are as far from each other as knots are wide.
  assert.ok(Math.abs(at("n6").x - at("n1").x - columnPitch) < 1e-9);
  assert.ok(Math.abs(at("n1").x - at("n14").x - 1.5 * columnPitch) < 1e-9);
});

/**
 * The graph of an example is analyzed from its source, which takes longer than the default timeout of a request (60s) while other
 * suites run beside it: a request waits as long as the test does (--test-timeout=120000), and no longer.
 */
const analysis = { timeout: 110_000 };

for (const file of ["example/modular/container/src/serve.ts", "example/quick-start/src/index.ts"]) {
  test(`${file}: the tRPC router is in the input bay, bound to the exposures, and every knot is drawn`, async () => {
    const { client } = await connectStudio();
    try {
      const listed = await client.callTool({ name: "studio_graph" }, undefined, analysis);
      const targets = (listed.structuredContent as { applications: (typeof entry & { id: string; kind: string })[] })
        .applications;
      // The container is one of the containers of the Flow that its example declares: the picker lists no launch.
      const example = file.split("/").slice(0, 2).join("/");
      let container: ContainerEntry | undefined;
      let described: Graph | undefined;
      for (const target of targets.filter((item) => item.kind === "flow" && item.file.startsWith(`${example}/`))) {
        const result = await client.callTool(
          { name: "studio_containers", arguments: { applicationId: target.id } },
          undefined,
          analysis,
        );
        container = (result.structuredContent as { containers: ContainerEntry[] }).containers.find(
          (item) => item.file === file,
        );
        if (container) {
          described = (
            await client.callTool(
              { name: "studio_container", arguments: { applicationId: target.id, containerId: container.id } },
              undefined,
              analysis,
            )
          ).structuredContent as Graph;
          break;
        }
      }
      assert.ok(container && described, `${file} holds a container of a Flow of its example`);
      const data = blueprintData(described, {
        kind: "app",
        name: container.name,
        file: container.file,
        line: container.line,
      });
      const router = described.definitions.find((node) => node.location?.name === "trpcRouter")!;
      // The router binds the exposures that the application takes: the others that its packages declare are knots beside them.
      const exposures = described.definitions.filter(
        (node) => node.kind === "expose" && described.inputs?.includes(node.id),
      );

      assert.equal(data.infrastructure[`n${router.id}`]?.side, "input");
      assert.deepEqual(
        data.infrastructure[`n${router.id}`]?.bindings,
        exposures.map(({ id }) => `n${router.id}-n${id}`),
      );
      for (const { id } of exposures) {
        assert.equal(data.plugByPort[`n${id}`]?.root, `n${router.id}`);
      }
      // A knot is drawn in the architecture, below one of its roots, or in one of the layers.
      const drawn = new Set<string>();
      const inKnot = (id: string): void => {
        if (!drawn.has(id)) {
          drawn.add(id);
          data.N[id]!.children.forEach(inKnot);
        }
      };
      const inLayer = (ref: { id: string; children: (typeof ref)[]; members?: (typeof ref)[] }): void => {
        drawn.add(ref.id);
        [...ref.children, ...(ref.members ?? [])].forEach(inLayer);
      };
      [...data.rootLayout.columns.flat(), ...Object.keys(data.infrastructure)].forEach(inKnot);
      assert.ok(drawn.has(`n${router.id}`));
      Object.values(data.graphLayouts).forEach(({ roots }) => roots.forEach(inLayer));
      assert.deepEqual(
        described.definitions.filter(({ id }) => !drawn.has(`n${id}`)).map(({ id }) => id),
        [],
      );
    } finally {
      await client.close();
    }
  });
}

test("an event knot says which publishers publish it, and which listeners listen to it, each as a row that leads to it", () => {
  const opened = { type: "Opened" };
  const renamed = { type: "Renamed" };
  const { N } = blueprintData(
    {
      root: "/work",
      problems: [],
      definitions: [
        node(1, "publisher", "open", [], { events: [opened] }),
        node(2, "publisher", "reopen", [], { events: [opened, renamed] }),
        node(3, "listener", "onOpened", [], { listens: [opened] }),
        node(4, "listener", "onRenamed", [], { listens: [renamed] }),
        node(5, "listener", "onNothing"),
        node(6, "publisher", "close", [], { events: [{ type: "Closed" }] }),
        // An operation publishes the event as well: the knot of the event says the publishers, and the operation says the event.
        node(7, "operation", "emit", [], { events: [opened] }),
      ],
    },
    entry,
  );
  const row = (text: string, line: number, lead: { id: string } | { event: string }) => ({
    text,
    detail: `src/${text}.ts:${line}`,
    title: `src/${text}.ts:${line}`,
    ...lead,
  });

  // The publishers and the listeners are knots of Flow, which a row opens there.
  assert.deepEqual(N["event:Opened"]!.sections, [
    {
      key: "publishedBy",
      title: "Published by",
      groups: [{ rows: [row("open", 1, { id: "n1" }), row("reopen", 2, { id: "n2" })] }],
    },
    {
      key: "listenedBy",
      title: "Listened by",
      groups: [{ rows: [row("onOpened", 3, { event: "n3" })] }],
    },
  ]);
  assert.deepEqual(
    N["event:Renamed"]!.sections!.map(({ key, groups }) => [key, groups[0]!.rows.map(({ text }) => text)]),
    [
      ["publishedBy", ["reopen"]],
      ["listenedBy", ["onRenamed"]],
    ],
  );
  // An event that no listener listens to has no section of them, and a listener that says no event is in none.
  assert.deepEqual(
    N["event:Closed"]!.sections!.map(({ key }) => key),
    ["publishedBy"],
  );
  assert.equal(
    Object.values(N).some(({ sections }) =>
      (sections ?? []).some(({ groups }) => groups.some(({ rows }) => rows.some(({ text }) => text === "onNothing"))),
    ),
    false,
  );
  // The knot of a publisher says nothing of what it publishes, which the knot of the event says; that of an operation does.
  assert.equal(N.n1!.sections, undefined);
  assert.deepEqual(
    N.n7!.sections!.map(({ key }) => key),
    ["publishes"],
  );
});

test("an operation says the models that its return type is in a section of its own, which leads to their knots", () => {
  const activity = { name: "Activity", id: 1, source: { file: "/work/src/Activity.ts", line: 1 } };
  const summary = { name: "Summary", source: { file: "/work/src/Summary.ts", line: 7 } };
  const { N } = blueprintData(
    {
      root: "/work",
      problems: [],
      definitions: [
        node(1, "model", "Activity"),
        node(2, "operation", "track", [], { models: [activity], returns: [activity, summary] }),
        node(3, "operation", "peek", [], { models: [activity] }),
        node(4, "operation", "report", [], { returns: [summary] }),
      ],
    },
    entry,
  );

  // What the operation returns is not what it uses: the two are sections of their own, and a model in both is in both.
  assert.deepEqual(N["n2"]!.sections, [
    {
      key: "model",
      title: "Model",
      groups: [{ rows: [{ text: "Activity", detail: "src/Activity.ts:1", title: "src/Activity.ts:1", id: "n1" }] }],
    },
    {
      key: "returns",
      title: "Returns",
      groups: [
        {
          rows: [
            { text: "Activity", detail: "src/Activity.ts:1", title: "src/Activity.ts:1", id: "n1" },
            { text: "Summary", detail: "src/Summary.ts:7", title: "src/Summary.ts:7", id: "model:Summary" },
          ],
        },
      ],
    },
  ]);
  assert.deepEqual(
    N["n3"]!.sections!.map(({ key }) => key),
    ["model"],
  );
  assert.deepEqual(
    N["n4"]!.sections!.map(({ key }) => key),
    ["returns"],
  );
  // A model that no node declares is the knot that the operations that return it share, as it is for those that use it.
  assert.equal(N["model:Summary"]!.name, "Summary");
  assert.equal(N["model:Summary"]!.type, "Model");
  assert.deepEqual(N["model:Summary"]!.children, []);
  // The knot of the model has no child of its own: what is under it in Behavior is the grouping of the view, from the models
  // that its operations have.
  assert.deepEqual(N["n1"]!.children, []);
});

test("a declaration that nothing connects is a knot of its kind and its category, and is no part of the application overview", () => {
  const { graphLayouts, rootLayout, N } = blueprintData(
    {
      ...graph,
      definitions: [...definitions, node(7, "model", "Loose"), node(8, "query", "peek"), node(9, "unit", "clock")],
    },
    entry,
  );
  const roots = (view: string) => graphLayouts[view]?.roots.map(({ id }) => id) ?? [];

  assert.equal(N.n7!.type, "Model");
  assert.ok(roots("behavior").includes("n7"));
  assert.ok(roots("behavior:model").includes("n7"));
  assert.ok(roots("flow").includes("n8"));
  assert.ok(roots("infrastructure").includes("n9"));
  for (const id of ["n7", "n8", "n9"]) {
    assert.ok(!rootLayout.columns.flat().includes(id), id);
  }
});

test("the exposure belongs to the handler's Unit of Work even when a guard runs a different query first", () => {
  const { rootLayout, graphLayouts } = blueprintData(
    {
      definitions: [
        node(1, "expose", "save", [], {
          sections: [
            { name: "guards", entries: [{ name: "access", id: 2 }] },
            { name: "handler", entries: [{ name: "save", id: 3 }] },
          ],
        }),
        node(2, "guard", "access", [4]),
        node(3, "command", "save", [5]),
        node(4, "query", "check", [6]),
        node(5, "unit-of-work", "write"),
        node(6, "unit-of-work", "read"),
      ],
      problems: [],
    },
    entry,
  );
  assert.deepEqual(rootLayout.edges, [["n1", "n5"]]);
  assert.deepEqual(
    graphLayouts["flow:unit-of-work"]!.roots.map(({ children }) => children.map(({ id }) => id)),
    [["n1"], []],
  );
});

test("inline handlers retain each distinct unit and branch after the last guard", () => {
  const { rootLayout, graphLayouts, uowByPath } = blueprintData(
    {
      definitions: [
        node(1, "expose", "endpoint", [], {
          sections: [
            {
              name: "requirements",
              entries: [
                { name: "load", id: 2 },
                { name: "save", id: 3 },
                { name: "again", id: 4 },
              ],
            },
            {
              name: "guards",
              entries: [
                { name: "check", id: 7 },
                { name: "authorize", id: 8 },
              ],
            },
          ],
        }),
        node(2, "query", "load", [5]),
        node(3, "command", "save", [6]),
        node(4, "query", "again", [5]),
        node(5, "unit-of-work", "read"),
        node(6, "unit-of-work", "write"),
        node(7, "guard", "check"),
        node(8, "guard", "authorize"),
      ],
      problems: [],
      inputs: [1],
    },
    entry,
  );
  assert.deepEqual(uowByPath.n1, ["n5", "n6"]);
  assert.deepEqual(rootLayout.edges, [
    ["n1", "n5"],
    ["n1", "n6"],
  ]);
  assert.deepEqual(
    graphLayouts["flow:unit-of-work"]!.roots.map((r) => r.children.map((c) => c.id)),
    [["n1"], ["n1"]],
  );
  assert.deepEqual(
    graphLayouts["flow:expose"]!.roots[0]!.children.map((c) => [c.id, c.after]),
    [
      ["n7", undefined],
      ["n8", "n7"],
      ["n2", "n8"],
      ["n3", "n8"],
      ["n4", "n8"],
    ],
  );
});

const opened = { events: [{ type: "Opened" }], changes: true as const };
const unhandled = (definitions: GraphNode[]) =>
  blueprintData({ root: "/work", problems: [], definitions }, entry).violations.map(
    ({ rule, node, subject }) => `${node} ${rule} ${subject}`,
  );

test("a handler that runs an operation leaves unhandled the events that it does not publish and the state that it does not persist", () => {
  const operation = node(1, "operation", "open", [], opened);
  const store = node(2, "publisher", "store", [], { events: [{ type: "Opened" }] });
  const other = node(3, "publisher", "other", [], { events: [{ type: "Closed" }] });
  const save = node(4, "writer", "save");

  for (const kind of ["command", "flow-hook", "expose", "listener", "scheduler"]) {
    assert.deepEqual(unhandled([operation, node(5, kind, "handler", [1])]), [
      "n5 unpublished event:Opened",
      "n5 unpersisted n1",
    ]);
  }
  assert.deepEqual(unhandled([operation, store, save, node(5, "command", "handler", [1, 2, 4])]), []);
  // A publisher of another event does not publish this one.
  assert.deepEqual(unhandled([operation, other, save, node(5, "command", "handler", [1, 3, 4])]), [
    "n5 unpublished event:Opened",
  ]);
  // The handlers are told apart: that one publishes and persists does nothing for the other.
  assert.deepEqual(
    unhandled([
      operation,
      store,
      save,
      node(5, "command", "handler", [1, 2, 4]),
      node(6, "command", "forgetful", [1, 2]),
    ]),
    ["n6 unpersisted n1"],
  );
});

test("what a command that a handler runs publishes and persists is handled, and a cycle of commands ends", () => {
  const definitions = (outputs: number[]) => [
    node(1, "operation", "open", [], opened),
    node(2, "publisher", "store", [], { events: [{ type: "Opened" }] }),
    node(3, "writer", "save"),
    node(4, "command", "keep", [5, ...outputs]),
    node(5, "command", "handler", [1, 4]),
  ];

  assert.deepEqual(unhandled(definitions([2, 3])), []);
  assert.deepEqual(unhandled(definitions([])), ["n5 unpublished event:Opened", "n5 unpersisted n1"]);
});

test("nothing is unhandled that is not known to be: an output that can take any event, no change of state, a reading knot, or no caller", () => {
  const pure = node(1, "operation", "check", [], { events: [{ type: "Opened" }] });

  for (const kind of ["publisher", "topic", "broadcast"]) {
    assert.deepEqual(unhandled([pure, node(2, kind, "any"), node(3, "command", "handler", [1, 2])]), []);
  }
  assert.deepEqual(unhandled([node(1, "operation", "quiet"), node(3, "command", "handler", [1])]), []);
  assert.deepEqual(unhandled([node(1, "operation", "open", [], opened), node(3, "query", "preview", [1])]), []);
  assert.deepEqual(unhandled([node(1, "operation", "open", [], opened), node(3, "guard", "allowed", [1])]), []);
  assert.deepEqual(unhandled([node(1, "operation", "open", [], opened)]), []);
});
