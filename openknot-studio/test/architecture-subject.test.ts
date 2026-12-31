import type { ArchitectureKnot } from "../src/architecture.ts";
import { conformance, resolveKnots } from "../src/architecture.ts";
import type { ObservedNode } from "../src/blueprint-diff.ts";
import { indexReferences } from "../src/code-coverage.ts";
import type { Graph, GraphNode } from "../src/graph.ts";
import { nodeIdentity } from "../src/identity.ts";
import { planContext, validatePlan } from "../src/plan.ts";
import { texts } from "../src/texts/index.ts";
import { sides, strays } from "./fixtures/conformance.ts";
import { unconnectedModel } from "./fixtures/declared.ts";
import { judge, seen } from "./fixtures/observed.ts";
import { resolveIn } from "./fixtures/plan.ts";
import type { AskedKnot } from "./fixtures/plan.ts";
import { staticTargets } from "./fixtures/workspace.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const noReferences = indexReferences({ reserved: [], declarations: [] });

/** A model declared in a file; the graph has a node for each use of the declaration. */
const model = (id: number, file: string, declaration: string): GraphNode => ({
  id,
  kind: "model",
  names: ["Role"],
  binding: "unknown",
  lifetime: "unknown",
  dependencies: [],
  references: [],
  decorations: [],
  location: {
    file: `/work/${file}`,
    line: 3,
    uri: `file:///work/${file}#L3`,
    source: "x",
    declaration: JSON.stringify(["[]", declaration]),
  },
});
const graphOf = (definitions: GraphNode[]): Graph => ({ root: "/work", definitions, problems: [] });
const modify = (identity: string): AskedKnot => ({
  action: "modify",
  kind: "model",
  name: "Role",
  description: "d",
  target: { identity },
});

test("a declaration that the graph has as two nodes is one subject: a knot of it resolves once", () => {
  const graph = graphOf([model(1, "role.ts", "Role"), model(2, "role.ts", "Role")]);
  const identity = nodeIdentity(graph.definitions[0]!, graph.root)!;
  assert.equal(nodeIdentity(graph.definitions[1]!, graph.root), identity);

  const result = resolveIn(graph, [modify(identity)]);
  assert.ok("knots" in result, JSON.stringify(result));
  assert.equal(result.knots.length, 1);
  assert.deepEqual(result.knots[0]?.target, { kind: "model", name: "Role", identity });
});

test("the identity of one of two declarations of a name means that one alone", () => {
  const graph = graphOf([model(1, "role.ts", "Role"), model(2, "other.ts", "Role")]);
  const identity = nodeIdentity(graph.definitions[1]!, graph.root)!;
  const result = resolveIn(graph, [modify(identity)]);
  assert.ok("knots" in result, JSON.stringify(result));
  assert.equal(result.knots[0]?.target?.identity, identity);
});

test("two knots named check can be linked by identity, while a link by knot name is ambiguous", () => {
  const guard = (id: number, file: string) => ({ ...model(id, file, "check"), kind: "guard", names: ["check"] });
  const user = guard(1, "user.ts");
  const admin = guard(2, "admin.ts");
  const exposure: GraphNode = {
    ...model(3, "routes.ts", "existingExposure"),
    kind: "expose",
    names: ["existingExposure"],
    dependencies: [{ id: user.id, name: "guards", optional: false }],
  };
  const graph = graphOf([user, admin, exposure]);
  const targets = [user, admin].map((node) => ({ identity: nodeIdentity(node, graph.root)! }));
  const guards: AskedKnot[] = targets.map((target) => ({
    action: "modify",
    kind: "guard",
    name: "check",
    description: "d",
    target,
  }));
  const add: AskedKnot = { action: "add", kind: "expose", name: "newExposure", description: "d" };
  const links = targets.map((to) => ({ relation: "guards", to }));
  const result = resolveIn(graph, [guards[0]!, { ...add, links }, guards[1]!]);
  assert.ok("knots" in result, JSON.stringify(result));
  assert.deepEqual(
    result.knots[1]?.links.map(({ to }) => "identity" in to && to.identity),
    targets.map(({ identity }) => identity),
  );

  const byName = resolveIn(graph, [...guards, { ...add, links: [{ relation: "guards", to: "check" }] }]);
  assert.ok("errors" in byName);
  assert.deepEqual(
    byName.errors.map(({ knot }) => knot),
    [2],
  );
  const [error] = byName.errors;
  assert.ok(error && "message" in error);
  assert.equal(error.message, texts.architecture.ambiguousKnot("check"));
});

