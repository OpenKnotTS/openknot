import { nodeRelations } from "../src/graph.ts";
import type { Graph, GraphNode } from "../src/graph.ts";
import { nodeIdentity } from "../src/identity.ts";
import type { PlanKnot } from "../src/plan-knot.ts";
import { blueprintData, proposedGraph } from "../src/ui/blueprint-data.ts";
import { nodeIdentities } from "../src/ui/blueprint-data/identity.ts";
import { applicationGraph } from "./fixtures/containers.ts";
import { temporaryWorkspace } from "./fixtures/workspace.ts";
import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, test } from "node:test";
import type { TestContext } from "node:test";

type Data = ReturnType<typeof blueprintData>;
type Ref = Data["graphLayouts"][string]["roots"][number];

const entry = { kind: "app", name: "application", file: "main.ts", line: 1 };

/** Every primitive of OpenKnot that a view is of, each used by the next, in one application. */
const source = `import { created, error, failure, model, operation, reader, success } from "@openknot-ts/behavior";
import { command, expose, guard, listener, publisher, query, scheduler, writer } from "@openknot-ts/flow";
import { defineApplication, runApplication } from "@openknot-ts/wire";
type Opened = { readonly type: "Opened" };
const Gone = error("Gone", (id: string) => ({ message: "gone", id, reason: "gone" }), { expected: true });
const Account = model<{ readonly id: string }>()({
  mutations: { open: (input: { id: string }) => success(input), close: (input: { id: string }) => success(input) },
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
const open = command<string, string>()({ requirements: { opening, store, events, find }, run: async (input) => success(input) });
const look = query<string, string>()({ requirements: { find }, run: async (input) => success(input) });
// A query that names a writer and a publisher: a query never has them.
const audit = query<string, string>()({ requirements: { find, store, events }, run: async (input) => success(input) });
const first = guard()({ run: () => failure(Gone("denied")) });
const second = guard()({
  run: () => {
    throw Gone("strict");
  },
});
const view = query<string, string>()({ run: (input) => success(input) });
export const api = expose({ handler: open, view, guards: { first } });
export const read = expose({ handler: look });
export const ordered = expose({ handler: audit, guards: { second, first } });
const logIt = command<Opened, string>()({ run: () => success("logged") });
export const onOpened = listener({ handler: logIt });
// A listener that requires the command that it runs, instead of naming it as its handler.
export const viaRun = listener<Opened>()({ requirements: { logIt }, run: async () => success(undefined) });
export const tick = scheduler({ schedule: { every: { minutes: 5 } }, handler: command<void, string>()({ run: () => success("tick") }) });
runApplication(defineApplication({ inputs: [api, read, ordered, onOpened, viaRun, tick] }));
`;

/** What the knots around a knot say, by section and by the names of the knots, in the order that the sections have. */
const around = (data: Data, ref: Ref) => {
  const found = new Map<string, string[]>();
  for (const child of ref.children) {
    found.set(child.section!, [...(found.get(child.section!) ?? []), data.N[child.id]!.name]);
  }
  return Object.fromEntries(found);
};
const rootNamed = (data: Data, mode: string, name: string) => {
  const found = data.graphLayouts[mode]!.roots.find((root) => data.N[root.id]?.name === name);
  assert.ok(found, `${mode} has ${name}`);
  return found;
};
/** The rows that a knot says of what it declares, which are those of its knot of metadata, at its right. */
const metadata = (data: Data, ref: Ref) =>
  Object.fromEntries(
    ref.children
      .filter((child) => child.section === "metadata")
      .flatMap((child) => (data.N[child.id]!.details ?? []).map(({ label, value }) => [label, value])),
  );
/** The names of what a knot lists, which it opens and closes in place: what it requires. */
const requirements = (data: Data, ref: Ref) => data.N[ref.id]!.expandable?.map(({ text }) => text);

