import type { Graph, GraphNode } from "../src/graph.ts";
import { blueprintData } from "../src/ui/blueprint-data.ts";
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

test("the cards are the declarations of the graph, with what the Blueprint draws of them", () => {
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

test("an exposure shows its guards before its handler, and a Unit of Work is a scope, not a child", () => {
  const { N, uowByPath, rootLayout } = blueprintData(graph, entry);

  assert.deepEqual(N.n1!.children, ["n2", "n3"]);
  assert.deepEqual(N.n3!.children, ["n5"]);
  assert.deepEqual(uowByPath, { n3: "n4", n1: "n4", n6: "n4" });
  assert.deepEqual(rootLayout.edges, [
    ["n1", "n4"],
    ["n6", "n4"],
  ]);
});

test("the inputs are the roots: exposures to the left, listeners to the right, Units of Work between them", () => {
  const { rootLayout, navGroups } = blueprintData(graph, entry);
  const at = (id: string) => rootLayout.nodes.find((root) => root.id === id)!.p;

  assert.ok(at("n1").x < at("n4").x && at("n4").x < at("n6").x);
  assert.deepEqual(
    rootLayout.labels.map(({ text, count }) => [text, count]),
    [
      ["INPUT PORTS", "01"],
      ["UNIT OF WORK", "01"],
      ["LISTENERS", "01"],
    ],
  );
  assert.deepEqual(navGroups, [
    ["Exposures", ["n1"]],
    ["Listeners", ["n6"]],
    ["Unit of Work", ["n4"]],
  ]);
});

test("a unit that another input already shows is a leaf there, and a cycle is cut where it closes", () => {
  const cyclic: Graph = {
    ...graph,
    definitions: [...definitions.slice(0, 2), node(3, "command", "handler", [4, 5, 1]), ...definitions.slice(3)],
  };
  const { references, N } = blueprintData(cyclic, entry);

  assert.deepEqual([...references], ["n6>n3"]);
  assert.deepEqual(N.n3!.children, ["n5"]);
});

test("a view with nothing to show says so, and the others are the same cards from another side", () => {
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
  assert.match(graphLayouts.infrastructure!.summary, /This target has none\./);
  assert.deepEqual(
    graphLayouts.flow!.roots.map(({ id }) => id),
    ["n1", "n6"],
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
    node(12, "hook", "audit"),
    node(13, "plug", "idle"),
  ],
};

test("a plug waits in the bay of the side where it meets the flow, with a binding card for each port it binds", () => {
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
  assert.equal(N.n5!.detail, "readers");
  assert.equal(N.n6!.detail, "feed");
  assert.equal(infrastructure.n13, undefined);

  const at = (id: string) => rootLayout.nodes.find((root) => root.id === id)!.p;
  assert.deepEqual([at("n11").x, at("n8").x], [-16.85, 16.85]);
  assert.deepEqual(
    rootLayout.labels.filter(({ text }) => text.endsWith("PLUGS")).map(({ text, count }) => [text, count]),
    [
      ["INPUT PLUGS", "01"],
      ["OUTPUT PLUGS", "01"],
    ],
  );
});

test("the unit that a plug needs, and the resource of that unit, are inside the plug", () => {
  const { N, navGroups } = blueprintData(wired, entry);

  assert.deepEqual(N.n8!.children, ["n8-n5", "n9"]);
  assert.deepEqual(N.n9!.children, ["n10"]);
  assert.deepEqual(navGroups.at(-1), ["Plugs", ["n8", "n11"]]);
});

test("without an app, the plugs are not roots of the flow, since they sit in their bays", () => {
  const { inputs: _inputs, ...unrooted } = wired;
  const { rootLayout, navGroups } = blueprintData(unrooted, entry);
  const at = (id: string) => rootLayout.nodes.find((root) => root.id === id)!.p;

  assert.deepEqual([at("n11").x, at("n8").x], [-16.85, 16.85]);
  assert.deepEqual(navGroups.find(([label]) => label === "Other")?.[1], ["n13"]);
});

test("the hooks of a Unit of Work are inside it", () => {
  const { N } = blueprintData(wired, entry);

  assert.deepEqual(N.n4!.children, ["n12"]);
  assert.deepEqual(blueprintData(graph, entry).N.n4!.children, []);
});

test("a card publishes the type of the message that its publisher takes", () => {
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
  assert.equal(N.n1!.detail, "router");
  assert.deepEqual(N.n14!.children, ["n14-n1"]);
  // The exposure is still the root of its own flow, and still shows its guard and handler.
  assert.deepEqual(N.n1!.children, ["n2", "n3"]);
  assert.deepEqual(
    rootLayout.labels.filter(({ text }) => text === "INPUT PLUGS").map(({ count }) => count),
    ["02"],
  );

  const { inputs: _inputs, ...unrooted } = transported;
  const at = (id: string) => blueprintData(unrooted, entry).rootLayout.nodes.find((root) => root.id === id)?.p;
  assert.equal(at("n1")?.x, -7.2);
  assert.equal(at("n14")?.x, -16.85);
});

for (const file of ["example/modular/container/src/serve.ts", "example/quick-start/src/index.ts"]) {
  test(`${file}: the tRPC router is in the input bay, bound to the exposures, and every card is drawn`, async () => {
    const { client } = await connectStudio();
    try {
      const listed = await client.callTool({ name: "graph" });
      const apps = (listed.structuredContent as { applications: (typeof entry & { id: string; launch?: never })[] })
        .applications;
      const app = apps.find((item) => item.file === file)!;
      const result = await client.callTool({
        name: "graph",
        arguments: { applicationId: app.id, ...(app.launch ? { launch: app.launch } : {}) },
      });
      const described = (result.structuredContent as { descriptionGraph: Graph }).descriptionGraph;
      const data = blueprintData(described, app);
      const router = described.definitions.find((node) => node.location?.name === "trpcRouter")!;
      const exposures = described.definitions.filter((node) => node.kind === "expose");

      assert.equal(data.infrastructure[`n${router.id}`]?.side, "input");
      assert.deepEqual(
        data.infrastructure[`n${router.id}`]?.bindings,
        exposures.map(({ id }) => `n${router.id}-n${id}`),
      );
      for (const { id } of exposures) {
        assert.equal(data.plugByPort[`n${id}`]?.root, `n${router.id}`);
      }
      // A card is drawn in the architecture, below one of its roots, or in one of the layers.
      const drawn = new Set<string>();
      const inCard = (id: string): void => {
        if (!drawn.has(id)) {
          drawn.add(id);
          data.N[id]!.children.forEach(inCard);
        }
      };
      const inLayer = (ref: { id: string; children: (typeof ref)[] }): void => {
        drawn.add(ref.id);
        ref.children.forEach(inLayer);
      };
      data.rootLayout.nodes.forEach(({ id }) => inCard(id));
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