test("in the Behavior of the Modular example a knot that names Role or Log by identity is accepted once", async () => {
  const root = fileURLToPath(new URL("../../example/modular", import.meta.url));
  const behavior = (await staticTargets(root)).find((item) => item.application.name === "behavior");
  assert.ok(behavior);
  const { graph } = behavior;
  for (const name of ["Role", "Log"]) {
    const nodes = [...(graph.app ? [graph.app] : []), ...graph.definitions].filter(
      (node) => node.kind === "model" && (node.location?.name ?? node.names.join(", ")) === name,
    );
    // The roots of a package share what they declare: a model that two operations use is one node.
    assert.equal(nodes.length, 1, `${name} has one node`);
    const identity = nodeIdentity(nodes[0]!, graph.root)!;
    const result = resolveIn(graph, [
      { action: "modify", kind: "model", name, description: "d", target: { identity } },
    ]);
    assert.ok("knots" in result, JSON.stringify(result));
    assert.equal(result.knots.length, 1);
    assert.equal(result.knots[0]?.target?.identity, identity);
  }
});

const knot = (
  action: ArchitectureKnot["action"],
  kind: string,
  name: string,
  rest: Partial<ArchitectureKnot> = {},
): ArchitectureKnot => ({ action, kind, name, description: "d", links: [], ...rest });
const role = { kind: "model", name: "Role", identity: "role" };

test("a declaration that a patch adds as two nodes is one added node: its knot is realised and nothing is unexpected", () => {
  const result = judge(
    [knot("add", "model", "Audit")],
    [seen("a:0", "model", "Audit", "added", "audit"), seen("a:1", "model", "Audit", "added", "audit")],
  );
  assert.deepEqual(result.knots, [{ action: "add", kind: "model", name: "Audit", status: "realised", missing: [] }]);
  assert.deepEqual(strays(result), []);
});

test("added nodes of one kind and name that are of different declarations are still ambiguous", () => {
  const result = judge(
    [knot("add", "model", "Audit")],
    [seen("a:0", "model", "Audit", "added", "one"), seen("b:0", "model", "Audit", "added", "two")],
  );
  assert.equal(result.knots[0]?.status, "missing");
  assert.deepEqual(result.knots[0]?.missing, ["2 added nodes have this kind and name"]);
  assert.equal(strays(result).length, 2);
});

test("a link to an existing declaration ends at the use of it that the patch adds, which is not unexpected", () => {
  const result = judge(
    [knot("add", "operation", "renameRoleOp", { links: [{ relation: "models", to: role }] })],
    [
      seen("op:0", "operation", "renameRoleOp", "added", "renameRoleOp"),
      seen("role:0", "model", "Role", "unchanged", "role"),
      seen("role:1", "model", "Role", "added", "role"),
    ],
    [{ from: "op:0", relation: "models", to: "role:1" }],
  );
  assert.deepEqual(result.knots[0]?.missing, []);
  assert.equal(result.knots[0]?.status, "realised");
  assert.deepEqual(strays(result), []);

  // Without a link in the graph that the patch makes, the knot is not realised.
  const bare = judge(
    [knot("add", "operation", "renameRoleOp", { links: [{ relation: "models", to: role }] })],
    [
      seen("op:0", "operation", "renameRoleOp", "added", "renameRoleOp"),
      seen("role:0", "model", "Role", "unchanged", "role"),
    ],
  );
  assert.equal(bare.knots[0]?.status, "missing");
});

test("a plan that changes a node that nothing declares is judged by the identity that the plan named it by", () => {
  const lookup: GraphNode = {
    id: 1,
    kind: "query",
    names: ["roleLookup"],
    binding: "unknown",
    lifetime: "unknown",
    decorations: [],
    references: [],
    dependencies: [],
    location: { file: "/work/src/role.ts", line: 1, uri: "file:///work/src/role.ts#L1" },
  };
  const context = planContext(graphOf([lookup]));
  const named = [...context.byIdentity].find(([, node]) => node === lookup)?.[0];
  assert.ok(named && nodeIdentity(lookup, "/work") === undefined);
  const plan = validatePlan(context, [
    {
      status: "modify",
      kind: "query",
      name: "roleLookup",
      identity: named,
      description: "Looks up more.",
      links: [],
    },
  ]);
  assert.ok("architecture" in plan, JSON.stringify(plan));
  // The knot is of the node, and it is kept for the check of the patch.
  assert.deepEqual(
    plan.architecture.map(({ action, target }) => [action, target?.identity]),
    [["modify", named]],
  );
  const changed = judge(plan.architecture, [seen("q:0", "query", "roleLookup", "modified", named)]);
  assert.equal(changed.knots[0]?.status, "realised");
  assert.deepEqual(strays(changed), []);
  const untouched = judge(plan.architecture, [seen("q:0", "query", "roleLookup", "unchanged", named)]);
  assert.deepEqual(untouched.knots[0]?.missing, ["a change of the node"]);
});