describe("The primitives of OpenKnot say what they declare, each kind as its own view", () => {
  // The application is read once, by the first test that needs it.
  let loaded: Promise<{ data: Data; graph: Graph }> | undefined;
  const load = (t: TestContext) =>
    (loaded ??= (async () => {
      const root = await temporaryWorkspace(t, "studio-primitive-views-");
      await writeFile(join(root, "main.ts"), source);
      const { structuredContent } = await applicationGraph(root);
      assert.ok("descriptionGraph" in structuredContent);
      const graph = structuredContent.descriptionGraph as Graph;
      return { data: blueprintData(graph, entry), graph };
    })());

  test("every section of a view is in the table of the page, and every knot that one only refers to has no knots of its own", async (t) => {
    const { data } = await load(t);
    const { sectionSides } = await import("../src/ui/blueprint/model.js");
    const { runSections } = await import("../src/ui/blueprint-data/relations.ts");
    // What a knot runs is not a reference, on the page and in the data alike: it has the knots that it runs below it.
    for (const section of runSections) {
      assert.equal(sectionSides[section]!.reference, false, `${section} is not a reference`);
    }
    const seen = new Set<string>();
    const visit = (refs: Ref[], held: boolean) => {
      for (const ref of refs) {
        if (ref.section) {
          seen.add(ref.section);
          assert.ok(Object.hasOwn(sectionSides, ref.section), `${ref.section} is in the table`);
          if (sectionSides[ref.section]!.reference) {
            assert.deepEqual(ref.children, [], `${data.N[ref.id]!.name} has no knots of its own`);
          }
        }
        visit(ref.children, true);
        visit(ref.members ?? [], true);
        assert.ok(!held || ref.section || ref.relation !== undefined || ref.members, "a knot below another says why");
      }
    };
    for (const layout of Object.values(data.graphLayouts)) {
      visit(layout.roots, false);
    }
    assert.ok(seen.size > 10, [...seen].join());
  });

  test("a model without invariants shows only mutations and queries", async (t) => {
    const { data } = await load(t);
    const account = rootNamed(data, "behavior:model", "Account");
    assert.deepEqual(metadata(data, account), {});
    assert.deepEqual(
      account.children.map((child) => [data.N[child.id]!.name, child.section]),
      [
        ["open", "mutations"],
        ["close", "mutations"],
        ["byId", "queries"],
      ],
    );
    // A mutation says its model above it, and a mutation that cannot fail has no error.
    assert.deepEqual(
      account.children[0]!.children.map((child) => [data.N[child.id]!.name, child.section]),
      [
        ["Account", "model"],
        ["opening", "usedBy"],
      ],
    );
    const open = data.N[account.children[0]!.id]!;
    assert.equal(open.type, "Model mutation");
    assert.equal(data.N[account.children[2]!.id]!.type, "Model query");
    assert.deepEqual([open.source?.path, open.source?.line], ["main.ts", 7]);
    assert.match(open.source!.text, /^open: \(input: \{ id: string \}\) => success\(input\)/);
  });

  const operationAround = (data: Data) => around(data, rootNamed(data, "behavior:operation", "opening"));

  test("an operation shows its input, callers, models, events and errors", async (t) => {
    const { data } = await load(t);
    assert.deepEqual(operationAround(data), {
      metadata: ["Metadata"],
      usedBy: ["open"],
      models: ["Account"],
      publishes: ["Opened"],
      raises: ["Gone"],
    });
  });

  test("a reader and a writer have what uses them, and their contract as metadata", async (t) => {
    const { data } = await load(t);
    const reader = rootNamed(data, "behavior", "find");
    assert.deepEqual(around(data, reader), { usedBy: ["open", "look", "audit"], metadata: ["Metadata"] });
    assert.deepEqual(metadata(data, reader), { Input: "id: string", Output: "Promise<string>" });
    const writer = rootNamed(data, "flow", "store");
    assert.deepEqual(around(data, writer), { usedBy: ["open", "audit"], metadata: ["Metadata"] });
    assert.deepEqual(metadata(data, writer), { Input: "id: string", Output: "Promise<void>" });
  });

  test("a publisher has the same, and the event that it publishes", async (t) => {
    const { data } = await load(t);
    const publisher = rootNamed(data, "flow", "events");
    assert.deepEqual(around(data, publisher), { usedBy: ["open", "audit"], publishes: ["Opened"] });
  });

  test("an event has the publishers that publish it, and the listeners that listen to it, and never an operation", async (t) => {
    const { data } = await load(t);
    const event = data.graphLayouts["behavior:event"]!.roots.find((root) => data.N[root.id]!.name === "Opened")!;
    assert.deepEqual(around(data, event), { publishedBy: ["events"], listenedBy: ["onOpened", "viaRun"] });
    // The operation emits the event too, and is not among them.
    const kinds = event.children.map((child) => data.N[child.id]!.type);
    assert.deepEqual(kinds, ["Publisher", "Listener", "Listener"]);
  });

  test("an error says the knots that it is the outcome of, and nothing else", async (t) => {
    const { data } = await load(t);
    const gone = data.graphLayouts["behavior:error"]!.roots.find((root) => data.N[root.id]!.name === "Gone")!;
    // It is the outcome of the operation that returns it and of the guard that fails with it, and the guard that throws it is not
    // one: that is a violation, which no knot says.
    assert.deepEqual(around(data, gone), { outcomeOf: ["opening", "first"] });
    assert.equal(data.N[gone.id]!.details, undefined);
  });

  test("nested knots keep their callers from exposure to operation", async (t) => {
    const { data } = await load(t);
    const api = rootNamed(data, "flow", "api");
    const run = (ref: Ref, section: string) => ref.children.filter((child) => child.section === section);

    // The exposure runs its guard, then its command, then its view; the command has what it runs below it, and not the exposure.
    const [open] = run(api, "handler");
    assert.equal(data.N[open!.id]!.name, "open");
    assert.deepEqual(around(data, open!), {
      usedBy: ["api"],
      operations: ["opening"],
      writers: ["store"],
      publishers: ["events"],
      metadata: ["Metadata"],
    });
    assert.equal(
      api.children.filter(({ section }) => section === "view").length,
      1,
      "the view is a knot of the exposure too",
    );
    // The operation that the command runs has its model, its events and its errors: the knots of Behavior.
    const [opening] = run(open!, "operations");
    assert.deepEqual(metadata(data, opening!), { Input: "string", Output: "string" });
    assert.deepEqual(around(data, opening!), {
      usedBy: ["open"],
      metadata: ["Metadata"],
      models: ["Account"],
      publishes: ["Opened"],
      raises: ["Gone"],
    });
    // A query runs only its operations, whatever it requires: below the exposure that runs it, it has none.
    const [audit] = run(rootNamed(data, "flow", "ordered"), "handler");
    assert.equal(data.N[audit!.id]!.name, "audit");
    assert.deepEqual(around(data, audit!), { usedBy: ["ordered"], metadata: ["Metadata"] });
  });

  test("a command has what uses it, what it runs below it and its Unit of Work as metadata, and lists what it requires", async (t) => {
    const { data } = await load(t);
    const command = rootNamed(data, "flow", "open");
    // A reader is only in what the command requires, which the knot lists, and is no knot around it.
    assert.deepEqual(around(data, command), {
      usedBy: ["api"],
      operations: ["opening"],
      writers: ["store"],
      publishers: ["events"],
      metadata: ["Metadata"],
    });
    assert.deepEqual(metadata(data, command), {
      Input: "string",
      Output: "string",
      "Unit of Work": "defaultUnitOfWork",
    });
    assert.deepEqual(requirements(data, command), ["opening", "store", "events", "find"]);
  });

  test("a query runs only its operations, whatever it requires", async (t) => {
    const { data } = await load(t);
    const look = rootNamed(data, "flow", "look");
    assert.deepEqual(around(data, look), { usedBy: ["read"], metadata: ["Metadata"] });
    assert.deepEqual(requirements(data, look), ["find"]);
    // A query that requires a writer and a publisher runs neither: they are in what it requires.
    const audit = rootNamed(data, "flow", "audit");
    assert.deepEqual(around(data, audit), { usedBy: ["ordered"], metadata: ["Metadata"] });
    assert.deepEqual(requirements(data, audit), ["find", "store", "events"]);
  });

  test("a listener has the event that it consumes and its handler, and a scheduler its schedule as metadata and its handler", async (t) => {
    const { data } = await load(t);
    const listener = rootNamed(data, "flow", "onOpened");
    assert.deepEqual(around(data, listener), { consumes: ["Opened"], handler: ["logIt"] });
    // What a listener requires, of the kinds of the commands and the queries, is what it runs.
    const viaRun = rootNamed(data, "flow", "viaRun");
    assert.deepEqual(around(data, viaRun), { consumes: ["Opened"], handler: ["logIt"] });
    assert.deepEqual(requirements(data, viaRun), ["logIt"]);
    const scheduler = rootNamed(data, "flow", "tick");
    assert.deepEqual(Object.keys(around(data, scheduler)).sort(), ["handler", "metadata"]);
    assert.equal(metadata(data, scheduler).Schedule, "Every 5 minutes");
  });

  test("an exposure has its guards in the order that it declares them, then its handler, then its view, if it declares one", async (t) => {
    const { data } = await load(t);
    const ordered = rootNamed(data, "flow", "ordered");
    assert.deepEqual(around(data, ordered), {
      guards: ["second", "first"],
      handler: ["audit"],
      metadata: ["Metadata"],
    });
    const api = rootNamed(data, "flow", "api");
    assert.deepEqual(around(data, api), {
      guards: ["first"],
      handler: ["open"],
      view: ["view"],
      metadata: ["Metadata"],
    });
    assert.equal(metadata(data, api).Input, "string");
    // What follows is run after what precedes it, and the line to it comes from what precedes it: the handler follows the guards, and
    // the view follows the handler.
    const [guard, handler, view] = api.children.filter(({ section }) =>
      ["guards", "handler", "view"].includes(section ?? ""),
    );
    assert.equal(handler!.after, guard!.id);
    assert.equal(view!.after, handler!.id);
    // An exposure that declares no guard has its handler follow itself, and one that declares no view has none.
    const read = rootNamed(data, "flow", "read");
    assert.deepEqual(around(data, read), { handler: ["look"], metadata: ["Metadata"] });
    assert.equal(read.children[0]!.after, undefined);
  });

  test("the errors of a guard are those that it fails with as an outcome, and what it throws is no error of its knot", async (t) => {
    const { data } = await load(t);
    const [first, second] = [rootNamed(data, "flow", "first"), rootNamed(data, "flow", "second")];
    assert.deepEqual(
      Object.fromEntries(Object.entries(around(data, first)).map(([section, names]) => [section, [...names].sort()])),
      { usedBy: ["api", "ordered"], raises: ["Gone"] },
    );
    assert.deepEqual(around(data, second), { usedBy: ["ordered"] });
  });

  test("a knot that no section says is a knot of the graph, and each knot of a view leads to a node of it", async (t) => {
    const { data, graph } = await load(t);
    for (const layout of Object.values(data.graphLayouts)) {
      const walk = (refs: Ref[]) => {
        for (const ref of refs) {
          assert.ok(data.N[ref.id], `${ref.id} is a knot`);
          walk([...ref.children, ...(ref.members ?? [])]);
        }
      };
      walk(layout.roots);
    }
    assert.ok(graph.definitions.length >= 20, `${graph.definitions.length} nodes`);
  });
});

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
const requires = (...ids: number[]): Partial<GraphNode> => ({
  sections: [{ name: "requirements", entries: ids.map((id) => ({ name: `r${id}`, id })) }],
  dependencies: ids.map((id) => ({ name: `r${id}`, id, optional: false })),
});

