import type { Graph, GraphNode } from "../src/graph.ts";
import { texts } from "../src/texts/index.ts";
import { blueprintData } from "../src/ui/blueprint-data.ts";
import { noOperationId } from "../src/ui/blueprint-data/shared.ts";
import type { LensRef } from "../src/ui/blueprint-data/types.ts";
import { definition, openPage } from "./fixtures/blueprint-page.ts";
import { choosePick } from "./fixtures/blueprint-picker.ts";
import { sceneAtRest } from "./fixtures/blueprint-scene.ts";
import { chooseKnot, searchFor } from "./fixtures/blueprint-search.ts";
import { files, workspace } from "./fixtures/discovery.ts";
import { skip, startBrowser } from "./fixtures/host-page.ts";
import { staticTargets } from "./fixtures/workspace.ts";
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";

const entry = { kind: "flow", name: "flow", file: "package.json", line: 1 };
const node = (id: number, kind: string, name: string, extra: Partial<GraphNode> = {}): GraphNode =>
  ({ ...definition(id, kind, name), ...extra }) as unknown as GraphNode;
const graphOf = (definitions: GraphNode[], unused: number[], extra: Partial<Graph> = {}): Graph => ({
  root: "/",
  definitions,
  problems: [],
  ...(unused.length ? { unused } : {}),
  ...extra,
});
/** The knots that a view has as roots, each with the section that it is in. */
const roots = (graph: Graph, mode: string) =>
  (blueprintData(graph, entry).graphLayouts[mode]?.roots ?? []).map(({ id, unwired }) => [id, unwired ?? null]);
const withModels = (): GraphNode[] => [
  node(1, "model", "Activity"),
  node(2, "model", "Team"),
  node(3, "model", "Shift"),
  node(4, "operation", "lonely", { models: [{ name: "Shift", id: 3 }] }),
  node(5, "reader", "roles"),
  node(6, "reader", "others"),
  node(7, "error", "Lost"),
  node(8, "operation", "busy", { models: [{ name: "Activity", id: 1 }] }),
];

