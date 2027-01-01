import { nodeIdentity } from "../src/identity.ts";
import { texts } from "../src/texts/index.ts";
import type { LensRef, SectionKey } from "../src/ui/blueprint-data/types.ts";
import { PAGE_SIZE } from "../src/ui/layout-grid.ts";
import { declaring, definition, openPage } from "./fixtures/blueprint-page.ts";
import { named, opens, sceneAtRest, settled } from "./fixtures/blueprint-scene.ts";
import { chooseKnot } from "./fixtures/blueprint-search.ts";
import { planOf, plannedKnot } from "./fixtures/chat.ts";
import { skip, startBrowser } from "./fixtures/host-page.ts";
import assert from "node:assert/strict";
import { after, before, beforeEach, describe, test } from "node:test";

// The modules of the Blueprint that are not typed are loaded as the page loads them, and typed here as far as the test uses them.
type Row = { text: string; id: string };
type Knot = {
  kind?: string;
  composition?: string;
  sections?: { key: string; title: string; groups: { rows: Row[] }[] }[];
  children: string[];
};
type Link = { from: string; to: string; relation: string; flow: "out" | null };
type Focus = { ids: string[]; links: Link[] };
type Layouts = Record<string, { roots: LensRef[] }>;
type Lens = {
  childless: true;
  roots: { id: string; children: [] }[];
  links: Link[];
  title: string;
  summary: string;
};
type Root = { id: string; p: { x: number; y: number; z: number } };
type Block = { key: string; kind: string; keys: string[]; pages: number };
type Frame = { kind: string; count: number; keys: string[]; pages: number };
type View = { mode: string; back: string | null; wanted: boolean };
const load = (name: string): Promise<Record<string, unknown>> => import(`../src/ui/blueprint/${name}.js`);
const focus = (await load("focus")) as {
  focusMode: string;
  linksOf(N: Record<string, Knot>, layouts: Layouts): Link[];
  focusOf(N: Record<string, Knot>, layouts: Layouts, wanted: string[]): Focus | null;
  focusLens(set: Focus, title: string): Lens;
  viewChange(view: View): { enter: true; back: string } | { enter: false; to: string } | null;
};
const state = (await load("state")).S as {
  graphMode: string;
  graphLayouts: Record<string, Lens>;
  lensRoots: Record<string, Root[]>;
  N: Record<string, Knot>;
  layoutAspect: number;
  pages: Map<string, number>;
};
const groups = (await load("groups")) as { groupedRoots(lens: Lens): Root[] };
const blocks = (await load("kind-blocks")) as {
  rootBlocks(): Block[];
  onPage(block: Block): string[];
  frameBlocks(blocks: Block[]): Frame[];
};
const model = (await load("model")) as { hierarchy: Map<string, unknown> };

const row = (id: string): Row => ({ text: id, id });
/** A knot of a kind, with the knots that each of its sections says. */
const knot = (kind: string, sections: Record<string, string[]> = {}): Knot => ({
  kind,
  sections: Object.entries(sections).map(([key, ids]) => ({ key, title: key, groups: [{ rows: ids.map(row) }] })),
  children: [],
});

/** A knot of a mutation or of a query of a model, which is no node and has no kind. */
const member: Knot = { children: [] };

/** A knot of a view, with the knots below it, and the section of the knot above that says it. */
const ref = (id: string, children: LensRef[] = [], section?: SectionKey): LensRef => ({
  id,
  children,
  ...(section ? { section } : {}),
});

// An exposure that runs a command, which publishes an event that a listener consumes, works on a model and is used by an operation;
// and a query that uses the listener. No section of the exposure or of the command says the other: the view of the graph does, as
// the data has it, with the command below the exposure as its handler.
const graph = (): Record<string, Knot> => ({
  api: knot("expose"),
  create: knot("command", {
    publishes: ["created"],
    models: ["role"],
    usedBy: ["op"],
  }),
  created: knot("event"),
  audit: knot("listener", { consumes: ["created"], usedBy: ["far"] }),
  role: knot("model"),
  op: knot("operation"),
  far: knot("query"),
});
const layouts = (): Layouts => ({ flow: { roots: [ref("api", [ref("create", [], "handler")])] } });

