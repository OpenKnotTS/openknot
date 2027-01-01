import { withContract } from "../src/contracts.ts";
import { nodeName } from "../src/graph.ts";
import type { Graph, GraphNode } from "../src/graph.ts";
import { internalDeclarationIdentity, nodeIdentity, parseIdentity, sharedIdentity } from "../src/identity.ts";
import type { PlanKnot } from "../src/plan-knot.ts";
import {
  codedOf,
  decide,
  decisionSchema,
  graphLines,
  mergePlan,
  planContext,
  resolveStored,
  standingPlan,
  validatePlan,
} from "../src/plan.ts";
import type { PlanContext, Planned } from "../src/plan.ts";
import { knotKinds } from "../src/relations.ts";
import { texts } from "../src/texts/index.ts";
import { unconnectedModel } from "./fixtures/declared.ts";
import { judge, seen } from "./fixtures/observed.ts";
import { staticTargets } from "./fixtures/workspace.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const root = "/workspace";
const node = (id: number, kind: string, name: string, links: [string, number][] = []): GraphNode => ({
  id,
  kind,
  names: [name],
  binding: "unknown",
  lifetime: "unknown",
  decorations: [],
  references: [],
  dependencies: links.map(([name, id]) => ({ name, id, optional: false })),
  // The declaration of a node is written as the static graph writes it: the names that it declares, in a list, and how it is declared.
  location: { file: `${root}/roles.ts`, line: id, uri: "", declaration: JSON.stringify(["[]", name]) },
});
const access = node(1, "guard", "authenticated");
const legacy = node(2, "guard", "legacy");
const exposure = node(3, "expose", "roleExposure", [
  ["guards", 1],
  ["guards", 2],
  ["handler", 4],
]);
const command = node(4, "command", "renameRoleCommand", [["requirements", 5]]);
const operation = { ...node(5, "operation", "renameRoleOperation"), events: [{ type: "RoleEvent" }] };
const graph: Graph = { root, definitions: [access, legacy, exposure, command, operation], problems: [] };
const identity = (node: GraphNode) => nodeIdentity(node, root)!;
/** What the chat is told of a node: the reference that a snapshot of a graph gives it. */
const refIn = (context: PlanContext, target: GraphNode) => context.referenceOf.get(context.identityOf(target))!;
const ref = (target: GraphNode, from: Graph = graph) => refIn(planContext(from), target);
const eventRef = planContext(graph).referenceOf.get(sharedIdentity("event", "RoleEvent"))!;

type Link = { rel: string; to: string };
/** Links as a decision has them, each to one knot. */
const linksTo = (links: readonly Link[]) => links.map(({ rel, to }) => ({ rel, to: [to] }));
/** What the chat decides, as JSON that the schema takes. */
const created = (kind: string, name: string, links: Link[] = []) => ({
  status: "new",
  kind,
  names: [name],
  does: `${name} is needed for role creation.`,
  links: linksTo(links),
});
const modified = (
  node: GraphNode,
  { add = [], drop = [] }: { add?: Link[]; drop?: Link[] } = {},
  reference = ref(node),
) => ({
  status: "modify",
  identities: [reference],
  does: `${nodeName(node)} changes for role creation.`,
  add: linksTo(add),
  drop: linksTo(drop),
});
/** Why a knot goes, for the tests that do not look at it. */
const unneeded = "Removed because nothing needs it any more.";
const removed = (target: string, does: string) => ({ status: "remove", identities: [target], does });
/** What the chat decides, as the decisions are when they are read: the schema that the chat is asked by is the one that reads them. */
const said = (...decisions: object[]) => decisions.map((one) => decisionSchema.parse(one));
type Outcome = ReturnType<typeof decide>;

/** The words of a line of the graph: a word is as it is, and a JSON string is one word, which a relation may begin with. */
const words = (line: string) => line.match(/(?:"(?:[^"\\]|\\.)*"|[^\s"])+/g) ?? [];
const textOf = (word: string) => (word.startsWith('"') ? (JSON.parse(word) as string) : word);
/** A line of the graph, read back: the node that it is of, by reference, and what it says of it. */
const nodeOf = (line: string) => {
  const parts = words(line);
  const ref = parts[0]!.startsWith("#") ? parts.shift() : undefined;
  const status = ["new", "modify", "rename", "remove", "stale"].includes(parts[0]!) ? parts.shift() : undefined;
  const [kind, name, ...rest] = parts;
  return {
    ref,
    status,
    kind,
    name: textOf(name!),
    description: rest.flatMap((word) => (/^"(?:[^"\\]|\\.)*"$/.test(word) ? [textOf(word)] : [])).at(-1),
    links: rest.flatMap((word) => {
      const [, sign, rel, to] = /^([+-]?)("(?:[^"\\]|\\.)*"|[\w.$]+):(.*)$/.exec(word) ?? [];
      return rel === undefined || sign === "-"
        ? []
        : (to!.match(/"(?:[^"\\]|\\.)*"|[^,]+/g) ?? []).map((target) => ({ rel: textOf(rel), to: textOf(target) }));
    }),
  };
};

test("removals require a description and blank descriptions produce findings naming the resolved knot", () => {
  assert.equal(decisionSchema.safeParse({ status: "remove", identities: [ref(legacy)] }).success, false);
  const context = planContext(graph);
  assert.deepEqual(decide(context, [], said({ ...created("guard", "canEdit"), does: "   " })), {
    findings: [texts.plan.finding("canEdit", texts.plan.emptyDescription)],
  });
  assert.deepEqual(decide(context, [], said({ ...modified(access), does: "   " })), {
    findings: [texts.plan.finding("authenticated", texts.plan.emptyDescription)],
  });
  assert.deepEqual(decide(context, [], said(removed(ref(legacy), "  "))), {
    findings: [texts.plan.finding("legacy", texts.plan.emptyDescription)],
  });
  const added = knot("guard", "canCreateRole");
  assert.deepEqual(decide(context, [added], said(removed("canCreateRole", "   "))), {
    findings: [texts.plan.finding("canCreateRole", texts.plan.emptyDescription)],
  });
  const offeredIdentity = internalDeclarationIdentity("one.ts", ["[]", "Ledger"]);
  const offeredContext = planContext(graph, {
    reserved: [],
    declarations: [
      {
        name: "Ledger",
        identity: offeredIdentity,
        spans: [],
        readers: [],
        lexicalNames: ["Ledger"],
        usedOutsideNodes: false,
        typeOnly: true,
      },
    ],
  });
  assert.deepEqual(decide(offeredContext, [], said({ status: "modify", identities: [offeredIdentity], does: "   " })), {
    findings: [texts.plan.finding("Ledger", texts.plan.emptyDescription)],
  });
  const staleIdentity = internalDeclarationIdentity("types.ts", ["Ledger"]);
  const staleHead: PlanKnot[] = [
    {
      status: "modify",
      kind: "declaration",
      name: "Ledger",
      identity: staleIdentity,
      description: "Updates it.",
      links: [],
    },
  ];
  assert.deepEqual(decide(context, staleHead, said(removed(staleIdentity, "   "))), {
    findings: [texts.plan.finding("Ledger", texts.plan.emptyDescription)],
  });
});
test("the description of a knot is kept without the spaces around it, whatever the status of the knot", () => {
  const context = planContext(graph);
  const outcome = decide(
    context,
    [],
    said(
      { ...created("guard", "canEdit"), does: "  Checks who may edit.  " },
      {
        ...modified(exposure, { drop: [{ rel: "guards", to: ref(legacy) }] }),
        does: "\n Checks the role. \t",
      },
      removed(ref(legacy), "  Removed because canEdit checks it.  "),
    ),
  );
  assert.ok("knots" in outcome, JSON.stringify(outcome));
  assert.deepEqual(
    outcome.knots.map(({ status, name, description }) => [status, name, description]),
    [
      ["new", "canEdit", "Checks who may edit."],
      ["modify", "roleExposure", "Checks the role."],
      ["remove", "legacy", "Removed because canEdit checks it."],
    ],
  );
});

/** What is decided comes to, with the plan read in the graph as it is now. */
const check = (knots: object[], { head = [], current = graph }: { head?: PlanKnot[]; current?: Graph } = {}) => {
  const context = planContext(current);
  return decide(context, resolveStored(context, head), said(...knots));
};
const planOf = (outcome: Outcome) => {
  assert.ok("knots" in outcome, JSON.stringify(outcome));
  return outcome;
};
const findingsOf = (outcome: Outcome) => {
  assert.ok("findings" in outcome, JSON.stringify(outcome));
  return outcome.findings;
};
const knot = (kind: string, name: string, changes: Partial<PlanKnot> = {}): PlanKnot => ({
  status: "new",
  kind,
  name,
  description: `${name} is needed for role creation.`,
  links: [],
  ...changes,
});

/** What a list of links comes to as a set: the order of the relations of a line is its own. */
const linkSet = (links: { rel: string; to: string }[]) =>
  [...new Set(links.map(({ rel, to }) => `${rel} ${to}`))].sort();

test("Plan lists the plan as it stands, by reference in the lines of the graph", async () => {
  const head = [
    knot("guard", "authenticated", {
      status: "modify",
      identity: identity(access),
      links: [{ rel: "requirements", to: identity(command) }],
    }),
    knot("guard", "canCreateRole", { links: [{ rel: "guards", to: identity(access) }] }),
  ];
  const lines = graphLines(planContext(graph), head);
  assert.equal(lines.filter((line) => nodeOf(line).name === "authenticated").length, 1);
  assert.equal(lines.filter((line) => nodeOf(line).name === "canCreateRole").length, 1);
  assert.match(
    lines.find((line) => nodeOf(line).name === "authenticated")!,
    new RegExp(`^${ref(access)} modify `),
  );
  assert.match(
    lines.find((line) => nodeOf(line).name === "canCreateRole")!,
    /^new guard /,
  );
  assert.deepEqual(nodeOf(lines.find((line) => nodeOf(line).name === "canCreateRole")!).links, [
    { rel: "guards", to: ref(access) },
  ]);
  assert.equal(lines.join("\n").includes(identity(access)), false);
  assert.ok(graphLines(planContext(graph), []).some((line) => line.startsWith(`${ref(access)} guard authenticated `)));
});