test("a topic has its guards, the commands that publish into it, what subscribes to it, and its types as metadata", async () => {
  const graph: Graph = {
    root: "/work",
    problems: [],
    definitions: [
      node(1, "guard", "admit"),
      node(2, "topic", "feed", {
        sections: [
          { name: "guards", entries: [{ name: "admit", id: 1 }] },
          { name: "key type", entries: [{ name: "key type", value: "string" }] },
          { name: "message type", entries: [{ name: "message type", value: "Opened" }] },
        ],
      }),
      node(3, "command", "announce", requires(2)),
      node(4, "unit", "socket", requires(2)),
      node(5, "plug", "realtime", {
        sections: [{ name: "port", entries: [{ name: "feed", id: 2 }] }],
        references: [2],
      }),
    ],
  };
  const data = blueprintData(graph, entry);
  const feed = rootNamed(data, "flow", "feed");
  assert.equal(data.infrastructure.n5!.side, "output");
  assert.equal(data.infrastructure.n4, undefined);
  assert.equal(data.plugByPort.n2!.root, "n5");
  assert.deepEqual(around(data, rootNamed(data, "flow", "announce")).topics, ["feed"]);
  assert.deepEqual(around(data, feed), {
    topicGuards: ["admit"],
    publishedInto: ["announce"],
    subscribedBy: ["socket"],
    metadata: ["Metadata"],
  });
  // The guards of a topic are at its left, and under them the knots that publish into it, and the flow is from them to it; what
  // subscribes is at its right.
  const { sectionSides, sectionOrder } = await import("../src/ui/blueprint/model.js");
  assert.deepEqual(sectionSides.topicGuards, { side: "left", flow: "in", reference: true });
  assert.deepEqual(sectionSides.publishedInto, { side: "left", flow: "in", reference: true });
  assert.ok(sectionOrder.indexOf("topicGuards") < sectionOrder.indexOf("publishedInto"));
  assert.equal(sectionSides.subscribedBy!.side, "right");
  assert.deepEqual(metadata(data, feed), { Key: "string", Message: "Opened" });
});