describe("the knots of what nothing in the target wires are a section of their own, after the others", () => {
  test("in the Behavior of all its kinds: Unused for models and errors, and Not wired for any other kind", () => {
    const graph = graphOf(withModels(), [2, 3, 4, 6, 7]);
    // The knots that are wired come first, and then Unused, and then Not wired; none is among the knots of the others.
    assert.deepEqual(roots(graph, "behavior"), [
      ["n1", null],
      ["n8", null],
      ["n5", null],
      ["n2", "unused"],
      ["n3", "unused"],
      ["n7", "unused"],
      ["n4", "notWired"],
      ["n6", "notWired"],
    ]);
  });

  test("in the view of each kind, with one knot and with several", () => {
    const graph = graphOf(withModels(), [2, 3, 4, 6, 7]);
    assert.deepEqual(roots(graph, "behavior:model"), [
      ["n1", null],
      ["n2", "unused"],
      ["n3", "unused"],
    ]);
    // The operation that nothing wires is not under its model: it is a knot of the section, and the model that has it is a
    // knot of the Unused, and the wired model has its wired operation.
    assert.deepEqual(roots(graph, "behavior:operation"), [
      ["n8", null],
      ["n4", "notWired"],
    ]);
    assert.deepEqual(roots(graph, "behavior:reader"), [
      ["n5", null],
      ["n6", "notWired"],
    ]);
    assert.deepEqual(roots(graph, "behavior:error"), [["n7", "unused"]]);
    const model = blueprintData(graph, entry).graphLayouts["behavior:operation:grouped"]!.roots.find(
      ({ id }) => id === "n1",
    )!;
    assert.deepEqual(
      model.children.filter(({ section }) => section === "usages").map(({ id }) => id),
      ["n8"],
    );
  });

  test("in the Flow and the Infrastructure, whatever the kind", () => {
    const flow = graphOf(
      [
        node(1, "expose", "endpoint", { dependencies: [{ name: "handler", id: 2, optional: false }] }),
        node(2, "command", "handler"),
        node(3, "query", "orphan"),
        node(4, "unit", "clock"),
        node(5, "unit", "wired"),
      ],
      [3, 4],
    );
    assert.deepEqual(roots(flow, "flow"), [
      ["n1", null],
      ["n2", null],
      ["n3", "notWired"],
    ]);
    assert.deepEqual(roots(flow, "flow:query"), [["n3", "notWired"]]);
    assert.deepEqual(
      roots(flow, "infrastructure").map(([id, section]) => [id, section]),
      [
        ["n5", null],
        ["n4", "notWired"],
      ],
    );
    assert.deepEqual(roots(flow, "infrastructure:unit"), [
      ["n5", null],
      ["n4", "notWired"],
    ]);
  });

  test("a composition that holds nothing wired is a group of the section that holds its members", () => {
    const graph = graphOf(
      [
        node(1, "expose", "one"),
        node(2, "expose", "two"),
        node(3, "expose", "three"),
        node(4, "composition", "pair", { composition: "expose", members: [2, 3] } as Partial<GraphNode>),
      ],
      [2, 3, 4],
    );
    const flow = blueprintData(graph, entry).graphLayouts.flow!.roots;
    assert.deepEqual(
      flow.map(({ id, unwired, members }) => [id, unwired ?? null, (members ?? []).map(({ id }: LensRef) => id)]),
      [
        ["n1", null, []],
        ["n4", "notWired", ["n2", "n3"]],
      ],
    );
  });

  test("an error that nothing wires is under Unused only, and not under the errors that no operation raises", () => {
    const definitions = [node(1, "error", "Lost"), node(2, "error", "Kept")];
    const { N, graphLayouts } = blueprintData(graphOf(definitions, [1]), entry);
    assert.deepEqual(N[noOperationId]?.children, ["n2"]);
    assert.deepEqual(
      graphLayouts.behavior!.roots.map(({ id, unwired }) => [id, unwired ?? null]),
      [
        [noOperationId, null],
        ["n1", "unused"],
      ],
    );
    // With none of them raised, and the only one unused, there is no group of them at all.
    assert.equal(blueprintData(graphOf([node(1, "error", "Lost")], [1]), entry).N[noOperationId], undefined);
  });

  test("the overview has no model, no error and no knot that nothing wires", () => {
    const definitions = [
      node(1, "expose", "endpoint", { dependencies: [{ name: "handler", id: 2, optional: false }] }),
      node(2, "command", "handler"),
      node(3, "query", "orphan"),
      node(4, "model", "Activity"),
      node(5, "model", "Team"),
      node(6, "error", "Lost"),
    ];
    // The graph has no inputs, so that a knot that nothing uses is a root: the exposure, and not what is no start of a flow.
    const { rootLayout } = blueprintData(graphOf(definitions, [3, 5, 6]), entry);
    assert.deepEqual(
      rootLayout.columns.flat().filter((id) => ["n1", "n3", "n4", "n5", "n6"].includes(id)),
      ["n1"],
    );
  });
});