test("Plan renders a removed knot's description in the graph lines", async () => {
  const description = "Removed because canCreateRole now checks role permissions.";
  const head = [
    knot("guard", "legacy", {
      status: "remove",
      identity: identity(legacy),
      description,
    }),
  ];
  const lines = graphLines(planContext(graph), head);
  const line = lines.find((entry) => nodeOf(entry).name === "legacy")!;
  assert.equal(line, `${ref(legacy)} remove guard legacy @roles.ts:2 ${JSON.stringify(description)}`);
  assert.equal(nodeOf(line).description, description);
});

test("Plan shows a dropped code link only in a minus group", async () => {
  const head = [
    knot("expose", "roleExposure", {
      status: "modify",
      identity: identity(exposure),
      links: [
        { rel: "guards", to: identity(access) },
        { rel: "handler", to: identity(command) },
      ],
    }),
  ];
  const lines = graphLines(planContext(graph), head);
  const line = lines.find((entry) => nodeOf(entry).name === "roleExposure")!;
  assert.ok(line.includes(`-guards:${ref(legacy)}`));
  assert.equal(line.split(ref(legacy)).length - 1, 1);
  assert.ok(!nodeOf(line).links.some(({ to }) => to === ref(legacy)));
});

test("an untouched line keeps bare references with or without an unrelated knot", async () => {
  const context = planContext(graph);
  const first = graphLines(context, []);
  const second = graphLines(context, [knot("guard", "newGuard")]);
  const lineOf = (lines: string[]) => lines.find((line) => nodeOf(line).name === "roleExposure")!;
  assert.ok(lineOf(first).includes(`guards:${ref(access)},${ref(legacy)}`));
  assert.equal(lineOf(first), lineOf(second));
});

test("interleaved relations share one group, and a link is told once", async () => {
  const context = planContext(graph);
  const head = [
    knot("expose", "roleExposure", {
      status: "modify",
      identity: identity(exposure),
      links: [
        { rel: "guards", to: identity(access) },
        { rel: "handler", to: identity(command) },
        { rel: "guards", to: identity(legacy) },
        { rel: "guards", to: identity(access) },
      ],
    }),
  ];
  const lines = graphLines(context, head);
  const line = lines.find((entry) => nodeOf(entry).name === "roleExposure")!;
  assert.ok(line.endsWith(`guards:${ref(access)},${ref(legacy)} handler:${ref(command)}`));
});

test("a modified line distinguishes references, added names and dropped links", async () => {
  const context = planContext(graph);
  const head = [
    knot("expose", "roleExposure", {
      status: "modify",
      identity: identity(exposure),
      links: [
        { rel: "guards", to: identity(access) },
        { rel: "guards", to: "canCreateRole" },
        { rel: "guards", to: identity(command) },
        { rel: "handler", to: identity(command) },
      ],
    }),
    knot("guard", "canCreateRole"),
  ];
  const lines = graphLines(context, head);
  const line = lines.find((entry) => nodeOf(entry).name === "roleExposure")!;
  assert.ok(
    line.endsWith(
      `guards:${ref(access)} +guards:canCreateRole,${ref(command)} handler:${ref(command)} -guards:${ref(legacy)}`,
    ),
  );
});

test("a knot name resembling a reference is quoted beside a real reference", async () => {
  const context = planContext(graph);
  const head = [
    knot("expose", "roleExposure", {
      status: "modify",
      identity: identity(exposure),
      links: [
        { rel: "guards", to: identity(access) },
        { rel: "guards", to: "#1" },
      ],
    }),
    knot("guard", "#1"),
  ];
  const lines = graphLines(context, head);
  const line = lines.find((entry) => nodeOf(entry).name === "roleExposure")!;
  assert.ok(line.includes(`guards:${ref(access)} +guards:"#1"`));
});

test("Plan accepts modifications by graph reference and new knot name", () => {
  const head = [knot("guard", "canCreateRole")];
  const result = planOf(
    check([modified(access), { status: "modify", identities: ["canCreateRole"], does: "Checks the role." }], {
      head,
    }),
  );
  assert.ok(result.knots.some(({ identity: target }) => target === identity(access)));
  assert.ok(result.knots.some(({ name }) => name === "canCreateRole"));
});

test("Plan validates the role creation chain, adds the knots as new, and keeps the links that conformance can read", () => {
  const result = planOf(
    check([
      created("expose", "createRoleExposure", [
        { rel: "guards", to: ref(access) },
        { rel: "guards", to: "canCreateRole" },
        { rel: "handler", to: "createRoleCommand" },
      ]),
      created("guard", "canCreateRole"),
      created("command", "createRoleCommand", [{ rel: "requirements", to: "createRoleOperation" }]),
      created("operation", "createRoleOperation", [{ rel: "publishes", to: eventRef }]),
    ]),
  );
  assert.deepEqual(
    result.knots.map(({ status, name }) => [status, name]),
    [
      ["new", "createRoleExposure"],
      ["new", "canCreateRole"],
      ["new", "createRoleCommand"],
      ["new", "createRoleOperation"],
    ],
  );
  // A link to a knot of the graph is kept by its identity, and what the knot does is what the chat said.
  assert.deepEqual(result.knots[0]?.links, [
    { rel: "guards", to: identity(access) },
    { rel: "guards", to: "canCreateRole" },
    { rel: "handler", to: "createRoleCommand" },
  ]);
  assert.equal(result.knots[0]?.description, "createRoleExposure is needed for role creation.");
  assert.deepEqual(
    result.architecture.map(({ name }) => name),
    ["createRoleExposure", "canCreateRole", "createRoleCommand", "createRoleOperation"],
  );
  assert.deepEqual(result.architecture.at(-1)?.links, []);
});

test("Plan adds a change to the plan before it: both are in the final graph, and the first is not asked again", () => {
  const first = planOf(
    check([
      created("expose", "createRoleExposure", [{ rel: "handler", to: "createRoleCommand" }]),
      created("command", "createRoleCommand", [{ rel: "requirements", to: "createRoleOperation" }]),
      created("operation", "createRoleOperation"),
    ]),
  );
  const second = planOf(check([created("scheduler", "roleReport")], { head: first.knots }));
  assert.deepEqual(
    second.knots.map(({ name }) => name),
    ["createRoleExposure", "createRoleCommand", "createRoleOperation", "roleReport"],
  );
  assert.deepEqual(
    second.architecture.map(({ name }) => name),
    ["createRoleExposure", "createRoleCommand", "createRoleOperation", "roleReport"],
  );
  // The second change may link the knots that the first added, by name, and change one of them, which keeps what was said of it.
  const third = planOf(
    check(
      [
        {
          status: "modify",
          identities: ["createRoleExposure"],
          does: "Takes the report too.",
        },
      ],
      { head: second.knots },
    ),
  );
  assert.equal(third.knots.length, 4);
  assert.deepEqual(third.knots[0], {
    status: "new",
    kind: "expose",
    name: "createRoleExposure",
    description: "createRoleExposure is needed for role creation.\nTakes the report too.",
    links: [{ rel: "handler", to: "createRoleCommand" }],
  });
});

test("Plan accepts a knot that replaces the app knot of the plan with a new knot, which is shown as new", () => {
  const app = node(6, "app", "app");
  const current: Graph = { ...graph, app };
  const head = [knot("app", "app", { status: "modify", identity: identity(app), description: "Wires the roles." })];
  const result = planOf(check([removed(ref(app, current), unneeded), created("unit", "roleApp")], { head, current }));
  assert.deepEqual(
    result.knots.map(({ status, name }) => [status, name]),
    [
      ["remove", "app"],
      ["new", "roleApp"],
    ],
  );
  assert.deepEqual(
    result.architecture.map(({ action, name }) => [action, name]),
    [
      ["remove", "app"],
      ["add", "roleApp"],
    ],
  );
});

test("a composition changes when a knot that it groups is removed, whether the chat says so or not", () => {
  const kept = node(1, "operation", "renameRole");
  const dropped = node(2, "operation", "deleteRole");
  const composition = {
    ...node(3, "composition", "roleOperations", [
      ["members", kept.id],
      ["members", dropped.id],
    ]),
    composition: "operation",
    members: [kept.id, dropped.id],
  };
  const current: Graph = { root, definitions: [kept, dropped, composition], problems: [] };
  const removal = removed(ref(dropped, current), unneeded);

  const change = modified(
    composition,
    { drop: [{ rel: "members", to: ref(dropped, current) }] },
    ref(composition, current),
  );
  for (const knots of [[removal], [removal, change]]) {
    const result = planOf(check(knots, { current }));
    assert.deepEqual(
      result.architecture.map(({ action, name, links }) => [action, name, links.map(({ relation }) => relation)]),
      [
        ["remove", "deleteRole", []],
        ["modify", "roleOperations", ["members"]],
      ],
    );
    assert.deepEqual(result.knots[1]?.links, [{ rel: "members", to: identity(kept) }]);
  }
});