describe("The links of the knots are the links that their sections and the views of the graph say", () => {
  test("a flow is from the knot that runs to the knot that is run, and a structural link is a dependency of the knot that says it", () => {
    const links = focus.linksOf(graph(), layouts());
    const of = (from: string, to: string) => links.find((link) => link.from === from && link.to === to);
    // The exposure runs the command, which only the view says, as the handler of the exposure: one link, and it is the flow.
    assert.equal(links.filter(({ from, to }) => [from, to].includes("api")).length, 1);
    assert.equal(of("api", "create")?.flow, "out");
    assert.equal(of("api", "create")?.relation, "handler");
    assert.equal(of("create", "created")?.flow, "out");
    // What a knot consumes is where the flow comes from.
    assert.equal(of("created", "audit")?.flow, "out");
    // What no flow says is a dependency, from the knot that says it, and has no arrow.
    assert.equal(of("create", "role")?.flow, null);
    // What the section is called is what the link is called.
    assert.equal(of("create", "role")?.relation, "models");
  });

  test("a pair that a section and a knot around say together is one link, and the one that is a flow is drawn", () => {
    const N = { api: knot("expose"), create: knot("command", { usedBy: ["api"] }) };
    // The command says its exposure as what uses it, which is no flow, and the exposure says its command as its handler, which is.
    const used: Layouts = { behavior: { roots: [ref("create", [ref("api", [], "usedBy")])] } };
    const handled: Layouts = { flow: { roots: [ref("api", [ref("create", [], "handler")])] } };
    const said = (views: Layouts) => focus.linksOf(N, views).map(({ from, to, flow }) => `${from}>${to} ${flow}`);
    assert.deepEqual(said(used), ["api>create null"]);
    assert.deepEqual(said(handled), ["api>create out"]);
    assert.deepEqual(said({ ...used, ...handled }), ["api>create out"]);
    assert.deepEqual(said({ ...handled, ...used }), ["api>create out"]);
  });

  test("the knots around a knot are linked to it at any depth, and the knots that a group holds have their own", () => {
    const N = { api: knot("expose"), create: knot("command"), role: knot("model"), op: knot("operation") };
    const views: Layouts = {
      flow: { roots: [{ id: "group", children: [], members: [ref("api", [ref("create", [], "handler")])] }] },
      behavior: { roots: [ref("role", [ref("op", [ref("create", [], "usedBy")], "usages")])] },
    };
    assert.deepEqual(
      focus
        .linksOf(N, views)
        .map(({ from, to }) => `${from}>${to}`)
        .sort(),
      ["api>create", "create>op", "op>role"],
    );
  });

  test("a row, or a knot around, that leads to no knot, or to the knot itself, or that no section says, is no link", () => {
    const N = { a: knot("command", { models: ["a", "missing"] }), b: knot("command") };
    assert.deepEqual(focus.linksOf(N, {}), []);
    const views: Layouts = {
      x: { roots: [ref("a", [ref("a", [], "handler"), ref("missing", [], "handler"), ref("b")])] },
    };
    assert.deepEqual(focus.linksOf(N, views), []);
  });
});