test("a modify knot of a declaration is realised when a node that it had is changed, and a use that is added or removed is no change of it", () => {
  const target = role;
  const changed = judge(
    [knot("modify", "model", "Role", { target })],
    [seen("role:0", "model", "Role", "modified", "role"), seen("role:1", "model", "Role", "unchanged", "role")],
  );
  assert.equal(changed.knots[0]?.status, "realised");
  assert.deepEqual(strays(changed), []);

  // A use that the patch adds says nothing of whether the declaration changed, and is unexpected: no knot makes it.
  const used = judge(
    [knot("modify", "model", "Role", { target })],
    [seen("role:0", "model", "Role", "unchanged", "role"), seen("role:1", "model", "Role", "added", "role")],
  );
  assert.deepEqual(used.knots[0]?.missing, ["a change of the node"]);
  assert.equal(strays(used).length, 1);

  // Nor does a use that the patch removes.
  const dropped = judge(
    [knot("modify", "model", "Role", { target })],
    [seen("role:0", "model", "Role", "unchanged", "role"), seen("role:1", "model", "Role", "deleted", "role")],
  );
  assert.deepEqual(dropped.knots[0]?.missing, ["a change of the node"]);

  const untouched = judge(
    [knot("modify", "model", "Role", { target })],
    [seen("role:0", "model", "Role", "unchanged", "role"), seen("role:1", "model", "Role", "unchanged", "role")],
  );
  assert.deepEqual(untouched.knots[0]?.missing, ["a change of the node"]);

  const gone = judge(
    [knot("modify", "model", "Role", { target })],
    [seen("role:0", "model", "Role", "deleted", "role"), seen("role:1", "model", "Role", "deleted", "role")],
  );
  assert.deepEqual(gone.knots[0]?.missing, ["the node is removed"]);
});

const op = (name: string, links: ArchitectureKnot["links"] = []) => knot("add", "operation", name, { links });
const models = [{ relation: "models", to: role }];

test("many operations share Role and only the use without a matching link is unexpected", () => {
  const names = Array.from({ length: 4000 }, (_, i) => `operation${i}`);
  const nodes = [
    seen("role", "model", "Role", "unchanged", "role"),
    ...names.flatMap((name) => [
      seen(name, "operation", name, "added", name),
      seen(`role:${name}`, "model", "Role", "added", "role"),
    ]),
    seen("extra", "model", "Role", "added", "role"),
  ];
  const result = judge(
    names.map((name) => op(name, models)),
    nodes,
    names.map((from) => ({ from, relation: "models", to: `role:${from}` })),
  );
  assert.deepEqual(result.missing, []);
  assert.equal(strays(result).length, 1);
  assert.match(strays(result)[0]!, /Role/);
});

test("a use of Role that no knot makes is unexpected, though another knot links to Role and makes one", () => {
  const result = judge(
    [op("aOp", models), op("bOp")],
    [
      seen("a:0", "operation", "aOp", "added", "aOp"),
      seen("b:0", "operation", "bOp", "added", "bOp"),
      seen("role:0", "model", "Role", "unchanged", "role"),
      seen("role:1", "model", "Role", "added", "role"),
      seen("role:2", "model", "Role", "added", "role"),
    ],
    [
      { from: "a:0", relation: "models", to: "role:1" },
      { from: "b:0", relation: "models", to: "role:2" },
    ],
  );
  assert.deepEqual(result.knots[0]?.missing, []);
  assert.deepEqual(strays(result), ["added model Role (src/role.ts)"]);
});