test("Plan changes the App only for a member that the application lists directly", () => {
  const kept = node(1, "expose", "one");
  const dropped = node(2, "expose", "two");
  const group = { ...node(3, "composition", "group"), composition: "expose", members: [1, 2] };
  const app = {
    ...node(0, "app", "App"),
    sections: [
      {
        name: "inputs",
        entries: [
          { id: 1, name: "one" },
          { id: 2, name: "two" },
        ],
      },
    ],
  };
  const grouped: Graph = {
    root,
    definitions: [kept, dropped, group],
    app,
    inputs: [1, 2],
    declaredInputs: [3],
    problems: [],
  };
  const direct = { ...grouped, declaredInputs: [3, 2] };
  const change = [
    removed(ref(dropped, grouped), unneeded),
    modified(group, { drop: [{ rel: "members", to: ref(dropped, grouped) }] }, ref(group, grouped)),
  ];
  planOf(check(change, { current: grouped }));
  const names = (current: Graph) => planOf(check(change, { current })).knots.map(({ name }) => name);
  assert.deepEqual(names(grouped), ["two", "group"]);
  assert.deepEqual(names(direct), ["two", "group", "App"]);
  const appChange = modified(app, { drop: [{ rel: "inputs", to: ref(dropped, direct) }] }, ref(app, direct));
  planOf(check([...change, appChange], { current: direct }));
  const directAddition = modified(app, { add: [{ rel: "inputs", to: ref(dropped, grouped) }] }, ref(app, grouped));
  planOf(check([directAddition], { current: grouped }));
});

test("the last member requires removing the composition and changing every declaration that uses it", async () => {
  const member = node(1, "expose", "one");
  const other = node(2, "expose", "two");
  const group = { ...node(3, "composition", "group"), composition: "expose", members: [1] };
  const app = {
    ...node(0, "app", "App"),
    sections: [
      {
        name: "inputs",
        entries: [
          { id: 1, name: "one" },
          { id: 2, name: "two" },
        ],
      },
    ],
  };
  const current: Graph = {
    root,
    definitions: [member, other, group],
    app,
    inputs: [1, 2],
    declaredInputs: [3, 2],
    problems: [],
  };
  const memberRef = ref(member, current);
  const groupRef = ref(group, current);
  const appRef = ref(app, current);
  const empty = modified(group, { drop: [{ rel: "members", to: memberRef }] }, groupRef);
  assert.deepEqual(findingsOf(check([empty], { current })), [texts.plan.finding("group", texts.plan.emptyComposition)]);
  assert.deepEqual(findingsOf(check([removed(memberRef, unneeded), empty], { current })), [
    texts.plan.finding("group", texts.plan.emptyComposition),
  ]);
  // A new one groups something too: what it groups is what it is of.
  assert.deepEqual(findingsOf(check([created("composition", "others")], { current })), [
    texts.plan.finding("others", texts.plan.emptyComposition),
  ]);
  // The App is unlinked from what goes, since it keeps its other input.
  const unlinked = planOf(check([removed(memberRef, unneeded), removed(groupRef, unneeded)], { current }));
  assert.deepEqual(unlinked.knots.at(-1)?.links, [{ rel: "inputs", to: identity(other) }]);
  const appChange = modified(app, { drop: [{ rel: "inputs", to: groupRef }] }, appRef);
  planOf(check([removed(memberRef, unneeded), removed(groupRef, unneeded), appChange], { current }));

  const onlyGroup = { ...current, inputs: [1], declaredInputs: [3] };
  const emptyApp = modified(app, { drop: [{ rel: "inputs", to: ref(group, onlyGroup) }] }, ref(app, onlyGroup));
  planOf(check([removed(ref(group, onlyGroup), unneeded), emptyApp], { current: onlyGroup }));
});

test("a removed composition names each declaration whose final links still use it", () => {
  const member = node(1, "expose", "one");
  const group = { ...node(2, "composition", "group"), composition: "expose", members: [1] };
  const outer = { ...node(3, "composition", "outer"), composition: "expose", members: [2] };
  const app = { ...node(0, "app", "App"), sections: [{ name: "inputs", entries: [{ id: 1, name: "one" }] }] };
  const current: Graph = {
    root,
    definitions: [member, group, outer],
    app,
    inputs: [1],
    declaredInputs: [2],
    problems: [],
  };
  assert.deepEqual(findingsOf(check([removed(ref(group, current), unneeded)], { current })), [
    texts.plan.finding("group", texts.plan.stillUsed("outer", "members")),
    texts.plan.finding("group", texts.plan.stillUsed("App", "inputs")),
  ]);
  const retained = modified(app, {}, ref(app, current));
  assert.ok(
    findingsOf(check([removed(ref(group, current), unneeded), retained], { current })).includes(
      texts.plan.finding("group", texts.plan.stillUsed("App", "inputs")),
    ),
  );
});

test("Plan tells each finding by its knot and its reason, and does not drop a link that goes nowhere", () => {
  assert.deepEqual(
    findingsOf(check([created("expose", "createRoleExposure", [{ rel: "guards", to: "missingGuard" }])])),
    [texts.plan.finding("createRoleExposure", texts.plan.unknownTarget("guards", "missingGuard"))],
  );
  assert.deepEqual(findingsOf(check([{ status: "modify", identities: ["bad-ref"], does: "Changes." }])), [
    texts.plan.finding("bad-ref", texts.plan.unknownIdentity("bad-ref")),
  ]);
  assert.deepEqual(findingsOf(check([removed(identity(access), unneeded)])), [
    // The chat is told of the node by its reference, and never by the identity that it sent, which holds the path of a file.
    texts.plan.finding(ref(access), texts.plan.unknownIdentity(ref(access))),
  ]);
  const cases: { knots: object[]; name: string; pattern: RegExp }[] = [
    {
      knots: [created("guard", "createRole", [{ rel: "handler", to: ref(command) }])],
      name: "createRole",
      pattern: /does not link/,
    },
    {
      knots: [created("guard", "createRole", [{ rel: "impl", to: ref(command) }])],
      name: "createRole",
      pattern: /Unknown relation/,
    },
    {
      knots: [created("guard", "legacy")],
      name: "legacy",
      pattern: /already has guard legacy/,
    },
  ];
  for (const { knots, name, pattern } of cases) {
    const findings = findingsOf(check(knots));
    assert.ok(
      findings.some((finding) => finding.startsWith(`${name} · `) && pattern.test(finding)),
      findings.join("\n"),
    );
  }
  assert.deepEqual(findingsOf(check([removed(ref(command), unneeded)])), [
    texts.plan.finding("renameRoleCommand", texts.plan.stillUsed("roleExposure", "handler")),
  ]);
  // An event is changed with the operation or the listener that publishes it or listens to it.
  assert.deepEqual(findingsOf(check([{ status: "modify", identities: [eventRef], does: "The event changes." }])), [
    texts.plan.finding("RoleEvent", texts.plan.eventOwner),
  ]);
  // A knot that removes a node needs no link: what still uses the node is what the plan must change.
  const deleted = planOf(
    check([modified(exposure, { drop: [{ rel: "guards", to: ref(legacy) }] }), removed(ref(legacy), unneeded)]),
  );
  assert.deepEqual(
    deleted.architecture.map(({ action }) => action),
    ["modify", "remove"],
  );
});

test("a rename gives a node its new name, which later decisions keep, and links to it stay by its identity", () => {
  const renamed = (identity: string, name: string) => ({
    status: "rename",
    renames: [{ identity, name }],
    does: "Named by its kind.",
  });
  const first = planOf(check([renamed(ref(command), "renameRole2Command")]));
  const [knot] = first.knots;
  assert.deepEqual(
    [knot!.status, knot!.name, knot!.renamed, knot!.description],
    ["rename", "renameRoleCommand", "renameRole2Command", "Named by its kind."],
  );
  assert.deepEqual([first.architecture[0]!.action, first.architecture[0]!.renamed], ["modify", "renameRole2Command"]);
  // What is said of the knot later is added to the rename, and then its name is not all that changes, whichever came first.
  const second = planOf(check([modified(command)], { head: first.knots }));
  assert.deepEqual([second.knots[0]!.status, second.knots[0]!.renamed], ["modify", "renameRole2Command"]);
  assert.match(second.knots[0]!.description, /Named by its kind\.\nrenameRoleCommand changes/);
  const changedFirst = planOf(check([modified(command), renamed(ref(command), "renameRole2Command")]));
  assert.deepEqual([changedFirst.knots[0]!.status, changedFirst.knots[0]!.renamed], ["modify", "renameRole2Command"]);
  // The name that it has now takes the rename back: nothing is left of a knot that was only renamed.
  assert.deepEqual(planOf(check([renamed(ref(command), "renameRoleCommand")], { head: first.knots })).knots, []);
  const back = planOf(check([renamed(ref(command), "renameRoleCommand")], { head: second.knots }));
  assert.deepEqual([back.knots[0]!.status, back.knots[0]!.renamed], ["modify", undefined]);
  // A name that is taken, one that code cannot have, and a knot that the plan adds, which is given again by its new name.
  const guards = graph.definitions.filter(({ kind }) => kind === "guard");
  assert.deepEqual(findingsOf(check([renamed(ref(guards[0]!), nodeName(guards[1]!))])), [
    texts.plan.finding(nodeName(guards[0]!), texts.architecture.exists("guard", nodeName(guards[1]!))),
  ]);
  assert.deepEqual(findingsOf(check([renamed(ref(command), "rename-role")])), [
    texts.plan.finding("renameRoleCommand", texts.architecture.badName),
  ]);
  const added = { ...first.knots[0]!, status: "new" as const, kind: "guard", name: "auditGuard", links: [] };
  delete added.identity;
  delete added.renamed;
  assert.deepEqual(findingsOf(check([renamed("auditGuard", "otherGuard")], { head: [added] })), [
    texts.plan.finding("auditGuard", texts.plan.renameOfNode),
  ]);
});

