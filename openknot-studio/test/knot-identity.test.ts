import type { Graph, GraphNode } from "../src/graph.ts";
import { blueprintData } from "../src/ui/blueprint-data.ts";
import { nodeIdentities } from "../src/ui/blueprint-data/identity.ts";
import { staticTargets } from "./fixtures/workspace.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

/** A node that has no declaration, as the nodes of a graph that is not read from source are. */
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
const graphOf = (definitions: GraphNode[]): Graph => ({ root: "/work", definitions, problems: [] });

/** The identity of each knot, by the ID of the knot. */
const identities = (graph: Graph) =>
  Object.fromEntries(Object.entries(blueprintData(graph, entry).N).map(([id, knot]) => [id, knot.identity]));

// The plug `writers` binds two writers, which a command requires; an operation publishes an event, raises an error and uses a model,
// and another uses none.
const definitions = [
  node(1, "writer", "logWriter"),
  node(2, "writer", "roleWriter"),
  node(3, "command", "save", [1, 2]),
  node(4, "plug", "writers", [], { references: [1, 2] }),
  node(5, "operation", "rename", [], {
    events: [{ type: "RoleRenamed" }],
    raises: [{ type: "Gone", expected: true }],
    models: [{ name: "Role" }],
  }),
  node(6, "operation", "touch"),
];

test("a binding knot is not its plug or the other bindings, and is told by both of what it binds", () => {
  const found = identities(graphOf(definitions));
  const [plug, first, second, logWriter, roleWriter] = [found.n4, found["n4-n1"], found["n4-n2"], found.n1, found.n2];
  assert.equal(new Set([plug, first, second, logWriter, roleWriter]).size, 5);
  assert.ok(first!.startsWith("binding:") && first!.includes("->"), first);
  assert.ok(first!.includes(plug!) && first!.includes(logWriter!), first);
  assert.ok(second!.includes(plug!) && second!.includes(roleWriter!), second);
});

test("the knot of an event, an error and a model is its kind and its name, and a group knot is its key", () => {
  const found = identities(graphOf(definitions));
  assert.equal(found["event:RoleRenamed"], "event:RoleRenamed");
  assert.equal(found["error:Gone"], "error:Gone");
  assert.equal(found["model:Role"], "model:Role");
  assert.equal(found["group:no-model"], "group:no-model");
});

test("two compositions that are told only by what they compose and of whom are not the same, and neither are twins in a place", () => {
  const nodes = [
    node(1, "guard", "access"),
    node(2, "guard", "audit"),
    node(3, "composition", "compose", [], { composition: "reader", members: [1] }),
    node(4, "composition", "compose", [], { composition: "writer", members: [1] }),
    node(5, "composition", "compose", [], { composition: "reader", members: [2] }),
    // The same by all of it, at other lines of their file: told apart by where they are.
    node(6, "guard", "twin", [], {
      location: { file: "/work/src/twin.ts", line: 10, column: 1, uri: "u", source: "x" },
    }),
    node(7, "guard", "twin", [], {
      location: { file: "/work/src/twin.ts", line: 20, column: 1, uri: "u", source: "x" },
    }),
    // And at the same place, which they are one knot of: they have one identity.
    node(8, "guard", "same", [], {
      location: { file: "/work/src/same.ts", line: 5, column: 1, uri: "u", source: "x" },
    }),
    node(9, "guard", "same", [], {
      location: { file: "/work/src/same.ts", line: 5, column: 1, uri: "u", source: "x" },
    }),
  ];
  const found = identities(graphOf(nodes));
  assert.equal(new Set([found.n3, found.n4, found.n5]).size, 3);
  assert.notEqual(found.n6, found.n7);
  assert.equal(found.n8, found.n9);
  assert.notEqual(found.n8, found.n6);
  // What they are does not depend on the order that the graph lists them in, nor on the numbers that they have.
  assert.deepEqual(identities(graphOf([...nodes].reverse())), found);
  assert.deepEqual(identities(graphOf(definitions.slice().reverse())), identities(graphOf(definitions)));
});