test("a preserved link from createRole cannot excuse a new use of Role from updateRole", () => {
  const knots = [
    knot("modify", "operation", "createRole", {
      target: { kind: "operation", name: "createRole", identity: "createRole" },
      links: models,
    }),
    knot("modify", "operation", "updateRole", {
      target: { kind: "operation", name: "updateRole", identity: "updateRole" },
    }),
  ];
  const nodes = [
    seen("create:0", "operation", "createRole", "modified", "createRole"),
    seen("update:0", "operation", "updateRole", "modified", "updateRole"),
    seen("role:0", "model", "Role", "unchanged", "role"),
    seen("role:1", "model", "Role", "added", "role"),
  ];
  const before = [{ from: "create:0", relation: "models", to: "role:0" }];
  // The target keys can swap across the patch when the graph visits the uses in a different order.
  for (const [kept, added] of [
    ["role:0", "role:1"],
    ["role:1", "role:0"],
  ] as const) {
    const links = [
      { from: "create:0", relation: "models", to: kept },
      { from: "update:0", relation: "models", to: added },
    ];
    const result = judge(knots, nodes, links, before);
    const notPlanned = texts.architecture.missing(
      "modify",
      "operation",
      "updateRole",
      texts.architecture.unplannedLink("models", "Role"),
    );
    assert.deepEqual(result.missing, [notPlanned]);
    assert.deepEqual(strays(result), ["added model Role (src/role.ts)"]);

    const extraUse = seen("role:2", "model", "Role", "added", "role");
    const extraLink = { from: "create:0", relation: "models", to: extraUse.key };
    const withExtra = judge(knots, [...nodes, extraUse], [extraLink, ...links], before);
    assert.deepEqual(withExtra.missing, [notPlanned]);
    assert.deepEqual(strays(withExtra), ["added model Role (src/role.ts)"]);
  }
});

test("a use of Role that a modify knot does not make is unexpected, though the knot realises the change of Role", () => {
  const result = judge(
    [knot("modify", "model", "Role", { target: role }), op("bOp")],
    [
      seen("role:0", "model", "Role", "modified", "role"),
      seen("role:1", "model", "Role", "added", "role"),
      seen("b:0", "operation", "bOp", "added", "bOp"),
    ],
    [{ from: "b:0", relation: "models", to: "role:1" }],
  );
  assert.equal(result.knots[0]?.status, "realised");
  assert.deepEqual(strays(result), ["added model Role (src/role.ts)"]);
});

test("a modify knot of Role is not realised by a use that another knot adds, and the use is the end of that knot's link", () => {
  const result = judge(
    [op("renameRoleOp", models), knot("modify", "model", "Role", { target: role })],
    [
      seen("op:0", "operation", "renameRoleOp", "added", "renameRoleOp"),
      seen("role:0", "model", "Role", "unchanged", "role"),
      seen("role:1", "model", "Role", "added", "role"),
    ],
    [{ from: "op:0", relation: "models", to: "role:1" }],
  );
  assert.deepEqual(result.knots[0]?.missing, []);
  assert.deepEqual(result.knots[1]?.missing, ["a change of the node"]);
  assert.deepEqual(strays(result), []);
});

test("a modify knot of Role that changes it is realised with the use that another knot links to, and nothing is unexpected", () => {
  const result = judge(
    [op("renameRoleOp", models), knot("modify", "model", "Role", { target: role })],
    [
      seen("op:0", "operation", "renameRoleOp", "added", "renameRoleOp"),
      seen("role:0", "model", "Role", "modified", "role"),
      seen("role:1", "model", "Role", "added", "role"),
    ],
    [{ from: "op:0", relation: "models", to: "role:1" }],
  );
  assert.deepEqual(
    result.knots.map(({ status }) => status),
    ["realised", "realised"],
  );
  assert.deepEqual(strays(result), []);
});

test("a use that the patch adds is excused by the count of links that end at its declaration, whichever order the exports are in", () => {
  const nodes = (order: "new first" | "old first") => [
    seen("op:0", "operation", "renameRoleOp", "added", "renameRoleOp"),
    // The graph pairs the nodes of a declaration across the patch by their order: the node that is added is the first or the
    // second of the declaration, whichever of the old use and the new one is exported first.
    seen("role:0", "model", "Role", order === "new first" ? "unchanged" : "added", "role"),
    seen("role:1", "model", "Role", order === "new first" ? "added" : "unchanged", "role"),
  ];
  for (const [order, to] of [
    ["new first", "role:0"],
    ["new first", "role:1"],
    ["old first", "role:0"],
    ["old first", "role:1"],
  ] as const) {
    const result = judge([op("renameRoleOp", models)], nodes(order), [{ from: "op:0", relation: "models", to }]);
    assert.deepEqual(result.knots[0]?.missing, [], `${order}, ${to}`);
    assert.deepEqual(strays(result), [], `${order}, ${to}`);
  }

  // A link counts once: a use beyond the links that end at the declaration is no knot's.
  const surplus = judge(
    [op("renameRoleOp", models)],
    [
      seen("op:0", "operation", "renameRoleOp", "added", "renameRoleOp"),
      seen("role:0", "model", "Role", "unchanged", "role"),
      seen("role:1", "model", "Role", "added", "role"),
      seen("role:2", "model", "Role", "added", "role"),
    ],
    [{ from: "op:0", relation: "models", to: "role:0" }],
  );
  assert.deepEqual(strays(surplus), ["added model Role (src/role.ts)"]);
});