test("a broadcast has its guards, publishers, subscribers and message type metadata", () => {
  const graph: Graph = {
    root: "/work",
    problems: [],
    definitions: [
      node(1, "guard", "admit"),
      node(2, "broadcast", "updates", {
        sections: [
          { name: "guards", entries: [{ name: "admit", id: 1 }] },
          { name: "message type", entries: [{ name: "message type", value: "Opened" }] },
        ],
      }),
      node(3, "command", "announce", requires(2)),
      node(4, "unit", "socket", requires(2)),
    ],
  };
  const data = blueprintData(graph, entry);
  const updates = rootNamed(data, "flow", "updates");
  assert.deepEqual(around(data, updates), {
    topicGuards: ["admit"],
    publishedInto: ["announce"],
    subscribedBy: ["socket"],
    metadata: ["Metadata"],
  });
  assert.deepEqual(metadata(data, updates), { Message: "Opened" });
});

test("the plug of a knot is a link in the knot, and no knot around it", () => {
  const graph: Graph = {
    root: "/work",
    problems: [],
    definitions: [
      node(1, "reader", "find"),
      node(2, "writer", "store"),
      node(3, "plug", "storage", {
        sections: [{ name: "port", entries: [{ name: "find", id: 1 }] }],
        references: [1],
      }),
    ],
  };
  const data = blueprintData(graph, entry);
  assert.deepEqual(around(data, rootNamed(data, "behavior", "find")), {});
  assert.deepEqual(around(data, rootNamed(data, "flow", "store")), {});
  // The knot that a plug binds has the link to it, which opens the implementation, and the knot that none binds has none.
  assert.ok(data.plugByPort.n1);
  assert.equal(data.plugByPort.n2, undefined);
});