describe("The Focused view is of the knots that a Plan marks, with the links that the graph has between them, and of nothing else", () => {
  test("the knots of the Plan are shown, linked as the graph links them, and a knot that the Plan does not mark is not", () => {
    const shown = focus.focusOf(graph(), layouts(), ["create", "api"])!;
    // The exposure runs the command, which only the view says, as its handler; the model, the event and the operation that the
    // command has relations with are not marked, and are not shown.
    assert.deepEqual(shown.ids, ["api", "create"]);
    assert.deepEqual(
      shown.links.map(({ from, to, relation }) => `${from}>${to} ${relation}`),
      ["api>create handler"],
    );
  });

  test("the knots are by kind, in the order that the categories list the kinds, whichever order the graph has them in", () => {
    const N = graph();
    const reversed = Object.fromEntries(Object.entries(N).reverse());
    const kinds = ["api", "audit", "create", "far", "role", "op", "created"];
    const marked = [...kinds].reverse();
    // The listener is after the command in the flow, and is above it: the categories list the listeners before the commands.
    assert.deepEqual(focus.focusOf(N, layouts(), marked)!.ids, kinds);
    assert.deepEqual(focus.focusOf(reversed, layouts(), marked)!.ids, kinds);
  });

  test("the knots of a kind are in the order that the flow goes", () => {
    // A cycle is cut where it is first met, and no knot is lost by it.
    const loop = {
      a: knot("command", { publishes: ["b"] }),
      b: knot("command", { publishes: ["c"] }),
      c: knot("command", { publishes: ["a"] }),
    };
    assert.deepEqual(focus.focusOf(loop, {}, ["a", "b", "c"])!.ids, ["a", "b", "c"]);
    // Of two commands, the one that the flow comes to first is the first, whichever the graph has first.
    const chain = { later: knot("command", { usedBy: ["first"] }), first: knot("command", { publishes: ["later"] }) };
    assert.deepEqual(focus.focusOf(chain, {}, ["later", "first"])!.ids, ["first", "later"]);
  });

  test("a knot that the graph does not have is not shown, and a Plan that marks none has nothing to focus on", () => {
    const marked = (knots: string[]) => focus.focusOf(graph(), layouts(), knots);
    assert.deepEqual(marked(["create", "gone"])!.ids, ["create"]);
    assert.equal(marked(["gone"]), null);
    assert.equal(marked([]), null);
  });

  test("the mutations and the queries of a model are shown inside it: no link leads to them, and they are no knot of the view", () => {
    // More members than a page: as knots of their own they would be a block of no kind, in pages.
    const members = Array.from({ length: PAGE_SIZE + 1 }, (_, i) => `member${i}`);
    const [mutations, queries] = [members.filter((_, i) => i % 2 === 0), members.filter((_, i) => i % 2 === 1)];
    const N: Record<string, Knot> = {
      role: knot("model", { mutations, queries }),
      broken: knot("error"),
      ...Object.fromEntries(mutations.map((id) => [id, member])),
      ...Object.fromEntries(queries.map((id) => [id, member])),
    };
    // The model has its members below it, and the error is the outcome of a mutation.
    const views: Layouts = {
      behavior: {
        roots: [
          ref("role", [
            ...mutations.map((id) => ref(id, [], "mutations")),
            ...queries.map((id) => ref(id, [], "queries")),
          ]),
          ref("broken", [ref(mutations[0]!, [], "outcomeOf")]),
        ],
      },
    };
    assert.deepEqual(focus.linksOf(N, views), []);
    assert.deepEqual(focus.focusOf(N, views, ["role"])!.ids, ["role"]);
    // A member that the Plan marks is shown in its model, which is the knot of the view.
    assert.deepEqual(focus.focusOf(N, views, ["role", mutations[0]!])!.ids, ["role"]);
    assert.equal(focus.focusOf(N, views, [queries[0]!]), null);
  });

  test("a knot of a view that the graph does not have leads to no knot", () => {
    const N = { create: knot("command") };
    const views: Layouts = { flow: { roots: [ref("gone", [ref("create", [], "handler")])] } };
    assert.deepEqual(focus.linksOf(N, views), []);
    assert.deepEqual(focus.focusOf(N, views, ["create"])!.ids, ["create"]);
  });

  test("a flow of the application alone shows its knot", () => {
    const N = { app: knot("app"), api: knot("expose") };
    assert.deepEqual(focus.focusOf(N, {}, ["app"])!.ids, ["app"]);
  });

  test("a flow is the knots that it goes through and the links between them, and no neighbour of them", () => {
    const shown = focus.focusOf(graph(), layouts(), ["api", "create", "created"])!;
    assert.deepEqual(shown.ids, ["api", "create", "created"]);
    assert.deepEqual(shown.links.map(({ from, to }) => `${from}>${to}`).sort(), ["api>create", "create>created"]);
  });
});