test("a link that names Role by the knot of it ends at the use of Role that the patch adds, as one by identity does", () => {
  const byName = [{ relation: "models", to: { knot: "Role" } }];
  const result = judge(
    [op("renameRoleOp", byName), knot("modify", "model", "Role", { target: role })],
    [
      seen("op:0", "operation", "renameRoleOp", "added", "renameRoleOp"),
      seen("role:0", "model", "Role", "modified", "role"),
      seen("role:1", "model", "Role", "added", "role"),
    ],
    [{ from: "op:0", relation: "models", to: "role:1" }],
  );
  assert.deepEqual(
    result.knots.map(({ status }) => status),
    ["realised", "realised"],
  );
  assert.deepEqual(strays(result), []);

  // The knot that it names has to be realised: a link to a knot that is missing ends nowhere.
  const missing = judge(
    [op("renameRoleOp", byName), knot("modify", "model", "Role", { target: role })],
    [
      seen("op:0", "operation", "renameRoleOp", "added", "renameRoleOp"),
      seen("role:0", "model", "Role", "unchanged", "role"),
      seen("role:1", "model", "Role", "added", "role"),
    ],
    [{ from: "op:0", relation: "models", to: "role:1" }],
  );
  assert.deepEqual(missing.knots[1]?.missing, ["a change of the node"]);
  assert.equal(missing.knots[0]?.status, "missing");
  assert.deepEqual(missing.knots[0]?.missing, [
    texts.architecture.missingLink("models", "Role"),
    texts.architecture.unplannedLink("models", "Role"),
  ]);
});

test("a changed line of a declaration that a modify knot covers is covered, though the patch adds a use of it that has its span", async (t) => {
  // A file that imports OpenKnot is one that a preview opens, as the graph does.
  const head = 'import "@openknot-ts/behavior";\n';
  const before = head + 'export const Role = { name: "a" };\n';
  const after = head + 'export const Role = { name: "b" };\n';
  const patch = [
    "diff --git a/role.ts b/role.ts",
    "--- a/role.ts",
    "+++ b/role.ts",
    "@@ -1,2 +1,2 @@",
    ` ${head.trimEnd()}`,
    `-${before.slice(head.length).trimEnd()}`,
    `+${after.slice(head.length).trimEnd()}`,
    "",
  ].join("\n");
  let result: ReturnType<typeof conformance> | undefined;
  await sides(t, { "role.ts": before }, { "role.ts": after }, (inspection) => {
    const at = (path: string, identity: string) => ({
      path,
      start: 2,
      end: 2,
      startOffset: head.length,
      endOffset: before.length - 1,
      identity,
    });
    const nodes: ObservedNode[] = [
      {
        key: "role:0",
        kind: "model",
        name: "Role",
        status: "modified",
        before: at("role.ts", "role"),
        after: at("role.ts", "role"),
      },
      // The use that the patch adds has the span of the declaration.
      { key: "role:1", kind: "model", name: "Role", status: "added", after: at("role.ts", "role") },
      {
        key: "op:0",
        kind: "operation",
        name: "renameRoleOp",
        status: "added",
        after: at("op.ts", "renameRoleOp"),
      },
    ];
    result = conformance(
      {
        knots: [knot("modify", "model", "Role", { target: role }), op("renameRoleOp", models)],
      },
      {
        nodes,
        links: [{ from: "op:0", relation: "models", to: "role:1" }],
        beforeLinks: [],
        base: { ...inspection("base"), graph: { definitions: [], problems: [] }, readerKeys: new Map() },
        preview: { ...inspection("preview"), graph: { definitions: [], problems: [] }, readerKeys: new Map() },
      },
      patch,
      [{ status: "M", path: "role.ts" }],
    );
  });
  assert.deepEqual(
    result?.knots.map(({ status }) => status),
    ["realised", "realised"],
  );
  assert.deepEqual(strays(result), []);
});