/** The knots below the knot of a node in the Application, by name. */
const below = (data: Data, ref: Ref) => ref.children.map((child) => data.N[child.id]!.name);

describe("what a knot requires is listed by it, and only the operations, writers and publishers are knots below it", () => {
  const requiring = (): Graph => ({
    root: "/work",
    problems: [],
    definitions: [
      node(1, "reader", "find"),
      node(2, "query", "look"),
      node(3, "command", "open", requires(1, 2, 4, 5)),
      node(4, "operation", "opening"),
      node(5, "writer", "store"),
      node(6, "expose", "api", {
        sections: [{ name: "handler", entries: [{ name: "look", id: 2 }] }],
        dependencies: [{ name: "look", id: 2, optional: false }],
      }),
    ],
    app: node(10, "app", "application", {
      sections: [
        {
          name: "inputs",
          entries: [
            { name: "open", id: 3 },
            { name: "api", id: 6 },
          ],
        },
      ],
    }),
  });
  const application = (data: Data) => {
    const layout = Object.values(data.graphLayouts).find(({ category }) => category === "container")!;
    return layout.roots[0]!.children;
  };

  test("a query and a reader that a command requires are in its list, and no knots below it, while their own views have them", () => {
    const data = blueprintData(requiring(), entry);
    const open = application(data).find((ref) => data.N[ref.id]!.name === "open")!;
    assert.deepEqual(below(data, open), ["opening", "store"]);
    assert.deepEqual(requirements(data, open), ["find", "look", "opening", "store"]);
    // The relations are the graph's own, and each primitive is a knot of its own view.
    rootNamed(data, "behavior", "find");
    rootNamed(data, "flow", "look");
  });

  test("an exposure keeps the query that it runs as its handler", () => {
    const data = blueprintData(requiring(), entry);
    const api = application(data).find((ref) => data.N[ref.id]!.name === "api")!;
    assert.deepEqual(below(data, api), ["look"]);
  });

  test("the requirements that a plan proposes follow the declared ones", () => {
    const graph = requiring();
    // The graph names a declared node by its declaration, which is what `nodeIdentity` reads, and the fixture's nodes have none.
    const declared = (target: GraphNode) => {
      target.location = { ...target.location!, declaration: target.names[0]! };
      return target;
    };
    const reader = declared(graph.definitions.find((target) => target.kind === "reader")!);
    const query = declared(graph.definitions.find((target) => target.kind === "query")!);
    const other = declared(node(7, "command", "other", requires(4)));
    graph.definitions.push(other);
    graph.app!.sections![0]!.entries.push({ name: "other", id: 7 });
    // The identities of the knot and of its links exist, and each names a node of its own, before the knot is built.
    const opening = declared(graph.definitions.find((target) => target.kind === "operation")!);
    const identities = [other, opening, reader, query].map((target) => nodeIdentity(target, "/work"));
    assert.ok(identities.every((identity) => identity !== undefined));
    assert.equal(new Set(identities).size, 4);
    // One knot of the plan holds every relation that the knot has after the change: the one it keeps and the two it adds.
    const knot: PlanKnot = {
      status: "modify",
      kind: "command",
      name: "other",
      identity: identities[0],
      description: "Reads more.",
      links: identities.slice(1).map((to) => ({ rel: "requirements", to: to! })),
    };
    const data = blueprintData(proposedGraph(graph, [knot]).graph, entry);
    const open = application(data).find((ref) => data.N[ref.id]!.name === "other")!;
    assert.deepEqual(below(data, open), ["opening"]);
    assert.deepEqual(requirements(data, open), ["opening", "find", "look"]);
  });

  test("an exposure that keeps a guard and is given a new one is wrapped by both, in the one section of its guards", () => {
    const declared = (target: GraphNode) => {
      target.location = { ...target.location!, declaration: target.names[0]! };
      return target;
    };
    const known = declared(node(41, "guard", "readActivity"));
    const handler = declared(node(42, "query", "activityById"));
    const exposure = declared(
      node(43, "expose", "activityExposure", {
        sections: [
          { name: "guards", entries: [{ name: "access", id: 41 }] },
          { name: "handler", entries: [{ name: "handler", id: 42 }] },
        ],
      }),
    );
    const graph: Graph = { root: "/work", problems: [], definitions: [known, handler, exposure] };
    const identity = (target: GraphNode) => nodeIdentity(target, "/work")!;
    const added: PlanKnot = {
      status: "new",
      kind: "guard",
      name: "ownActivity",
      description: "Checks whose the activity is.",
      links: [],
    };
    const modified: PlanKnot = {
      status: "modify",
      kind: "expose",
      name: "activityExposure",
      identity: identity(exposure),
      description: "Is guarded twice.",
      links: [
        { rel: "guards", to: identity(known) },
        { rel: "guards", to: "ownActivity" },
        { rel: "handler", to: identity(handler) },
      ],
    };
    const { graph: proposed, removed } = proposedGraph(graph, [added, modified]);
    const sections = proposed.definitions.find(({ id }) => id === 43)!.sections!;
    assert.deepEqual(
      sections.map(({ name, entries }) => [name, entries.length]),
      [
        ["guards", 2],
        ["handler", 1],
      ],
    );
    assert.deepEqual(
      blueprintData(proposed, entry).N.n43!.guards?.map(({ name }) => name),
      ["readActivity", "ownActivity"],
    );
    assert.deepEqual(removed, []);
    // The graph that the plan is of is as it was.
    assert.equal(exposure.sections![0]!.entries.length, 1);
  });

  test("a knot that is modified gives all the relations of its node, and the one that it leaves out is gone", () => {
    const declared = (target: GraphNode) => {
      target.location = { ...target.location!, declaration: target.names[0]! };
      return target;
    };
    const user = declared(node(21, "model", "User"));
    const token = declared(node(22, "model", "Token"));
    const assign = declared(
      node(23, "operation", "setNotificationToken", {
        models: [
          { name: "User", id: 21 },
          { name: "Token", id: 22 },
        ],
      }),
    );
    const graph: Graph = { root: "/work", problems: [], definitions: [user, token, assign] };
    const identity = (target: GraphNode) => nodeIdentity(target, "/work")!;
    const knot: PlanKnot = {
      status: "modify",
      kind: "operation",
      name: "setNotificationToken",
      identity: identity(assign),
      description: "Stores the token alone.",
      links: [{ rel: "models", to: identity(token) }],
    };
    const { graph: proposed, removed } = proposedGraph(graph, [knot]);
    const modelsOf = (from: Graph) => from.definitions.find(({ id }) => id === 23)!.models?.map(({ name }) => name);
    // The graph has both, the knot keeps one, and the other is not drawn.
    assert.deepEqual(modelsOf(graph), ["User", "Token"]);
    assert.deepEqual(modelsOf(proposed), ["Token"]);
    // What the baseline has and the proposed graph has not is what the plan removes: the one relation, of the one node.
    assert.deepEqual(
      removed.map(({ from, relation, name }) => ({ from, relation, name })),
      [{ from: 23, relation: "models", name: "User" }],
    );
    // A node that no knot is of keeps what it has.
    assert.deepEqual(
      proposed.definitions.filter(({ id }) => id !== 23),
      [user, token],
    );
    // The knot of the node says the relation as removed, and leads to the knot of what it led to; the relation that it keeps is not.
    const data = blueprintData(proposed, entry, undefined, removed);
    assert.deepEqual(data.N.n23!.removed, [{ text: "User", relation: "models", id: "n21" }]);
    assert.deepEqual(
      data.N.n23!.sections?.find(({ key }) => key === "model")?.groups[0]?.rows.map(({ text }) => text),
      ["Token"],
    );
    // A knot that keeps all that the node has removes nothing.
    const kept = proposedGraph(graph, [{ ...knot, links: [...knot.links, { rel: "models", to: identity(user) }] }]);
    assert.deepEqual(kept.removed, []);
  });

  test("a node that no source declares is named as the planner names it: the relation that a knot keeps to it stays, and one that it leaves out is removed", () => {
    const declared = (target: GraphNode) => {
      target.location = { ...target.location!, declaration: target.names[0]! };
      return target;
    };
    const token = declared(node(22, "model", "Token"));
    // The unit of work that nothing declares, which the command and the unit itself have relations with.
    const unit = node(31, "unit-of-work", "defaultUnitOfWork", {
      sections: [{ name: "requirements", entries: [{ name: "Token", id: 22 }] }],
    });
    const command = declared(
      node(33, "command", "createRole", {
        sections: [
          { name: "unitOfWork", entries: [{ name: "defaultUnitOfWork", id: 31 }] },
          { name: "requirements", entries: [{ name: "Token", id: 22 }] },
        ],
      }),
    );
    const graph: Graph = { root: "/work", problems: [], definitions: [token, unit, command] };
    const { identityOf } = nodeIdentities(graph);
    assert.equal(nodeIdentity(unit, "/work"), undefined);
    const unitIdentity = identityOf(unit)!;
    const tokenIdentity = nodeIdentity(token, "/work")!;
    const knot: PlanKnot = {
      status: "modify",
      kind: "command",
      name: "createRole",
      identity: nodeIdentity(command, "/work")!,
      description: "Creates the role.",
      links: [
        { rel: "unitOfWork", to: unitIdentity },
        { rel: "requirements", to: tokenIdentity },
      ],
    };
    const relationsOf = (from: Graph, id: number) =>
      nodeRelations(from.definitions.find((target) => target.id === id)!).map(({ relation, id: to }) => [relation, to]);

    // The knot keeps both relations, the one to the node that has no declaration as well, and nothing is removed.
    const kept = proposedGraph(graph, [knot]);
    assert.deepEqual(kept.removed, []);
    assert.deepEqual(relationsOf(kept.graph, 33), [
      ["unitOfWork", 31],
      ["requirements", 22],
    ]);

    // The knot that leaves it out removes it, and says which.
    const left = proposedGraph(graph, [{ ...knot, links: [{ rel: "requirements", to: tokenIdentity }] }]);
    assert.deepEqual(
      left.removed.map(({ from, relation, name }) => ({ from, relation, name })),
      [{ from: 33, relation: "unitOfWork", name: "defaultUnitOfWork" }],
    );

    // A knot of the node that has no declaration is of that node: it is found by the same identity, and its links are all it has.
    const itself = proposedGraph(graph, [
      {
        status: "modify",
        kind: "unit-of-work",
        name: "defaultUnitOfWork",
        identity: unitIdentity,
        description: "The default.",
        links: [],
      },
    ]);
    assert.equal(itself.descriptions.get(31), "The default.");
    assert.deepEqual(
      itself.removed.map(({ from, relation, name }) => ({ from, relation, name })),
      [{ from: 31, relation: "requirements", name: "Token" }],
    );
  });
});