describe("the overview is of what the target wires, and what nothing wires is no part of it", () => {
  /** What an overview draws: the knots of its columns, and the plugs of its bays. */
  const drawn = (graph: Graph) => {
    const { rootLayout, infrastructure, plugByPort, N } = blueprintData(graph, entry);
    return { columns: rootLayout.columns, bays: Object.keys(infrastructure), plugByPort, N, infrastructure };
  };
  const uses = (id: number, ...of: number[]) => ({
    dependencies: of.map((required) => ({ name: "requires", id: required, optional: false })),
    id,
  });

  test("a knot that nothing wires, and that requires a wired one, does not make that one a knot that something uses", () => {
    const behavior = graphOf([node(1, "operation", "opA"), node(2, "operation", "opB", uses(2, 1))], [2]);
    assert.deepEqual(drawn(behavior).columns[0], ["n1"]);
    const flow = graphOf([node(1, "expose", "ep"), node(2, "resource", "pool", uses(2, 1))], [2]);
    assert.deepEqual(drawn(flow).columns[0], ["n1"]);
    // What is wired is drawn as it was when nothing was unwired: a knot that does use the other still makes it a knot below it.
    const wiring = graphOf([node(1, "operation", "opA"), node(2, "operation", "opB", uses(2, 1))], []);
    assert.deepEqual(drawn(wiring).columns[0], ["n2"]);
  });

  test("a plug that nothing wires has no bay, and a port that it implements does not name it", () => {
    const definitions = [
      node(1, "expose", "endpoint"),
      node(2, "plug", "router", { references: [1] }),
      node(3, "plug", "transport", { references: [1] }),
    ];
    const { bays, plugByPort, N } = drawn(graphOf(definitions, [2]));
    assert.deepEqual(bays, ["n3"]);
    assert.equal(plugByPort.n1?.root, "n3");
    // The plug is still a knot of its own, which has what it implements when it is opened.
    assert.ok(N.n2);
  });

  test("of the plugs that implement a port, the one that is left out of the target is not the one that the port names", () => {
    const definitions = [
      node(1, "reader", "ports"),
      node(2, "plug", "mem", { references: [1] }),
      node(3, "plug", "pg", { references: [1] }),
    ];
    const { bays, plugByPort, infrastructure } = drawn(graphOf(definitions, [2]));
    assert.deepEqual(bays, ["n3"]);
    assert.equal(infrastructure.n3?.side, "output");
    assert.equal(plugByPort.n1?.root, "n3");
    // The plug that is left out is a knot of its section, which shows what it implements when it is opened.
    const lens = blueprintData(graphOf(definitions, [2]), entry).graphLayouts.infrastructure!.roots;
    assert.deepEqual(
      lens.map(({ id, unwired, children }) => [id, unwired ?? null, children.map(({ id }: LensRef) => id)]),
      [
        ["n3", null, ["n1"]],
        ["n2", "notWired", ["n1"]],
      ],
    );
  });
});

/** The graph that the analysis makes of units that one array holds, which the App reaches as `inputs` says. */
const listed = async (t: Parameters<typeof workspace>[0], inputs: string) => {
  const root = await workspace(t, "studio-unwired-list-");
  await files(root, {
    "main.ts": `import { defineApplication, runApplication, unit } from "@openknot-ts/wire";
const list = [unit({ factory: () => 1 }), unit({ factory: () => 1 })];
runApplication(defineApplication({ inputs: [${inputs}] }));`,
  });
  const [target] = await staticTargets(root);
  assert.ok(target);
  return { graph: target.graph, data: blueprintData(target.graph, target.application) };
};

describe("two units that one array holds, and the code names by their place only", () => {
  test("each is a knot of its own in Not wired, told apart by its place in the array", async (t) => {
    const { graph, data } = await listed(t, "");
    assert.deepEqual(graph.unused, [1, 2]);
    assert.deepEqual(
      data.graphLayouts["infrastructure"]?.roots.map(({ id, unwired }) => [id, unwired]),
      [
        ["n1", "notWired"],
        ["n2", "notWired"],
      ],
    );
    assert.deepEqual(
      graph.definitions.map(({ names }) => names),
      [["list[0]"], ["list[1]"]],
    );
    assert.notEqual(data.N["n1"]?.identity, data.N["n2"]?.identity);
    assert.equal(data.N["n1"]?.ambiguous, undefined);
  });

  test("when the App reaches both, and nothing names them, they are two knots that share an identity, which both are marked ambiguous by", async (t) => {
    const { graph, data } = await listed(t, "...list");
    assert.equal(graph.unused, undefined);
    assert.deepEqual(
      graph.definitions.map(({ names }) => names),
      [[], []],
    );
    assert.ok(data.N["n1"] && data.N["n2"]);
    assert.equal(data.N["n1"].ambiguous, true);
    assert.equal(data.N["n2"].ambiguous, true);
  });
});