test("Plan reads the references of an answer as the nodes that they name, and the plan keeps the identities of the graph", () => {
  const removalReason = "Removed because authenticated now handles role access.";
  const result = planOf(
    check([modified(exposure, { drop: [{ rel: "guards", to: ref(legacy) }] }), removed(ref(legacy), removalReason)]),
  );
  // The knots are what they are made of the full identities of the nodes that the references stand for.
  assert.deepEqual(result.knots, [
    {
      status: "modify",
      kind: "expose",
      name: "roleExposure",
      identity: identity(exposure),
      description: "roleExposure changes for role creation.",
      links: [
        { rel: "guards", to: identity(access) },
        { rel: "handler", to: identity(command) },
      ],
    },
    {
      status: "remove",
      kind: "guard",
      name: "legacy",
      identity: identity(legacy),
      description: removalReason,
      links: [],
    },
  ]);
});

test("Plan tells a reference that names no node as a finding, wherever it was written", () => {
  const unknown = "#9999";
  assert.deepEqual(findingsOf(check([{ status: "modify", identities: [unknown], does: "Changes." }])), [
    texts.plan.finding(unknown, texts.plan.unknownIdentity(unknown)),
  ]);
  const link = findingsOf(check([modified(exposure, { add: [{ rel: "guards", to: unknown }] })]));
  assert.ok(
    link.includes(texts.plan.finding("roleExposure", texts.plan.unknownTarget("guards", unknown))),
    link.join("\n"),
  );
});

/** An operation of the model User that a command calls, which a plan moves to another model under the same name. */
const emailMove = () => {
  const user = node(1, "model", "User");
  const changeEmail: GraphNode = {
    ...node(2, "operation", "changeEmail"),
    sections: [{ name: "models", entries: [{ name: nodeName(user), id: user.id }] }],
  };
  const caller = node(3, "command", "updateEmail", [["requirements", changeEmail.id]]);
  const context = planContext(
    { ...graph, definitions: [user, changeEmail, caller] },
    { reserved: ["changeEmail"], declarations: [] },
  );
  return { user, changeEmail, caller, context, ref: (target: GraphNode) => refIn(context, target) };
};

test("Plan moves changeEmail from User to Account and links its caller to the new operation by name", () => {
  const { user, changeEmail, caller, context, ref } = emailMove();
  const removal = removed(ref(changeEmail), unneeded);
  const replacement = created("operation", "changeEmail", [{ rel: "models", to: "Account" }]);

  for (const move of [
    [removal, replacement],
    [replacement, removal],
  ]) {
    const result = planOf(
      decide(
        context,
        [],
        said(
          created("model", "Account"),
          ...move,
          modified(
            caller,
            {
              add: [{ rel: "requirements", to: "changeEmail" }],
              drop: [{ rel: "requirements", to: ref(changeEmail) }],
            },
            ref(caller),
          ),
        ),
      ),
    );
    const old = result.architecture.find(({ action }) => action === "remove");
    const added = result.architecture.find(({ action, name }) => action === "add" && name === "changeEmail");
    assert.equal(old?.target?.identity, identity(changeEmail));
    assert.deepEqual(added?.links, [{ relation: "models", to: { knot: "Account" } }]);
    assert.deepEqual(result.architecture.find(({ action }) => action === "modify")?.links, [
      { relation: "requirements", to: { knot: "changeEmail" } },
    ]);

    // The patch that makes the move agrees with the plan: the old operation is gone, a new one of another identity is declared at
    // the Account, and the caller has the new one for what it requires. Every knot is realised, and nothing is unexpected.
    const judged = judge(
      result.architecture,
      [
        seen("user:0", "model", "User", "unchanged", identity(user)),
        seen("old:0", "operation", "changeEmail", "deleted", identity(changeEmail)),
        seen("account:0", "model", "Account", "added", "account"),
        seen("new:0", "operation", "changeEmail", "added", "account.changeEmail"),
        seen("caller:0", "command", "updateEmail", "modified", identity(caller)),
      ],
      [
        { from: "new:0", relation: "models", to: "account:0" },
        { from: "caller:0", relation: "requirements", to: "new:0" },
      ],
      [
        { from: "old:0", relation: "models", to: "user:0" },
        { from: "caller:0", relation: "requirements", to: "old:0" },
      ],
    );
    assert.deepEqual(
      judged.knots,
      result.architecture.map(({ action, kind, name, target }) => ({
        action,
        kind,
        name,
        ...(target ? { identity: target.identity } : {}),
        status: "realised",
        missing: [],
      })),
    );
    assert.deepEqual(judged.unexpected, []);
  }
});

test("Plan does not take a link by the old identity of a moved operation: the caller links to the new one by name", () => {
  const { changeEmail, caller, context, ref } = emailMove();
  const outcome = decide(
    context,
    [],
    said(
      created("model", "Account"),
      removed(ref(changeEmail), unneeded),
      created("operation", "changeEmail", [{ rel: "models", to: "Account" }]),
      modified(caller, {}, ref(caller)),
    ),
  );
  assert.deepEqual(findingsOf(outcome), [
    texts.plan.finding("updateEmail", texts.architecture.removedNode),
    texts.plan.finding("changeEmail", texts.plan.stillUsed("updateEmail", "requirements")),
  ]);
});

/** The graph with the nodes that are named declared in another file, as when a declaration is moved. */
const moved = (names: string[], file: string): Graph => ({
  ...graph,
  definitions: graph.definitions.map((definition) =>
    names.includes(nodeName(definition))
      ? { ...definition, location: { ...definition.location!, file: `${root}/${file}` } }
      : definition,
  ),
});

test("Plan publishes a change of a node that nothing declares, and checks its patch by the identity that the graph gives it", () => {
  const lookup: GraphNode = {
    id: 9,
    kind: "query",
    names: ["roleLookup"],
    binding: "unknown",
    lifetime: "unknown",
    decorations: [],
    references: [],
    dependencies: [],
    // It is in a file, and no declaration or site tells which of the nodes of the file it is.
    location: { file: `${root}/roles.ts`, line: 9, uri: "" },
  };
  const current: Graph = { ...graph, definitions: [...graph.definitions, lookup] };
  const context = planContext(current);
  const reference = refIn(context, lookup);
  const result = planOf(
    check([{ status: "modify", identities: [reference], does: "Looks the role up by its name." }], { current }),
  );
  assert.deepEqual(
    result.knots.map(({ status, kind, name }) => [status, kind, name]),
    [["modify", "query", "roleLookup"]],
  );
  // The knot is of the node that the graph has, so conformance finds the node in the patch by the same identity.
  assert.deepEqual(
    result.architecture.map(({ action, name }) => [action, name]),
    [["modify", "roleLookup"]],
  );
  assert.equal(result.architecture[0]?.target?.identity, context.references.get(reference));
});

/**
 * The graph of a factory that is called twice: a query for each call, which no declaration, site or name tells apart, each the handler
 * of an exposure. `before` are the nodes that come before them in the graph, which give the nodes of the calls their IDs.
 */
const factoryTwins = (before: GraphNode[] = []): Graph => {
  const at = graph.definitions.length + before.length;
  const twin = (id: number): GraphNode => ({
    id,
    kind: "query",
    names: [],
    binding: "unknown",
    lifetime: "unknown",
    decorations: [],
    references: [],
    dependencies: [{ name: "requirements", id: 5, optional: false }],
    location: { file: `${root}/membership.ts`, line: 49, column: 2, uri: "" },
  });
  return {
    ...graph,
    definitions: [
      ...graph.definitions,
      ...before,
      twin(at + 1),
      twin(at + 2),
      node(at + 3, "expose", "organizationExposure", [["handler", at + 1]]),
      node(at + 4, "expose", "departmentExposure", [["handler", at + 2]]),
    ],
  };
};

test("Plan publishes a change of a query that a factory returns twice, by the one reference of the two calls", () => {
  const current = factoryTwins();
  const context = planContext(current);
  const queries = graphLines(context, [])
    .map(nodeOf)
    .filter(({ kind }) => kind === "query");
  assert.deepEqual(
    queries.map(({ name }) => name),
    [texts.graph.unnamed("query")],
  );
  const reference = queries[0]!.ref!;
  const result = planOf(
    check([{ status: "modify", identities: [reference], does: "Checks the permission of the member." }], {
      current,
    }),
  );
  assert.deepEqual(
    result.knots.map(({ status, kind, name }) => [status, kind, name]),
    [["modify", "query", texts.graph.unnamed("query")]],
  );
  assert.equal(result.architecture[0]?.target?.identity, context.references.get(reference));
  // A node that is added before the calls gives them other IDs: the plan is the same plan of the same graph.
  const later = factoryTwins([node(20, "guard", "audit")]);
  const again = planContext(later);
  const checked = validatePlan(again, resolveStored(again, result.knots));
  assert.ok("knots" in checked, JSON.stringify(checked));
  assert.deepEqual(checked.knots, result.knots);
});

test("Plan follows a declaration that moved to another file: the knot of the plan is of the node that is there", async () => {
  const head = [
    knot("guard", "authenticated", { status: "modify", identity: identity(access), description: "Checks the user." }),
  ];
  const current = moved(["authenticated"], "role-operations.ts");
  const now = current.definitions[0]!;
  assert.notEqual(identity(now), identity(access));
  const context = planContext(current);
  // The knot is of the node that has its kind and its name, before anything is asked of it.
  const resolved = resolveStored(context, head);
  assert.equal(resolved[0]?.identity, identity(now));
  // The chat is told the plan by the reference of the node as it is now.
  const lines = graphLines(context, resolved);
  const shown = lines.map(nodeOf).find(({ name }) => name === "authenticated")!;
  assert.equal(shown.ref, refIn(context, now));
  // The next change goes through, and the plan that it makes has the knot of the node where it is now.
  const next = planOf(
    check([created("expose", "createRoleExposure", [{ rel: "guards", to: refIn(context, now) }])], { head, current }),
  );
  assert.deepEqual(
    next.knots.map(({ name, identity: of }) => [name, of]),
    [
      ["authenticated", identity(now)],
      ["createRoleExposure", undefined],
    ],
  );
  assert.deepEqual(next.knots[1]?.links, [{ rel: "guards", to: identity(now) }]);
  assert.ok(next.architecture.some(({ name }) => name === "authenticated"));
});