describe("The knots of the Focused view lie by kind, one kind below the other, in one level", () => {
  beforeEach(() => {
    state.layoutAspect = 1.6;
  });

  test("the knots of a kind lie above the kinds that the categories list after it, whichever order the graph has them in", () => {
    // The ids begin with the letter of their kind: the commands are first in the graph, and the exposures are last.
    state.N = {
      c0: knot("command"),
      c1: knot("command"),
      m0: knot("model"),
      l0: knot("listener"),
      e0: knot("expose"),
      e1: knot("expose"),
    };
    const lens = focus.focusLens(focus.focusOf(state.N, {}, Object.keys(state.N))!, "Proposal");
    const roots = groups.groupedRoots(lens);
    const heights = (letter: string) => roots.filter(({ id }) => id.startsWith(letter)).map(({ p }) => p.y);
    const kinds = ["e", "l", "c", "m"];
    for (const [i, above] of kinds.entries()) {
      for (const below of kinds.slice(i + 1)) {
        assert.ok(Math.min(...heights(above)) > Math.max(...heights(below)), `${above} is above ${below}`);
      }
    }
    // Every knot is in a cell of its own, and all are in the plane of the view.
    assert.equal(new Set(roots.map(({ p }) => `${p.x},${p.y}`)).size, roots.length);
    assert.ok(roots.every(({ p }) => Number.isFinite(p.x) && Number.isFinite(p.y) && p.z === 0));
  });
});

describe("The Focused view is a view that the scene has as it has any other, with a frame for each kind of its knots", () => {
  const commands = Array.from({ length: 30 }, (_, i) => `c${i}`);
  const exposures = ["e0", "e1"];
  beforeEach(() => {
    // The commands are first in the graph, and the exposures are last.
    state.N = Object.fromEntries([
      ...commands.map((id) => [id, knot("command")]),
      ...exposures.map((id) => [id, knot("expose")]),
    ]);
    state.layoutAspect = 1.6;
    state.pages.clear();
    model.hierarchy.clear();
  });
  const view = () => focus.focusLens(focus.focusOf(state.N, {}, Object.keys(state.N))!, "Proposal");

  test("the roots are by kind, in the order that the view has them, in the plane of the view", () => {
    const lens = view();
    assert.equal(lens.childless, true);
    assert.ok(lens.roots.every(({ children }) => children.length === 0));
    const roots = groups.groupedRoots(lens);
    const idsOf = (knots: { id: string }[]) => knots.map(({ id }) => id);
    assert.deepEqual(idsOf(lens.roots), [...exposures, ...commands]);
    assert.deepEqual(idsOf(roots), [...exposures, ...commands]);
    assert.ok(roots.every(({ p }) => p.z === 0));
    assert.ok(commands.length > PAGE_SIZE, "the commands are more than a page");
    const exposed = exposures.map((id) => roots.find((root) => root.id === id)!);
    const run = commands.map((id) => roots.find((root) => root.id === id)!);
    const cell = ({ p }: Root) => `${p.x},${p.y}`;
    // The exposures and the first page of the commands each lie in a cell of their own.
    assert.equal(new Set([...exposed, ...run.slice(0, PAGE_SIZE)].map(cell)).size, exposures.length + PAGE_SIZE);
    // The knots of the later pages lie in the cells of the first page, in the same order.
    for (const [i, root] of run.entries()) {
      assert.equal(cell(root), cell(run[i % PAGE_SIZE]!), commands[i]);
    }
    // The commands are a block below the exposures.
    assert.ok(Math.min(...exposed.map(({ p }) => p.y)) > Math.max(...run.map(({ p }) => p.y)));
  });

  test("each kind is a block and a frame of its own, and the commands, which are more than a page, are in pages", () => {
    const lens = view();
    state.graphMode = focus.focusMode;
    state.graphLayouts[focus.focusMode] = lens;
    state.lensRoots[focus.focusMode] = groups.groupedRoots(lens);
    for (const id of [...exposures, ...commands]) {
      model.hierarchy.set(`@focus/${id}`, { id, key: `@focus/${id}`, members: [] });
    }
    const shown = blocks.rootBlocks();
    assert.deepEqual(
      shown.map(({ kind, keys, pages }) => ({ kind, knots: keys.length, pages })),
      [
        { kind: "expose", knots: exposures.length, pages: 1 },
        { kind: "command", knots: commands.length, pages: 3 },
      ],
    );
    assert.deepEqual(
      blocks.frameBlocks(shown).map(({ kind, count, keys }) => ({ kind, count, shown: keys.length })),
      [
        { kind: "expose", count: exposures.length, shown: exposures.length },
        { kind: "command", count: commands.length, shown: PAGE_SIZE },
      ],
    );
    delete state.graphLayouts[focus.focusMode];
    state.graphMode = "architecture";
  });

  test("the lens says its title, and how many knots it has", () => {
    const lens = focus.focusLens({ ids: ["a", "b"], links: [] }, "Create a role");
    assert.equal(lens.title, "Create a role");
    assert.equal(lens.summary, "2 knots");
  });
});