test("a remove knot needs every node that the declaration had to be removed, and a use that is added under it is unexpected", () => {
  const target = role;
  const both = judge(
    [knot("remove", "model", "Role", { target })],
    [seen("role:0", "model", "Role", "deleted", "role"), seen("role:1", "model", "Role", "deleted", "role")],
  );
  assert.equal(both.knots[0]?.status, "realised");
  assert.deepEqual(strays(both), []);

  const kept = judge(
    [knot("remove", "model", "Role", { target })],
    [seen("role:0", "model", "Role", "deleted", "role"), seen("role:1", "model", "Role", "unchanged", "role")],
  );
  assert.deepEqual(kept.knots[0]?.missing, ["the removal of the node"]);

  const added = judge(
    [knot("remove", "model", "Role", { target })],
    [seen("role:0", "model", "Role", "deleted", "role"), seen("role:1", "model", "Role", "added", "role")],
  );
  assert.equal(added.knots[0]?.status, "realised");
  assert.equal(strays(added).length, 1);
  assert.match(strays(added)[0]!, /added model Role/);
});

test("a knot of a declaration that has one node is judged as it was: add, modify and remove", () => {
  assert.equal(
    judge([knot("add", "model", "Audit")], [seen("a:0", "model", "Audit", "added", "audit")]).knots[0]?.status,
    "realised",
  );
  assert.deepEqual(judge([knot("add", "model", "Audit")], []).knots[0]?.missing, [texts.architecture.missingNode]);
  const target = role;
  assert.equal(
    judge([knot("modify", "model", "Role", { target })], [seen("role:0", "model", "Role", "modified", "role")]).knots[0]
      ?.status,
    "realised",
  );
  assert.deepEqual(
    judge([knot("modify", "model", "Role", { target })], [seen("role:0", "model", "Role", "unchanged", "role")])
      .knots[0]?.missing,
    ["a change of the node"],
  );
  assert.equal(
    judge([knot("remove", "model", "Role", { target })], [seen("role:0", "model", "Role", "deleted", "role")]).knots[0]
      ?.status,
    "realised",
  );
  assert.deepEqual(
    judge([knot("remove", "model", "Role", { target })], [seen("role:0", "model", "Role", "unchanged", "role")])
      .knots[0]?.missing,
    ["the removal of the node"],
  );
});

test("knots name the nodes by the identity that the caller gives, which a graph with nodes of its own kinds says for itself", () => {
  const { location: _location, ...declared } = model(1, "role.ts", "Role");
  const event: GraphNode = { ...declared, kind: "event", names: ["RoleEvent"] };
  const graph = graphOf([event]);
  const knot = {
    action: "modify" as const,
    kind: "event",
    name: "RoleEvent",
    description: "d",
    target: { identity: "event:RoleEvent" },
    links: [],
  };
  assert.equal(nodeIdentity(event, graph.root), undefined);

  const unnamed = resolveIn(graph, [knot]);
  assert.ok("errors" in unnamed);
  const named = resolveKnots(graph, [knot], noReferences, () => "event:RoleEvent");
  assert.ok("knots" in named, JSON.stringify(named));
  assert.deepEqual(named.knots[0]?.target, { kind: "event", name: "RoleEvent", identity: "event:RoleEvent" });
});

test("a model that nothing connects is a node: a knot that adds it exists, a knot targets it by identity, and another kind cannot take its name", async (t) => {
  const { graph, references, model } = await unconnectedModel(t);
  const identity = nodeIdentity(model, graph.root)!;
  const indexed = indexReferences(references);
  const add = (kind: string): AskedKnot => ({ action: "add", kind, name: "Organization", description: "d", links: [] });
  const messages = (result: ReturnType<typeof resolveIn>) =>
    "errors" in result ? result.errors.flatMap((error) => ("message" in error ? [error.message] : [])) : [];

  assert.deepEqual(messages(resolveIn(graph, [add("model")], indexed)), [
    texts.architecture.exists("model", "Organization"),
  ]);
  const modified = resolveIn(graph, [{ ...add("model"), action: "modify", target: { identity } }], indexed);
  assert.ok("knots" in modified);
  assert.equal(modified.knots[0]?.target?.identity, identity);
  assert.deepEqual(messages(resolveIn(graph, [add("unit")], indexed)), [texts.architecture.referenced("Organization")]);
  // The name is free once the plan takes it from the model.
  for (const leaving of [{ action: "remove" }, { action: "modify", renamed: "Company" }] as const) {
    const left = resolveIn(graph, [{ ...add("model"), ...leaving, target: { identity } }, add("unit")], indexed);
    assert.deepEqual(messages(left), []);
  }
});