test("Plan shows a knot of a node that is gone by its name, and a change can remove it by its name", async () => {
  const head = [
    knot("guard", "legacy", { status: "modify", identity: identity(legacy), description: "Stops checking." }),
    knot("expose", "roleExposure", {
      status: "modify",
      identity: identity(exposure),
      links: [
        { rel: "guards", to: identity(legacy) },
        { rel: "handler", to: identity(command) },
      ],
    }),
  ];
  const current: Graph = { ...graph, definitions: graph.definitions.filter((definition) => definition !== legacy) };
  const context = planContext(current);
  const lines = graphLines(context, resolveStored(context, head));
  assert.match(
    lines.find((line) => nodeOf(line).name === "legacy")!,
    /^stale /,
  );
  const shown = lines.map(nodeOf).find(({ name }) => name === "roleExposure")!;
  assert.equal(shown.ref, refIn(context, exposure));
  // The link to the node that is gone ends at the name of its knot, which is stale.
  assert.deepEqual(shown.links, [
    { rel: "guards", to: "legacy" },
    { rel: "handler", to: refIn(context, command) },
  ]);
  // No identity of the plan is told, since it has the path of a file, whether the node moved or is gone.
  const told = JSON.stringify(shown);
  assert.doesNotMatch(told, /\.[cm]?[jt]sx?|\//);
  assert.equal(told.includes(identity(legacy)), false);
  // A plan that keeps the stale knot is not valid, and says which knot it is.
  const kept = findingsOf(check([created("operation", "createRoleOperation")], { head, current }));
  assert.ok(kept.includes(texts.plan.finding("legacy", texts.plan.stale)), kept.join("\n"));
  assert.ok(kept.includes(texts.plan.finding("roleExposure", texts.plan.unknownTarget("guards", "legacy"))));
  // The knot is removed by its name, and the link that went to it is given again to what it means.
  const fixed = planOf(
    check(
      [
        removed("legacy", unneeded),
        {
          status: "modify",
          identities: [refIn(context, exposure)],
          does: "Only the guard that is left.",
          add: linksTo([{ rel: "guards", to: refIn(context, access) }]),
        },
      ],
      { head, current },
    ),
  );
  assert.deepEqual(
    fixed.knots.map(({ name }) => name),
    ["roleExposure"],
  );
  assert.deepEqual(
    linkSet(fixed.knots[0]!.links),
    linkSet([
      { rel: "guards", to: identity(access) },
      { rel: "handler", to: identity(command) },
    ]),
  );
});

test("Plan tells a link to a node that moved or is gone by name, and never by the identity that holds a file", async () => {
  const wiring = knot("expose", "createRoleExposure", {
    links: [
      { rel: "guards", to: identity(access) },
      { rel: "guards", to: identity(legacy) },
    ],
  });
  const current: Graph = {
    ...moved(["authenticated"], "role-operations.ts"),
    definitions: moved(["authenticated"], "role-operations.ts").definitions.filter(
      (definition) => definition !== legacy,
    ),
  };
  const context = planContext(current);
  const lines = graphLines(context, resolveStored(context, [wiring]));
  const told = lines.find((line) => nodeOf(line).name === wiring.name)!;
  assert.doesNotMatch(told, /\.[cm]?[jt]sx?|\//);
  const shown = nodeOf(told);
  assert.equal(shown.links[0]!.to, refIn(context, current.definitions[0]!));
  // The node that is gone is no node of the graph, and is told as that.
  assert.deepEqual(
    shown.links.slice(1).map(({ to }: { to: string }) => to),
    [texts.plan.unknownNode],
  );
});

test("a new knot's link to a gone node is one readable target", async () => {
  const context = planContext(graph);
  const added = knot("guard", "new guard", {
    status: "new",
    links: [{ rel: "uses", to: JSON.stringify(["guard", "gone.ts", "ghost", null]) }],
  });
  const head = resolveStored(context, [added]);
  const lines = graphLines(context, head);
  const shown = lines.map(nodeOf).find(({ name }) => name === added.name)!;
  assert.deepEqual(shown.links, [{ rel: "uses", to: texts.plan.unknownNode }]);
});

test("a relation keeps quoted stale and gone targets in order, each once", async () => {
  const context = planContext(graph);
  const gone = JSON.stringify(["guard", "gone.ts", "ghost", null]);
  const stale = knot("guard", "old guard", { status: "modify", identity: identity(node(90, "guard", "old guard")) });
  const added = knot("guard", "new guard", {
    links: ["old guard", gone, "old guard", gone].map((to) => ({ rel: "uses", to })),
  });
  const head = resolveStored(context, [stale, added]);
  const lines = graphLines(context, head);
  const line = lines.find((entry) => nodeOf(entry).name === added.name)!;
  assert.ok(line.includes(`uses:"old guard",${JSON.stringify(texts.plan.unknownNode)}`));
  assert.deepEqual(
    nodeOf(line).links,
    ["old guard", texts.plan.unknownNode].map((to) => ({ rel: "uses", to })),
  );
});

test("declaration link differences use the same signs as node links", async () => {
  const context = planContext(graph, {
    reserved: [],
    declarations: [
      {
        identity: identity(exposure),
        name: "roleExposure",
        spans: [],
        readers: [],
        lexicalNames: [],
        usedOutsideNodes: false,
        typeOnly: false,
      },
    ],
  });
  const links = [
    { rel: "guards", to: identity(access) },
    { rel: "guards", to: identity(command) },
  ];
  const declaration = knot("declaration", "roleExposure", { status: "modify", identity: identity(exposure), links });
  const lines = graphLines(context, [declaration]);
  const line = lines.find((entry) => entry.includes(" declaration roleExposure "))!;
  assert.ok(line.includes(`guards:${refIn(context, access)}`));
  assert.ok(line.includes(`+guards:${refIn(context, command)}`));
  assert.ok(line.includes(`-guards:${refIn(context, legacy)}`));
});

test("every identity that the graph gives a node is read back by the codec, whichever way it is made", async () => {
  const forms = new Set<string>();
  for (const example of ["quick-start", "modular"]) {
    const root = fileURLToPath(new URL(`../../example/${example}`, import.meta.url));
    for (const target of await staticTargets(root)) {
      const context = planContext(target.graph);
      for (const [identity, node] of context.byIdentity) {
        const parsed = parseIdentity(identity);
        assert.ok(parsed, `${example}: ${node.kind} ${nodeName(node)} has an identity that is not read: ${identity}`);
        assert.equal(parsed.kind, node.kind, identity);
        if (parsed.name !== undefined && node.names.length) {
          assert.equal(parsed.name, nodeName(node), identity);
        }
        forms.add(parsed.form);
      }
    }
  }
  assert.ok(forms.has("declared"), [...forms].join());
  // What is made of what a node is, outside of a graph, is read back as well, and a name is no identity.
  assert.deepEqual(parseIdentity(sharedIdentity("event", "role:created")), {
    form: "shared",
    kind: "event",
    name: "role:created",
  });
  assert.deepEqual(parseIdentity(sharedIdentity("error", "RoleError")), {
    form: "shared",
    kind: "error",
    name: "RoleError",
  });
  assert.deepEqual(parseIdentity(identity(access)), {
    form: "declared",
    kind: "guard",
    name: "authenticated",
    file: "roles.ts",
  });
  for (const name of ["renameRole", "role:created", "0123456789ab", "[1,2]", '["guard"]', "a@1:2"]) {
    assert.equal(parseIdentity(name), undefined, name);
  }
});

test("of the links that a stored knot has, what was decided stays, and the rest is as the code has it now", () => {
  const context = planContext(graph);
  const decided = planOf(
    decide(
      context,
      [],
      said(
        modified(exposure, { add: [{ rel: "guards", to: "canEdit" }], drop: [{ rel: "guards", to: ref(legacy) }] }),
        created("guard", "canEdit"),
      ),
    ),
  );
  const coded = codedOf(context, decided.knots);
  // The code guards the exposure by another one, in place of one that the plan left as it was, and has another handler.
  const audited = node(6, "guard", "audited");
  const other = node(7, "command", "other");
  const current = {
    ...graph,
    definitions: [
      legacy,
      node(3, "expose", "roleExposure", [
        ["guards", legacy.id],
        ["guards", audited.id],
        ["handler", other.id],
      ]),
      command,
      operation,
      audited,
      other,
    ],
  };
  const now = planContext(current);
  const { knots } = standingPlan(now, { ...decided, coded });
  assert.deepEqual(
    linkSet(knots.find(({ name }) => name === "roleExposure")!.links),
    linkSet([
      { rel: "guards", to: "canEdit" },
      { rel: "guards", to: identity(audited) },
      { rel: "handler", to: identity(other) },
    ]),
  );
  assert.ok("knots" in validatePlan(now, knots));
  // Nothing changed: the plan is as it was.
  assert.deepEqual(standingPlan(context, { ...decided, coded }).knots, decided.knots);
});

test("a stored link to an event or an error that the graph no longer has ends at the name of its knot, or at no node, and is stale", async () => {
  const current: Graph = {
    ...graph,
    definitions: graph.definitions.map((definition) =>
      definition === operation ? { ...operation, events: [] } : definition,
    ),
  };
  const context = planContext(current);
  const head = [
    knot("event", "RoleEvent", { status: "modify", identity: sharedIdentity("event", "RoleEvent") }),
    knot("operation", "createRoleOperation", {
      links: [
        { rel: "publishes", to: sharedIdentity("event", "RoleEvent") },
        { rel: "raises", to: sharedIdentity("error", "RoleError") },
      ],
    }),
  ];
  const resolved = resolveStored(context, head);
  assert.equal(resolved[0]?.identity, undefined);
  assert.deepEqual(resolved[1]?.links, [
    { rel: "publishes", to: "RoleEvent" },
    { rel: "raises", to: texts.plan.unknownNode },
  ]);
  const lines = graphLines(context, resolved);
  assert.match(
    lines.find((line) => nodeOf(line).name === "RoleEvent")!,
    /^stale /,
  );
  assert.deepEqual(lines.map(nodeOf).find(({ name }) => name === "createRoleOperation")?.links, [
    { rel: "publishes", to: "RoleEvent" },
    { rel: "raises", to: texts.plan.unknownNode },
  ]);
  const findings = findingsOf(check([created("guard", "canCreateRole")], { head, current }));
  for (const finding of [
    texts.plan.finding("RoleEvent", texts.plan.stale),
    texts.plan.finding("createRoleOperation", texts.plan.unknownTarget("publishes", "RoleEvent")),
    texts.plan.finding("createRoleOperation", texts.plan.unknownTarget("raises", texts.plan.unknownNode)),
  ]) {
    assert.ok(findings.includes(finding), findings.join("\n"));
  }
  assert.doesNotMatch(`${lines.join("\n")}${findings.join("\n")}`, /\b(?:event|error):/);
});

test("decisions that have a finding are told by their findings alone, and nothing of them is taken", () => {
  const context = planContext(graph);
  const right = Array.from({ length: 29 }, (_, at) => created("guard", `checkRole${at}`));
  const bad = created("guard", "checkBad", [{ rel: "guards", to: "nowhere" }]);

  const first = decide(context, [], said(...right, bad));

  // Nothing is kept of it, and no knot is asked for alone: the findings of the answer are all that there is of it.
  assert.deepEqual(first, {
    findings: [texts.plan.finding("checkBad", texts.plan.unknownTarget("guards", "nowhere"))],
  });
  assert.doesNotMatch(first.findings.join("\n"), /\.[cm]?[jt]sx?\b|@\d+:\d+|\//);

  // The whole answer is given again, right, and the final graph is checked: it is the 30 knots, and a version may be made of it.
  const second = decide(context, [], said(...right, created("guard", "checkBad")));
  const made = planOf(second);
  assert.equal(made.knots.length, 30);
  assert.deepEqual(
    made.knots.map(({ name }) => name).sort(),
    [...right.flatMap(({ names }) => names), "checkBad"].sort(),
  );

  // A knot of an identity that the graph does not have is told the same way, whatever the others are.
  const nothing = { status: "modify", identities: ["nope"], does: "Changes it." };
  assert.deepEqual(decide(context, [], said(created("guard", "alone"), nothing)), {
    findings: [texts.plan.finding("nope", texts.plan.unknownIdentity("nope"))],
  });
});

test("Plan can add an event type tag and lets the operation that publishes it own it", () => {
  const knots = [
    created("operation", "createRoleOperation", [{ rel: "publishes", to: "role.created" }]),
    created("event", "role.created"),
  ];
  planOf(check(knots));
  assert.deepEqual(findingsOf(check([created("event", "role.created")])), [
    texts.plan.finding("role.created", texts.plan.eventOwner),
  ]);
});

test("Plan adds the first event of an application, with what publishes it and what listens to it", async () => {
  const quiet = node(1, "operation", "trackFlightsOperation");
  const track = node(2, "command", "trackFlightsCommand", [["requirements", 1]]);
  const current: Graph = { root, definitions: [quiet, track], problems: [] };
  const event = "flight.delayed";
  const plan = planOf(
    check(
      [
        created("event", event),
        modified(quiet, { add: [{ rel: "publishes", to: event }] }, ref(quiet, current)),
        created("publisher", "flightEventsPublisher", [{ rel: "publishes", to: event }]),
        modified(track, { add: [{ rel: "requirements", to: "flightEventsPublisher" }] }, ref(track, current)),
        created("command", "notifyDelayCommand"),
        created("listener", "flightDelayedListener", [
          { rel: "listens", to: event },
          { rel: "handler", to: "notifyDelayCommand" },
        ]),
      ],
      { current },
    ),
  );
  assert.deepEqual(
    plan.knots.map(({ name }) => name),
    [
      event,
      "trackFlightsOperation",
      "flightEventsPublisher",
      "trackFlightsCommand",
      "notifyDelayCommand",
      "flightDelayedListener",
    ],
  );
  // Conformance is asked for the links between nodes: an event is a type, and no node of the graph that the patch makes.
  assert.deepEqual(
    plan.architecture.map(({ name, links }) => [
      name,
      links.map(({ relation, to }) => [relation, "knot" in to ? to.knot : to.name]),
    ]),
    [
      ["trackFlightsOperation", []],
      ["flightEventsPublisher", []],
      [
        "trackFlightsCommand",
        [
          ["requirements", "trackFlightsOperation"],
          ["requirements", "flightEventsPublisher"],
        ],
      ],
      ["notifyDelayCommand", []],
      ["flightDelayedListener", [["handler", "notifyDelayCommand"]]],
    ],
  );
  assert.deepEqual(
    findingsOf(
      check([created("guard", "early", [{ rel: "publishes", to: event }]), created("event", event)], { current }),
    ),
    [texts.plan.finding("early", texts.architecture.notBetween("publishes", "guard", "event"))],
  );
});

test("Plan merges a change into the plan: new adds, modify replaces, remove marks, and a remove of a new knot drops it", () => {
  const head = [
    knot("guard", "first"),
    knot("guard", "authenticated", { status: "modify", identity: "a", description: "Before." }),
    knot("guard", "second"),
    knot("guard", "legacy", { status: "modify", identity: "b", description: "Before." }),
  ];
  const change = [
    knot("guard", "first", { description: "Replaced." }),
    knot("guard", "authenticated", {
      status: "modify",
      identity: "a",
      description: "After.",
      links: [{ rel: "x", to: "y" }],
    }),
    knot("guard", "second", { status: "remove", description: "" }),
    knot("guard", "legacy", { status: "remove", identity: "b", description: "" }),
    knot("guard", "third"),
  ];
  const context = planContext(graph);
  const merged = mergePlan(context, head, change);
  assert.deepEqual(
    merged.map(({ status, name, description }) => [status, name, description]),
    [
      ["new", "first", "Replaced."],
      ["modify", "authenticated", "After."],
      ["remove", "legacy", ""],
      ["new", "third", "third is needed for role creation."],
    ],
  );
  assert.deepEqual(merged[1]?.links, [{ rel: "x", to: "y" }]);
  assert.equal(head.length, 4);
  assert.deepEqual(mergePlan(context, [], []), []);
});

test("an offered declaration is its own subject across ordering and reload", () => {
  const account = node(20, "model", "Account");
  const reader = node(21, "operation", "readLedger", [["models", account.id]]);
  const current = { ...graph, definitions: [account, reader] };
  const makeDeclaration = (file: string) => ({
    identity: internalDeclarationIdentity(file, ["[]", "Ledger"]),
    name: "Ledger",
    spans: [],
    readers: [reader.id],
    lexicalNames: ["Ledger"],
    usedOutsideNodes: false,
    typeOnly: true,
  });
  const first = makeDeclaration("one.ts");
  const second = makeDeclaration("two.ts");
  const context = planContext(current, { reserved: [], declarations: [first] });
  const newModel = created("model", "Ledger");
  const modelReader = modified(
    reader,
    { add: [{ rel: "models", to: "Ledger" }], drop: [{ rel: "models", to: refIn(context, account) }] },
    refIn(context, reader),
  );
  const rewrite = { status: "modify", identities: [first.identity], does: "Changes the amount." };

  assert.deepEqual(findingsOf(decide(context, [], said(newModel))), [
    texts.plan.finding(
      "Ledger",
      texts.architecture.internalDeclaration("Ledger", first.identity, [refIn(context, reader)]),
    ),
  ]);
  for (const to of [refIn(context, account), "unknown"]) {
    assert.deepEqual(
      findingsOf(decide(context, [], said(newModel, { ...rewrite, add: linksTo([{ rel: "models", to }]) }))),
      [
        texts.plan.finding("Ledger", texts.architecture.declarationKnot),
        texts.plan.finding(
          "Ledger",
          texts.architecture.internalDeclaration("Ledger", first.identity, [refIn(context, reader)]),
        ),
      ],
    );
  }
  for (const knots of [
    [newModel, rewrite, modelReader],
    [rewrite, newModel, modelReader],
  ]) {
    const plan = planOf(decide(context, [], said(...knots)));
    assert.deepEqual(plan.architecture.find(({ kind }) => kind === "declaration")?.target, {
      kind: "declaration",
      name: "Ledger",
      identity: first.identity,
    });
    assert.deepEqual(plan.architecture.find(({ name }) => name === "readLedger")?.links, [
      { relation: "models", to: { knot: "Ledger" } },
    ]);
    const reloaded = resolveStored(context, JSON.parse(JSON.stringify(plan.knots)) as PlanKnot[]);
    assert.deepEqual(reloaded, plan.knots);

    const moved = planContext(current, { reserved: [], declarations: [second] });
    const stale = resolveStored(moved, reloaded);
    assert.equal(stale.find(({ kind }) => kind === "declaration")?.identity, first.identity);
    assert.ok("findings" in validatePlan(moved, stale));
  }
  const both = planContext(current, { reserved: ["Ledger"], declarations: [first, second] });
  const unresolved = findingsOf(decide(both, [], said(newModel, rewrite)));
  assert.deepEqual(unresolved, [
    texts.plan.finding(
      "Ledger",
      texts.architecture.internalDeclaration("Ledger", second.identity, [refIn(both, reader)]),
    ),
    texts.plan.finding("Ledger", texts.architecture.referenced("Ledger")),
  ]);
  assert.deepEqual(
    findingsOf(decide(both, [], said(newModel, rewrite, { ...rewrite, identities: [second.identity] }))),
    [texts.plan.finding("Ledger", texts.architecture.referenced("Ledger"))],
  );
});

test("a model that nothing connects is a node that the chat is given: a new model of its name exists, a knot modifies it, and another kind cannot take its name", async (t) => {
  const { graph, references, model } = await unconnectedModel(t);
  const context = planContext(graph, references);
  const knot = (fields: Partial<PlanKnot> = {}): PlanKnot => ({
    status: "new",
    kind: "model",
    name: "Organization",
    description: "Describes it.",
    links: [],
    ...fields,
  });
  const findings = (knots: PlanKnot[]) => {
    const result = validatePlan(context, knots);
    return "findings" in result ? result.findings : [];
  };

  assert.deepEqual(findings([knot()]), [
    texts.plan.finding("Organization", texts.architecture.exists("model", "Organization")),
  ]);
  const modified = validatePlan(context, [knot({ status: "modify", identity: context.identityOf(model) })]);
  assert.ok("architecture" in modified);
  assert.deepEqual(findings([knot({ kind: "unit" })]), [
    texts.plan.finding("Organization", texts.architecture.referenced("Organization")),
  ]);
});

/** An application where two exposures are guarded by a guard of their own and by one that they share. */
const guarded = () => {
  const general = [node(1, "guard", "canRead"), node(2, "guard", "canWrite")];
  const shared = node(3, "guard", "inScope");
  const run = node(4, "command", "runRole");
  const exposures = [
    node(5, "expose", "readRole", [
      ["guards", 1],
      ["guards", 3],
      ["handler", 4],
    ]),
    node(6, "expose", "writeRole", [
      ["guards", 2],
      ["guards", 3],
      ["handler", 4],
    ]),
  ];
  const lookup = node(7, "query", "findAccess");
  const current: Graph = {
    root,
    definitions: [...general, shared, run, ...exposures, lookup, node(8, "guard", "seen", [["requirements", 7]])],
    problems: [],
  };
  const at = (target: GraphNode) => ref(target, current);
  const reply = (knots: object[], head: PlanKnot[] = []) => check(knots, { head, current });
  const named = (knots: readonly PlanKnot[], name: string) => knots.find((one) => one.name === name)!;
  return { general, shared, run, exposures, lookup, current, at, reply, named };
};

test("one decision is of many knots, and what follows from a removal is worked out by Studio", () => {
  const { general, shared, exposures, lookup, at, reply, named } = guarded();
  const why = "inScope checks the permission too.";
  const plan = planOf(
    reply([
      { status: "remove", identities: general.map(at), does: why },
      {
        status: "modify",
        identities: [at(shared)],
        does: "Checks the permission as well.",
        add: linksTo([{ rel: "requirements", to: at(lookup) }]),
      },
    ]),
  );
  assert.deepEqual(plan.knots.map(({ status, name }) => `${status} ${name}`).sort(), [
    "modify inScope",
    "modify readRole",
    "modify writeRole",
    "remove canRead",
    "remove canWrite",
  ]);
  // The exposures keep the links that nobody spoke of, and say which guard they lose and why.
  for (const [at, exposure] of exposures.entries()) {
    assert.deepEqual(named(plan.knots, nodeName(exposure)), {
      status: "modify",
      kind: "expose",
      name: nodeName(exposure),
      identity: identity(exposure),
      description: texts.plan.lostLink("guards", nodeName(general[at]!), why),
      links: [
        { rel: "guards", to: identity(shared) },
        { rel: "handler", to: identity(node(4, "command", "runRole")) },
      ],
    });
  }
});

test("a decision on a knot that the plan already changes is added to it: its links and what was said of it stay", () => {
  const { general, shared, exposures, lookup, at, reply, named } = guarded();
  const [exposure] = exposures;
  const first = planOf(
    reply([
      created("guard", "canAudit"),
      { ...modified(exposure!, { add: [{ rel: "guards", to: "canAudit" }] }, at(exposure!)), does: "Is audited." },
    ]),
  );
  const second = planOf(reply([{ status: "remove", identities: [at(general[0]!)], does: "Not needed." }], first.knots));
  const changed = named(second.knots, "readRole");
  assert.equal(changed.description, `Is audited.\n${texts.plan.lostLink("guards", "canRead", "Not needed.")}`);
  assert.deepEqual(
    linkSet(changed.links),
    [`guards ${identity(shared)}`, "guards canAudit", `handler ${identity(node(4, "command", "runRole"))}`].sort(),
  );
  // A knot that the plan adds is changed by its name in the same way, and one that no decision is of is as it was.
  const third = planOf(
    reply(
      [
        {
          status: "modify",
          identities: ["canAudit"],
          does: "Reads the access.",
          add: linksTo([{ rel: "requirements", to: at(lookup) }]),
        },
      ],
      second.knots,
    ),
  );
  assert.deepEqual(named(third.knots, "canAudit"), {
    status: "new",
    kind: "guard",
    name: "canAudit",
    description: "canAudit is needed for role creation.\nReads the access.",
    links: [{ rel: "requirements", to: identity(lookup) }],
  });
  assert.deepEqual(named(third.knots, "readRole"), changed);
  assert.equal(third.knots.length, second.knots.length);
});

test("a decision that restates a knot takes the place of what was said of it, and leaves its links", () => {
  const { exposures, at, reply, named } = guarded();
  const [exposure] = exposures;
  const first = planOf(reply([modified(exposure!, {}, at(exposure!))]));
  const again = { status: "modify", identities: [at(exposure!)], does: "Only renames.", restates: true };
  const second = planOf(reply([again], first.knots));
  assert.equal(named(second.knots, "readRole").description, "Only renames.");
  assert.deepEqual(named(second.knots, "readRole").links, named(first.knots, "readRole").links);
});

test("the decisions of one answer are applied in order, each on what the ones before it left", () => {
  const { lookup, at, reply, named } = guarded();
  const plan = planOf(
    reply([
      {
        status: "new",
        kind: "guard",
        names: ["canList", "canClose"],
        does: "Checks one permission.",
        links: linksTo([{ rel: "requirements", to: at(lookup) }]),
      },
      {
        status: "modify",
        identities: ["canClose", "canClose"],
        does: "Asks the owner too.",
        drop: linksTo([{ rel: "requirements", to: at(lookup) }]),
      },
      { status: "remove", identities: ["canList"], does: "Not needed after all." },
    ]),
  );
  assert.deepEqual(plan.knots, [named(plan.knots, "canClose")]);
  assert.equal(plan.knots[0]!.description, "Checks one permission.\nAsks the owner too.");
  assert.deepEqual(plan.knots[0]!.links, []);
});

test("a new knot does not take the place of another of its name in silence: a second one, or one of another kind", () => {
  const taken = (kind: string) => ({ findings: [texts.plan.finding("closeRole", texts.plan.nameTaken(kind))] });
  const both = [created("operation", "closeRole"), created("command", "closeRole")];
  assert.deepEqual(check(both), taken("operation"));
  assert.deepEqual(check([both[0]!, both[0]!]), taken("operation"));
  const head = [knot("operation", "closeRole")];
  assert.deepEqual(check([both[1]!], { head }), taken("operation"));
  // It is decided anew by its own kind, and another kind has the name once it is dropped.
  const kindsOf = (decisions: object[]) => planOf(check(decisions, { head })).knots.map(({ kind }) => kind);
  assert.deepEqual(kindsOf([both[0]!]), ["operation"]);
  assert.deepEqual(kindsOf([removed("closeRole", unneeded), both[1]!]), ["command"]);
});

test("a knot that the plan adds is no change to take back, and the chat is told how it is dropped", () => {
  const keep = { status: "keep", identities: ["closeRole"] };
  assert.deepEqual(check([keep], { head: [knot("operation", "closeRole")] }), {
    findings: [texts.plan.finding("closeRole", texts.plan.keepOfNode)],
  });
});

test("around a knot are those that the plan links it to, and a name that nothing has is told", () => {
  const context = planContext(graph);
  const plan = [
    knot("command", "closeRole", { links: [{ rel: "requirements", to: "closeRoleOperation" }] }),
    knot("operation", "closeRoleOperation", { links: [] }),
    knot("operation", "openRoleOperation", { links: [] }),
    knot("expose", nodeName(exposure), {
      status: "modify",
      identity: identity(exposure),
      links: [{ rel: "handler", to: "closeRole" }],
    }),
  ];
  const around = (...texts: string[]) => graphLines(context, plan, texts).map((line) => nodeOf(line).name);
  assert.deepEqual(around("closeRole"), ["closeRole", "roleExposure", "closeRoleOperation"]);
  assert.deepEqual(around("openRoleOperation"), ["openRoleOperation"]);
  assert.deepEqual(around(ref(exposure)), [
    "roleExposure",
    "authenticated",
    "legacy",
    "renameRoleCommand",
    "closeRole",
  ]);
  assert.deepEqual(graphLines(context, plan, ["ghost"]), [texts.plan.unknownIdentity("ghost")]);
});

test("a knot that the plan adds and drops again is unlinked from the knots that keep another link by the same relation", () => {
  const { exposures, shared, general, at, reply, named } = guarded();
  const [exposure] = exposures;
  const first = planOf(
    reply([
      created("guard", "canAudit"),
      modified(exposure!, { add: [{ rel: "guards", to: "canAudit" }] }, at(exposure!)),
    ]),
  );
  const second = planOf(reply([removed("canAudit", "No audit.")], first.knots));
  assert.deepEqual(
    second.knots.map(({ name }) => name),
    ["readRole"],
  );
  assert.deepEqual(
    linkSet(named(second.knots, "readRole").links),
    [
      `guards ${identity(general[0]!)}`,
      `guards ${identity(shared)}`,
      `handler ${identity(node(4, "command", "runRole"))}`,
    ].sort(),
  );
});

test("a removed knot that is modified comes back as it is in the code, and a modified one that is removed keeps nothing", () => {
  const { general, at, reply, named } = guarded();
  const target = at(general[0]!);
  const gone = planOf(reply([removed(target, "Not needed.")]));
  const back = planOf(reply([{ status: "modify", identities: [target], does: "Stays, renamed." }], gone.knots));
  assert.deepEqual(named(back.knots, "canRead"), {
    status: "modify",
    kind: "guard",
    name: "canRead",
    identity: identity(general[0]!),
    description: "Stays, renamed.",
    links: [],
  });
  const again = planOf(reply([removed(target, "Goes after all.")], back.knots));
  assert.deepEqual(named(again.knots, "canRead"), {
    ...named(gone.knots, "canRead"),
    description: "Goes after all.",
  });
});

test("a change or a removal that the user takes back leaves the plan, with all that followed from it", () => {
  const { general, exposures, at, reply, named } = guarded();
  const [canRead, canWrite] = general;
  /** What the next decision is made on. */
  const after = ({ knots, decided = knots }: Planned) => decided;
  const statuses = ({ knots }: Planned) => knots.map(({ status, name }) => `${status} ${name}`).sort();
  const first = planOf(reply([{ status: "remove", identities: general.map(at), does: "Not needed." }]));
  assert.deepEqual(
    after(first).map(({ name }) => name),
    ["canRead", "canWrite"],
  );
  // Only one removal is taken back: its knot is no change any more, and the exposure has its guard again.
  const second = planOf(reply([{ status: "keep", identities: [at(canRead!)] }], after(first)));
  assert.deepEqual(statuses(second), ["modify writeRole", "remove canWrite"]);
  assert.deepEqual(named(second.knots, "writeRole"), named(first.knots, "writeRole"));
  // What the plan still removes is still unlinked from a knot that is as in the code: it stays a change.
  const third = planOf(reply([{ status: "keep", identities: [at(exposures[1]!)] }], after(second)));
  assert.deepEqual(third.knots, second.knots);
  // What was decided of the exposure itself stays when the removal is taken back, without what followed from the removal.
  const changed = planOf(
    reply([{ ...modified(exposures[1]!, {}, at(exposures[1]!)), does: "Is audited." }], after(second)),
  );
  const { description, links } = named(changed.knots, "writeRole");
  assert.equal(description, `Is audited.\n${texts.plan.lostLink("guards", "canWrite", "Not needed.")}`);
  assert.equal(links.length, 2);
  const back = planOf(reply([{ status: "keep", identities: [at(canWrite!)] }], after(changed)));
  assert.deepEqual(statuses(back), ["modify writeRole"]);
  assert.equal(back.decided, undefined);
  assert.equal(named(back.knots, "writeRole").description, "Is audited.");
  assert.equal(named(back.knots, "writeRole").links.length, 3);
  // All of the plan may be taken back.
  assert.deepEqual(planOf(reply([{ status: "keep", identities: [at(canWrite!)] }], after(second))), {
    knots: [],
    architecture: [],
  });
  assert.deepEqual(findingsOf(reply([{ status: "keep", identities: ["ghost"] }], after(third))), [
    texts.plan.finding("ghost", texts.plan.unknownIdentity("ghost")),
  ]);
});

test("a change of an internal declaration that the user takes back leaves the plan", () => {
  const reader = node(21, "operation", "readLedger");
  const ledger = {
    identity: internalDeclarationIdentity("ledger.ts", ["[]", "Ledger"]),
    name: "Ledger",
    spans: [],
    readers: [reader.id],
    lexicalNames: ["Ledger"],
    usedOutsideNodes: false,
    typeOnly: true,
  };
  const context = planContext(
    { ...graph, definitions: [...graph.definitions, reader] },
    { reserved: [], declarations: [ledger] },
  );
  const change = { status: "modify", identities: [ledger.identity], does: "Changes the amount." };
  const planned = planOf(decide(context, [], said(change)));
  const kept = decide(context, planned.knots, said({ status: "keep", identities: [ledger.identity] }));
  assert.deepEqual(planOf(kept).knots, []);
});

test("a node that a factory returns is called what the page calls it, on its line and where the chat asks for it", () => {
  const made = { ...node(9, "query", "repository", [["requirements", 5]]), made: "repository.findRole" };
  const context = planContext({ ...graph, definitions: [...graph.definitions, made] });
  const line = graphLines(context, []).find((line) => nodeOf(line).ref === refIn(context, made))!;
  assert.equal(nodeOf(line).name, "repository.findRole");
  assert.deepEqual(
    graphLines(context, [], ["repository.findRole"]).map((line) => nodeOf(line).name),
    ["repository.findRole", "renameRoleOperation"],
  );
});

test("a plan can have the first composition of an application, and one in another, and no kind that is not of OpenKnot", () => {
  const plan = planOf(
    check([
      created("composition", "roleExposures", [{ rel: "members", to: ref(exposure) }]),
      created("composition", "allExposures", [{ rel: "members", to: "roleExposures" }]),
    ]),
  );
  assert.deepEqual(
    plan.architecture.map(({ kind, name }) => [kind, name]),
    [
      ["composition", "roleExposures"],
      ["composition", "allExposures"],
    ],
  );
  assert.deepEqual(findingsOf(check([created("group", "roles")])), [
    texts.plan.finding("roles", texts.architecture.unknownKind("group", [...knotKinds])),
  ]);
});

test("the last link by a relation is not dropped in silence: an exposure is not left without a guard or a handler", () => {
  const { general, shared, run, reply, at } = guarded();
  // Both of its guards go: what guards it then is for the chat to say.
  const unguarded = findingsOf(reply([{ status: "remove", identities: [...general, shared].map(at), does: "Opens." }]));
  assert.ok(unguarded.includes(texts.plan.finding("canRead", texts.plan.stillUsed("readRole", "guards"))));
  assert.ok(unguarded.includes(texts.plan.finding("inScope", texts.plan.stillUsed("writeRole", "guards"))));
  assert.deepEqual(findingsOf(reply([removed(at(run), "Goes.")])), [
    texts.plan.finding("runRole", texts.plan.stillUsed("readRole", "handler")),
    texts.plan.finding("runRole", texts.plan.stillUsed("writeRole", "handler")),
  ]);
});

test("a link that no knot of the entry has cannot be dropped, and one that only some of them have is dropped from those", () => {
  const { general, shared, exposures, run, at, reply, named } = guarded();
  const both = exposures.map(at);
  const wrong = { rel: "guards", to: at(run) };
  assert.deepEqual(
    findingsOf(reply([{ status: "modify", identities: both, does: "Changes.", drop: linksTo([wrong]) }])),
    [texts.plan.finding(at(run), texts.plan.nothingToDrop("guards", at(run)))],
  );
  const drop = linksTo([{ rel: "guards", to: at(general[0]!) }]);
  const plan = planOf(reply([{ status: "modify", identities: both, does: "Uses inScope.", drop }]));
  assert.deepEqual(
    named(plan.knots, "readRole").links.filter(({ rel }) => rel === "guards"),
    [{ rel: "guards", to: identity(shared) }],
  );
  assert.equal(named(plan.knots, "writeRole").links.length, 3);
});

test("a line of the graph has where a node is, what it takes and gives, and that nothing wires it", () => {
  const typed = withContract(node(9, "command", "closeRole", [["requirements", 5]]), {
    input: "{ id: string }",
    output: "Role | undefined",
  });
  // A name that holds spaces, quotes and what looks like a reference is told as a string, and is not taken for another token.
  const odd = node(10, "guard", 'odd "name" #7', [["requirements", 4]]);
  const current = { ...graph, definitions: [...graph.definitions, typed, odd], unused: [typed.id] };
  const context = planContext(current);
  const lines = graphLines(context, []);
  const lineOf = (target: GraphNode) => lines.find((line) => nodeOf(line).ref === refIn(context, target))!;
  assert.equal(
    lineOf(typed),
    `${refIn(context, typed)} command closeRole @roles.ts:9 ${JSON.stringify(texts.blueprint.unwired.notWired)} ` +
      `input="{ id: string }" output="Role | undefined" requirements:${refIn(context, operation)}`,
  );
  assert.equal(nodeOf(lineOf(odd)).name, 'odd "name" #7');
  assert.equal(lines.length, context.references.size);

  // Around a node are the nodes that it is linked to, by its name as by its reference.
  for (const around of ["closeRole", refIn(context, typed)]) {
    assert.deepEqual(
      graphLines(context, [], [around]).map((line) => nodeOf(line).name),
      ["closeRole", "renameRoleOperation"],
    );
  }
});

test("a contract is decided with a knot, is told on its line, and says only the parts that its kind has", () => {
  const input = "{ name: string }";
  const first = planOf(
    check([
      { ...created("operation", "createRoleOperation"), contract: { input, output: "Role" } },
      { ...modified(command), contract: { output: "Role" } },
    ]),
  );
  assert.deepEqual(
    first.knots.map(({ contract }) => contract),
    [{ input, output: "Role" }, { output: "Role" }],
  );
  assert.deepEqual(
    first.architecture.map(({ contract }) => contract),
    first.knots.map(({ contract }) => contract),
  );
  const context = planContext(graph);
  assert.ok(
    graphLines(context, first.knots).some(
      (line) =>
        line.startsWith("new operation createRoleOperation ") && line.endsWith(`input="${input}" output="Role"`),
    ),
  );
  // What is decided later changes the parts that it says.
  const second = planOf(
    check(
      [{ status: "modify", identities: ["createRoleOperation"], does: "Tells no role.", contract: { output: "void" } }],
      {
        head: first.knots,
      },
    ),
  );
  assert.deepEqual(second.knots[0]!.contract, { input, output: "void" });
  const [finding] = findingsOf(check([{ ...created("guard", "canCreateRole"), contract: { events: "RoleEvent" } }]));
  assert.match(finding!, /^canCreateRole · .*events/);
});