test("Flow distinguishes transaction hooks from Wire tasks and shows the declared handler contracts and schedules", async (t) => {
  const root = await temporaryWorkspace(t, "studio-flow-contracts-");
  await writeFile(
    join(root, "main.ts"),
    `
import { success } from "@openknot-ts/behavior";
import { command, expose, guard, hook, listener, publisher, scheduler, unitOfWork, topic, broadcast } from "@openknot-ts/flow";
import { defineApplication, runApplication, hook as task } from "@openknot-ts/wire";
const boot = task({ run() {} });
const audit = hook<{ status: string }>()({ run: () => success() });
const database = unitOfWork({ hooks: { beforeCommit: [audit], afterCompletion: [audit] } });
const check = guard<{ actor: string }>()({ run: () => success() });
const execute = command<void, string>()({ unitOfWork: database, run: () => success("done") });
const endpoint = expose({ guards: { check }, handler: execute });
const receive = command<string>()({ run: () => success() });
const forwarded = listener({ handler: receive });
const every = { minutes: 1, seconds: 5 } as const;
declare function consume(duration: typeof every): void;
const pulse = scheduler({ schedule: { every }, run: () => { consume(every); return success(); } });
const daily = scheduler({ schedule: { cron: "0 9 * * *", timeZone: "Europe/Athens" }, handler: execute });
const updates = topic<string, string>()({ guards: { check } });
const news = broadcast<string>()({});
const notices = publisher<string>();
const relay = listener<string>()({ requirements: { updates, news, notices }, run: async () => success() });
runApplication(defineApplication({ inputs: [endpoint, pulse, daily, updates, news, relay, forwarded], startupTasks: [boot] }));
`,
  );
  const { structuredContent } = await applicationGraph(root);
  assert.ok("descriptionGraph" in structuredContent);
  const graph = structuredContent.descriptionGraph as Graph;
  assert.deepEqual(graph.problems, []);
  const data = blueprintData(graph, entry);
  const flow = (name: string) => rootNamed(data, "flow", name);
  assert.deepEqual(
    data.graphLayouts["flow:flow-hook"]!.roots.map((r) => data.N[r.id]!.name),
    ["audit"],
  );
  assert.deepEqual(
    data.graphLayouts["infrastructure:hook"]!.roots.map((r) => data.N[r.id]!.name),
    ["boot"],
  );
  assert.deepEqual(around(data, flow("database")).hooks, ["audit"]);
  assert.deepEqual(around(data, flow("audit")).usedBy, ["database"]);
  assert.deepEqual(metadata(data, flow("audit")), {
    Phase: "database · Before commit\ndatabase · After completion",
    Input: "{ status: string }",
  });
  assert.equal(metadata(data, flow("check")).Input, "{ actor: string }");
  assert.equal(metadata(data, flow("execute")).Output, "string");
  assert.deepEqual(metadata(data, flow("pulse")), { Schedule: "Every 1 minute 5 seconds" });
  assert.equal(metadata(data, flow("daily")).Schedule, "0 9 * * * (Europe/Athens)");
  assert.deepEqual(metadata(data, flow("forwarded")), { Message: "string" });
  assert.deepEqual(metadata(data, flow("relay")), { Message: "string" });
  assert.deepEqual(metadata(data, flow("notices")), { Message: "string" });
  assert.deepEqual(around(data, flow("relay")), {
    topics: ["updates"],
    broadcasts: ["news"],
    publishers: ["notices"],
    metadata: ["Metadata"],
  });
  assert.deepEqual(around(data, flow("updates")).publishedInto, ["relay"]);
  assert.equal(around(data, flow("updates")).subscribedBy, undefined);
  assert.deepEqual(around(data, flow("news")).publishedInto, ["relay"]);
});