test("the compositions of the Quick Start, `reader.compose` and `writer.compose`, are not the same knot", async () => {
  const root = fileURLToPath(new URL("../../example/quick-start", import.meta.url));
  const target = (await staticTargets(root)).find(
    (item) => item.application.file === "src/index.ts" && item.application.id.startsWith("static:app:"),
  );
  assert.ok(target);
  const compositions = target.graph.definitions.filter((item) => item.kind === "composition");
  const reader = compositions.find((item) => item.composition === "reader");
  const writer = compositions.find((item) => item.composition === "writer");
  assert.ok(reader && writer);
  const data = blueprintData(target.graph, target.application);
  assert.notEqual(data.N[`n${reader.id}`]?.identity, data.N[`n${writer.id}`]?.identity);
  // Every knot of the graph has an identity of its own, so that a comment is on one knot and is found on it again.
  const knots = Object.values(data.N).map((knot) => knot.identity);
  assert.equal(new Set(knots).size, knots.length, "an identity is shared");
});

test("only nodes that have no declaration and are the same in the same place are ambiguous, and nodes that share a declaration are not", () => {
  const same = (id: number, name: string) =>
    node(id, "guard", name, [], { location: { file: "/work/src/same.ts", line: 5, column: 1, uri: "u", source: "x" } });
  const declared = (id: number) =>
    node(id, "model", "Role", [], {
      location: {
        file: "/work/src/role.ts",
        line: 3,
        uri: "u",
        source: "x",
        declaration: JSON.stringify(["[]", "Role"]),
      },
    });
  const data = blueprintData(
    graphOf([same(1, "twin"), same(2, "twin"), declared(3), declared(4), node(5, "guard", "alone")]),
    entry,
  );
  assert.deepEqual(
    Object.entries(data.N)
      .filter(([, knot]) => knot.ambiguous)
      .map(([id]) => id),
    ["n1", "n2"],
  );
  // The model is declared once, and the graph has a node for each call that uses it: one subject, with one identity.
  assert.equal(data.N.n3?.identity, data.N.n4?.identity);
  assert.equal(data.N.n3?.ambiguous, undefined);
  assert.equal(data.N.n4?.ambiguous, undefined);
});

test("in the Behavior of the Modular example the Role and Log knots are one subject each, and no knot is ambiguous", async () => {
  const root = fileURLToPath(new URL("../../example/modular", import.meta.url));
  const targets = await staticTargets(root);
  const flagged: string[] = [];
  for (const target of targets) {
    const data = blueprintData(target.graph, target.application);
    flagged.push(
      ...Object.values(data.N)
        .filter((knot) => knot.ambiguous)
        .map((knot) => `${target.application.name}: ${knot.name}`),
    );
  }
  assert.deepEqual(flagged, []);

  const behavior = targets.find((item) => item.application.name === "behavior");
  assert.ok(behavior);
  const data = blueprintData(behavior.graph, behavior.application);
  for (const name of ["Role", "Log"]) {
    const knots = Object.values(data.N).filter((knot) => knot.type === "Model" && knot.name === name);
    // The roots of a package share what they declare: a model that two operations use is one node, and one knot.
    assert.equal(knots.length, 1, `${name} has one knot`);
    assert.equal(knots[0]!.ambiguous, undefined);
  }
});

test("a graph of 8 layers of 8 compositions that have no declaration is told in under 100 ms, and short", () => {
  const layers = 8;
  const width = 8;
  const nodes: GraphNode[] = [];
  for (let layer = 0; layer < layers; layer++) {
    for (let i = 0; i < width; i++) {
      const id = layer * width + i + 1;
      const members = layer === layers - 1 ? [] : Array.from({ length: width }, (_, j) => (layer + 1) * width + j + 1);
      nodes.push(
        node(id, layer === layers - 1 ? "guard" : "composition", "node", [], { composition: "reader", members }),
      );
    }
  }
  const graph = graphOf(nodes);
  const start = performance.now();
  const { identityOf } = nodeIdentities(graph);
  const elapsed = performance.now() - start;
  assert.ok(elapsed < 100, `${elapsed} ms`);
  for (const item of nodes) {
    assert.ok(identityOf(item)!.length < 1000, `${identityOf(item)!.length} characters`);
  }
});