describe("the page labels the sections of what nothing wires", { skip }, () => {
  let started: Awaited<ReturnType<typeof startBrowser>>;
  before(async () => {
    started = await startBrowser();
  });
  after(() => started?.browser.close());

  type Opened = Awaited<ReturnType<typeof openPage>>;
  const frames = ({ studio }: Opened) =>
    studio.locator("#canvas").evaluate((canvas) => {
      const shown = JSON.parse(canvas.dataset.frames || "[]") as { label: string; keys: string[] }[];
      return shown.map(({ label, keys }) => [label, keys.length]);
    });

  test("a frame with its name and how many are in it, for one knot as for several, in All and in the kind that is picked", async (t) => {
    const opened = await openPage(started, t, {
      definitions: [
        definition(1, "model", "Activity"),
        definition(2, "model", "Team"),
        definition(3, "model", "Shift"),
        definition(4, "reader", "roles"),
        definition(5, "reader", "others"),
        definition(6, "reader", "extra"),
        definition(7, "capability", "audited"),
        definition(8, "error", "Lost"),
      ],
      unused: [2, 3, 5, 6, 8],
    });
    await opened.studio.locator("#graph-view").selectOption("behavior");
    await choosePick(opened.studio, "");
    await opened.studio.locator(".node", { hasText: "Lost" }).first().waitFor();
    await sceneAtRest(opened.studio);
    const labels = async () => (await frames(opened)).map(([label]) => label);
    // The wired knots are one of each kind, which has no frame; the sections are told whatever their number is.
    assert.deepEqual(await labels(), ["UNUSED 3", "NOT WIRED 2"]);

    await choosePick(opened.studio, "error");
    await opened.studio.locator("#headline").filter({ hasText: "Behavior · Error" }).waitFor();
    await sceneAtRest(opened.studio);
    assert.deepEqual(await labels(), ["UNUSED 1"]);

    await choosePick(opened.studio, "reader");
    await opened.studio.locator("#headline").filter({ hasText: "Behavior · Reader" }).waitFor();
    await sceneAtRest(opened.studio);
    assert.deepEqual(await labels(), ["NOT WIRED 2"]);
  });

  test("a selection whose target is gone is told as an unknown application, and the page draws no knot", async (t) => {
    const opened = await openPage(started, t, {
      definitions: [definition(1, "model", "Activity")],
      openingId: "gone",
    });
    await opened.studio.locator("#notice").filter({ hasText: texts.server.unknownApplication }).waitFor();
    assert.equal(await opened.studio.locator(".node:not(.inactive)").count(), 0);
  });

  test("the search finds the knots of what nothing wires, and opens each", async (t) => {
    const opened = await openPage(started, t, {
      definitions: [
        definition(1, "model", "Activity"),
        definition(2, "model", "Team"),
        definition(3, "reader", "roles"),
        definition(4, "reader", "others"),
      ],
      unused: [2, 4],
    });
    for (const name of ["Team", "others"]) {
      assert.deepEqual(await (await searchFor(opened.studio, name)).allInnerTexts(), [name]);
      await chooseKnot(opened.studio, name);
      await opened.studio
        .locator("#headline")
        .filter({ hasText: new RegExp(`^${name}$`) })
        .waitFor();
    }
  });

  test("two units of one array that the code does not name are two knots of the section Not wired, and neither hides the other", async (t) => {
    const { graph } = await listed(t, "");
    const opened = await openPage(started, t, { definitions: graph.definitions as never, unused: graph.unused ?? [] });
    await opened.studio.locator("#graph-view").selectOption("infrastructure");
    await opened.studio.locator(".node", { hasText: "list[1]" }).first().waitFor();
    await sceneAtRest(opened.studio);
    assert.deepEqual(await frames(opened), [["NOT WIRED 2", 2]]);
    for (const name of ["list[0]", "list[1]"]) {
      assert.equal(await opened.studio.locator(".node", { hasText: name }).count(), 1, name);
    }
  });
});