describe("What is shown decides the view, and the view that was shown before is given back", () => {
  test("Focused is entered from the view that is shown, which it gives back when it ends", () => {
    assert.deepEqual(focus.viewChange({ mode: "architecture", back: null, wanted: true }), {
      enter: true,
      back: "architecture",
    });
    assert.deepEqual(focus.viewChange({ mode: "behavior:model", back: null, wanted: true }), {
      enter: true,
      back: "behavior:model",
    });
    assert.deepEqual(focus.viewChange({ mode: focus.focusMode, back: "behavior:model", wanted: false }), {
      enter: false,
      to: "behavior:model",
    });
    // A view that is not known is given back as the Application.
    assert.deepEqual(focus.viewChange({ mode: focus.focusMode, back: null, wanted: false }), {
      enter: false,
      to: "architecture",
    });
  });

  test("nothing changes while the view is the one that is wanted", () => {
    assert.equal(focus.viewChange({ mode: focus.focusMode, back: "architecture", wanted: true }), null);
    assert.equal(focus.viewChange({ mode: "architecture", back: null, wanted: false }), null);
  });
});

describe("The Focused view of a Plan has a frame for each kind of its knots, from the exposures down", { skip }, () => {
  type Definition = ReturnType<typeof definition>;
  type Opened = Awaited<ReturnType<typeof openPage>>;
  let started: Awaited<ReturnType<typeof startBrowser>>;
  before(async () => {
    started = await startBrowser();
  });
  after(() => started?.browser.close());

  // Two exposures, each of its command, as the graph declares them: the exposure has its command as its handler. The Plan marks
  // the exposures and the commands; the commands are first in the graph and the exposures last, so that the order of the frames is
  // not the order that the graph has.
  const register = definition(3, "command", "register");
  const update = definition(4, "command", "update");
  const definitions = [
    register,
    update,
    declaring(definition(1, "expose", "signup", [3]), { handler: [3] }),
    declaring(definition(2, "expose", "invite", [4]), { handler: [4] }),
  ];
  const exposures = ["signup", "invite"];
  const commands = ["register", "update"];
  /** What the frame of the knots of a kind says: the name of the kind, and how many knots it holds. */
  const labelOf = (kind: string, names: string[]) =>
    texts.engine.frameLabel(texts.blueprint.plural[kind]!, names.length);
  const exposureLabel = labelOf("expose", exposures);
  const commandLabel = labelOf("command", commands);
  const modifies = (node: Definition) => ({
    ...plannedKnot(node.names[0]!, "modify", undefined, [], node.kind),
    identity: nodeIdentity(node, "/")!,
  });

  /** The page with the Plan open, which is looked at in the Focused view first. */
  async function focused(t: Parameters<typeof openPage>[1], plan = planOf(definitions.map(modifies))): Promise<Opened> {
    const opened = await openPage(started, t, { definitions, plan });
    await named(opened, "signup").waitFor();
    await sceneAtRest(opened.studio);
    return opened;
  }
  const worldOf = ({ studio }: Opened) =>
    studio
      .locator("#canvas")
      .evaluate((canvas) => JSON.parse(canvas.dataset.world || "{}") as { knots: Record<string, number[]> });
  const linksOf = ({ studio }: Opened) =>
    studio
      .locator("#canvas")
      .evaluate((canvas) => JSON.parse(canvas.dataset.links || "[]") as { from: string[]; to: string[] }[]);

  async function leaveFocused(t: Parameters<typeof openPage>[1]) {
    const role = definition(20, "model", "Role");
    const operation = {
      ...definition(21, "operation", "createRole"),
      models: [{ name: "Role", id: 20 }],
      events: [{ type: "RoleCreated" }],
    };
    const opened = await openPage(started, t, {
      definitions: [role, operation, definition(22, "expose", "endpoint", [21])],
      plan: planOf([modifies(role)]),
    });
    await named(opened, "Role").click();
    await opens(opened, "Role");
    await chooseKnot(opened.studio, "createRole");
    await opens(opened, "createRole");
    assert.equal(await opened.studio.locator("#graph-view").inputValue(), "application");
    return opened;
  }

  test("a new query that no input reaches is no root of the Application, and the search opens it", async (t) => {
    const opened = await focused(
      t,
      planOf([...definitions.map(modifies), plannedKnot("roleView", "new", undefined, [], "query")]),
    );
    await opened.studio.locator('#focus-view button[data-view="normal"]').click();
    await sceneAtRest(opened.studio);
    assert.equal(await opened.studio.locator("#graph-view").inputValue(), "application");
    assert.deepEqual((await settled(opened)).knots.map(({ name }) => name).sort(), [...exposures].sort());

    await chooseKnot(opened.studio, "roleView");
    await opens(opened, "roleView");
    assert.equal(await opened.studio.locator("#graph-view").inputValue(), "flow");
  });

  test("a composition that the Plan changes is a knot of the view, among those of the API that it groups", async (t) => {
    const operation = definition(21, "operation", "createRole");
    const query = definition(22, "query", "roles");
    const composition = Object.assign(definition(23, "composition", "roleOperations"), {
      composition: "operation",
      members: [21],
    });
    const opened = await openPage(started, t, {
      definitions: [operation, query, composition],
      plan: planOf([operation, query, composition].map(modifies)),
    });
    await sceneAtRest(opened.studio);
    const { knots, frames } = await settled(opened);
    assert.deepEqual(knots.map(({ name }) => name).sort(), ["createRole", "roleOperations", "roles"]);
    assert.ok(frames.some(({ label }) => label === labelOf("operation", ["createRole", "roleOperations"])));
  });

  test("leaving Focused restores the Application path on Back", async (t) => {
    const opened = await leaveFocused(t);
    await opened.studio.locator("#back").click();
    await opened.studio
      .locator("#headline")
      .filter({ hasText: /^flow$/ })
      .waitFor();
    assert.equal(await opened.studio.locator("#graph-view").inputValue(), "application");
  });

  test("a link to another view after leaving Focused keeps live breadcrumbs", async (t) => {
    const opened = await leaveFocused(t);
    await opened.studio
      .locator(".node:not(.inactive) .section-row[data-knot-link] strong", { hasText: "RoleCreated" })
      .click();
    await opens(opened, "RoleCreated");
    assert.equal(await opened.studio.locator("#graph-view").inputValue(), "behavior");
    await opened.studio.locator("#back").click();
    await opens(opened, "createRole");
  });

  test("each kind is a frame of its own, the exposures above the commands, and each knot is in the frame of its kind", async (t) => {
    const opened = await focused(t);
    const { frames, knots } = await settled(opened);
    const world = await worldOf(opened);
    const keyOf = (name: string) => knots.find((knot) => knot.name === name)!.key;
    const frameOf = (label: string) => frames.find((frame) => frame.label === label)!;

    assert.deepEqual(frames.map(({ label }) => label).sort(), [commandLabel, exposureLabel].sort());
    // A frame holds the knots of its kind, and each of them lies inside it.
    for (const [label, names] of [
      [exposureLabel, exposures],
      [commandLabel, commands],
    ] as const) {
      const frame = frameOf(label);
      assert.deepEqual([...frame.keys].sort(), names.map(keyOf).sort(), label);
      for (const name of names) {
        const { x, y, w, h } = knots.find((knot) => knot.name === name)!;
        assert.ok(
          frame.x <= x && frame.y <= y && x + w <= frame.x + frame.w && y + h <= frame.y + frame.h,
          `${name} is in ${label}`,
        );
      }
    }
    // The exposures are above the commands: in the world, and so on the page.
    const heightOf = (name: string) => world.knots[keyOf(name)]![1]!;
    assert.ok(Math.min(...exposures.map(heightOf)) > Math.max(...commands.map(heightOf)));
    assert.ok(frameOf(exposureLabel).y + frameOf(exposureLabel).h <= frameOf(commandLabel).y);
  });

  test("the lines of three exposures to the one command that they run are one line, from the frame of the exposures to the command", async (t) => {
    const run = definition(10, "command", "run");
    const routes = ["one", "two", "three"].map((name, i) =>
      declaring(definition(11 + i, "expose", name, [10]), { handler: [10] }),
    );
    const opened = await openPage(started, t, {
      definitions: [run, ...routes],
      plan: planOf([run, ...routes].map(modifies)),
    });
    await named(opened, "one").waitFor();
    await sceneAtRest(opened.studio);
    const { frames, knots } = await settled(opened);
    const keyOf = (name: string) => knots.find((knot) => knot.name === name)!.key;
    const names = routes.map((node) => node.names[0]!);
    assert.deepEqual(
      frames.map(({ label }) => label),
      [labelOf("expose", names)],
    );
    const lines = await linksOf(opened);
    assert.deepEqual(
      lines.map(({ from, to }) => [[...from].sort(), [...to].sort()]),
      [[names.map(keyOf).sort(), [keyOf("run")]]],
    );
  });

  test("a knot says only what is not beside it, and what a Plan takes from it, in the Focused view and in Flow", async (t) => {
    const find = definition(30, "reader", "find");
    const store = definition(31, "writer", "store");
    const access = definition(32, "guard", "access");
    const run = declaring(definition(33, "command", "run"), { requirements: [30, 31] });
    const api = declaring(definition(34, "expose", "api"), { guards: [32], handler: [33] });
    const to = (rel: string, node: Definition) => ({ rel, to: nodeIdentity(node, "/")! });
    const opened = await openPage(started, t, {
      definitions: [find, store, access, run, api],
      plan: planOf([
        plannedKnot("own", "new"),
        { ...modifies(api), links: [to("guards", access), { rel: "guards", to: "own" }, to("handler", run)] },
        { ...modifies(run), links: [to("requirements", store)] },
      ]),
    });
    const { studio } = opened;
    const guards = (name: string) => named(opened, name).locator(".guard-label");
    const listed = (name: string) => named(opened, name).locator(".node-list-row strong").allInnerTexts();
    await named(opened, "own").waitFor();
    await settled(opened);
    // The new guard is a knot of the Focused view, linked to its exposure, and the one that the exposure had is not.
    assert.equal(await guards("api").textContent(), "access");
    assert.equal(await named(opened, "run").locator("[data-expand]").innerText(), "Requirements (1)");
    await named(opened, "run").click();
    await opens(opened, "run");
    assert.deepEqual(await listed("run"), ["find"]);

    await studio.locator('#focus-view button[data-view="normal"]').click();
    await sceneAtRest(studio);
    await studio.locator("#graph-view").selectOption("flow");
    await settled(opened);
    assert.equal(await guards("api").textContent(), texts.engine.guards(2));
    await named(opened, "api").click();
    await opens(opened, "api");
    await settled(opened);
    assert.equal(await guards("api").count(), 0);
    await named(opened, "run").click();
    await opens(opened, "run");
    await settled(opened);
    // The writer is a knot below the command, and the reader is no requirement of it any more.
    assert.equal(await named(opened, "store").count(), 1);
    assert.equal(await named(opened, "run").locator("[data-expand]").count(), 0);
    assert.deepEqual(await listed("run"), ["find"]);
    const gone = named(opened, "run").locator(".node-list-row.review-remove");
    assert.match(
      await gone.locator("strong").evaluate((el) => getComputedStyle(el).textDecorationLine),
      /line-through/,
    );
    await studio.locator("#review-status-filters").getByRole("switch", { name: "Removed" }).uncheck();
    await gone.waitFor({ state: "hidden" });
  });

  for (const [lost, marked, remaining] of [
    ["the knot that is open", ["signup", "invite", "update"], ["signup"]],
    ["the knot that Back goes to", ["register", "invite", "update"], ["register"]],
  ] as const) {
    test(`when the Plan marks other knots and the Focused view loses ${lost}, the knots that it still has are the way back`, async (t) => {
      const opened = await focused(t);
      await named(opened, "signup").click();
      await opens(opened, "signup");
      await named(opened, "register").click();
      await opens(opened, "register");
      const crumbs = () => opened.studio.locator("#crumbs").evaluate((el) => el.textContent);
      assert.equal(await crumbs(), `${texts.blueprint.focus.proposal}signup`);

      const marks = definitions.filter(({ names }) => (marked as readonly string[]).includes(names[0]!));
      opened.state.chat.show(planOf(marks.map(modifies)));
      const way = new RegExp(`^${texts.blueprint.focus.proposal}$`);
      await opened.studio.locator("#crumbs").filter({ hasText: way }).waitFor();
      await opens(opened, remaining[0]);

      // Back leaves the knot that is open, and the view is its overview: nothing of the knots that were lost is the way back.
      await opened.studio.locator("#back").click();
      await opens(opened, texts.blueprint.focus.proposal);
      assert.equal(await opened.studio.locator("#back").isDisabled(), true);
    });
  }

  test("the relations of the knots of two frames are one line from frame to frame, with a knot open or not, and Back closes it", async (t) => {
    const opened = await focused(t);
    await named(opened, "signup").click();
    await opens(opened, "signup");
    const { frames, knots } = await settled(opened);
    const keyOf = (name: string) => knots.find((knot) => knot.name === name)!.key;
    // Each exposure runs its command: two knots of the frame of the exposures lead to the frame of the commands, so their lines are
    // one line, which stands for the knots of both frames.
    const wanted = [[...exposures, ...commands].map(keyOf).sort().join(" ")];
    const lines = async () => (await linksOf(opened)).map(({ from, to }) => [...from, ...to].sort().join(" ")).sort();
    const labels = [commandLabel, exposureLabel].sort();

    assert.deepEqual(frames.map(({ label }) => label).sort(), labels);
    assert.deepEqual(await lines(), wanted);

    // Back closes the knot that is open, and the view is its overview again, with the frames and the lines that it had.
    await opened.studio.locator("#back").click();
    await opens(opened, texts.blueprint.focus.proposal);
    assert.equal(await opened.studio.locator("#back").isDisabled(), true);
    assert.deepEqual((await settled(opened)).frames.map(({ label }) => label).sort(), labels);
    assert.deepEqual(await lines(), wanted);
  });
});
