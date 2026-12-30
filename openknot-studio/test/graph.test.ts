import {
  compositionGroups,
  declaredRelations,
  refreshedDeclaration,
  selectionArguments,
  selectionKey,
  targetKinds,
} from "../src/graph.ts";
import type { Graph, GraphNode } from "../src/graph.ts";
import assert from "node:assert/strict";
import { test } from "node:test";

const node = (id: number, kind: string): GraphNode => ({
  id,
  kind,
  names: [kind],
  binding: "implementation",
  lifetime: "singleton",
  dependencies: [],
  references: [],
  decorations: [],
});

test("repeated references keep named relations and each distinct composition member in declaration order", () => {
  const group = node(1, "composition");
  group.sections = [
    {
      name: "uses",
      entries: [
        { name: "first", id: 2 },
        { name: "second", id: 2 },
      ],
    },
    { name: "members", entries: [{ name: "third", id: 3 }] },
  ];
  group.references = [3, 2, 4, 4];
  group.members = [3, 4, 2, 2];
  assert.deepEqual(declaredRelations(undefined, group), [
    { id: 2, relation: "uses" },
    { id: 2, relation: "uses" },
    { id: 3, relation: "members" },
    { id: 4, relation: "reference" },
    { id: 4, relation: "members" },
    { id: 2, relation: "members" },
  ]);
});

test("deep composition is bounded", () => {
  const definitions = Array.from({ length: 40 }, (_, index) => node(index + 1, index === 0 ? "model" : "unit"));
  for (let index = 0; index < definitions.length - 1; index++) {
    definitions[index]!.references = [index + 2];
  }
  const graph: Graph = { definitions, problems: [] };
  let branch = compositionGroups(graph)[0]!.branches[0]!;
  while (branch.children.length) {
    branch = branch.children[0]!;
  }
  assert.equal(branch.truncated, true);
});

test("refresh tracks declarations through line moves and rejects missing or ambiguous identities", () => {
  const first = {
    ...node(1, "command"),
    names: ["same"],
    location: { file: "/a.ts", line: 1, uri: "file:///a.ts#L1", declaration: "first", body: "command(one)" },
  };
  const other = { ...first, id: 2, location: { ...first.location, line: 2, declaration: "second" } };
  const moved = { ...first, id: 3, location: { ...first.location, line: 9 } };
  const graph = (definitions: GraphNode[]): Graph => ({ definitions, problems: [] });
  assert.equal(refreshedDeclaration(first, graph([other, moved])), moved);
  assert.equal(refreshedDeclaration(first, graph([other])), undefined);
  assert.equal(refreshedDeclaration(first, graph([moved]), graph([first, { ...first, id: 7 }])), undefined);
  assert.equal(refreshedDeclaration(first, graph([moved, { ...moved, id: 4 }])), undefined);
});

test("composition uses only declared edges, keeps shared nodes and terminates cycles", () => {
  const exposure = node(1, "expose");
  const listener = node(2, "listener");
  const handler = node(3, "command");
  const operation = node(4, "operation");
  const isolated = node(5, "unit");
  exposure.dependencies = [
    { name: "handler", id: 3, optional: false },
    { name: "unknown", optional: false },
  ];
  listener.dependencies = [{ name: "handler", id: 3, optional: false }];
  handler.dependencies = [{ name: "action", id: 4, optional: false }];
  operation.references = [3];
  const groups = compositionGroups({
    definitions: [exposure, listener, handler, operation, isolated],
    problems: [],
  });
  assert.deepEqual(
    groups.map((group) => group.kind),
    ["exposures", "listeners", "other"],
  );
  const first = groups[0]!.branches[0]!;
  assert.equal(first.children.length, 1);
  assert.equal(first.children[0]!.relation, "handler");
  assert.equal(first.children[0]!.children[0]!.node.id, 4);
  assert.equal(first.children[0]!.children[0]!.children[0]!.cycle, true);
  assert.equal(groups[1]!.branches[0]!.children[0]!.node.id, 3);
  assert.equal(groups[2]!.branches[0]!.node.id, 5);
});

test("a plug that references a listener is nested as its adapter", () => {
  const listener = node(1, "listener");
  listener.sections = [{ name: "handler", entries: [] }];
  const plug = node(2, "plug");
  const service = node(3, "unit");
  plug.references = [listener.id];
  plug.dependencies = [{ name: "service", id: service.id, optional: false }];
  const groups = compositionGroups({ definitions: [plug, listener, service], problems: [] });
  const adapter = groups
    .find((group) => group.kind === "listeners")
    ?.branches[0]?.children.find((child) => child.node.id === plug.id);
  assert.equal(adapter?.relation, "adapter");
  assert.deepEqual(
    adapter?.children.map((child) => child.node.id),
    [service.id],
  );
  assert.ok(!groups.find((group) => group.kind === "other")?.branches.some((branch) => branch.node.id === plug.id));
});

test("review: a connector opened as a root retains its intake", () => {
  const intake = node(1, "listener");
  intake.names = ["actualListener"];
  const plug = node(2, "plug");
  plug.names = ["actualPlug"];
  plug.references = [intake.id];
  plug.sections = [];
  const graph: Graph = { definitions: [intake, plug], problems: [] };
  const branch = compositionGroups(graph, { roots: [plug.id] })[0]!.branches[0]!;
  assert.equal(branch.node.id, plug.id);
  assert.ok(branch.children.some((child) => child.node.id === intake.id));
});

test("targetKinds lists flow then behavior without app", () => {
  assert.deepEqual(targetKinds, ["flow", "behavior"]);
});

test("a selection is the target, and the container of a Flow when it has one", () => {
  const flow = "static:flow:a.ts:f:1";
  const container = "static:app:src/main.ts:server:1";
  assert.equal(selectionKey({ applicationId: flow }), flow);
  assert.notEqual(selectionKey({ applicationId: flow, container }), selectionKey({ applicationId: flow }));
  assert.notEqual(
    selectionKey({ applicationId: flow, container }),
    selectionKey({ applicationId: flow, container: `${container}2` }),
  );
  assert.deepEqual(selectionArguments({ applicationId: flow }), { applicationId: flow });
  assert.deepEqual(selectionArguments({ applicationId: flow, container }), { applicationId: flow, container });
  // What the page selects carries a label, which the tools do not take.
  const labelled = { applicationId: flow, container, label: "flow" };
  assert.deepEqual(selectionArguments(labelled), { applicationId: flow, container });
});
