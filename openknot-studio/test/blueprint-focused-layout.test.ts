import { knotBox, firstRowDrop, frameMargin } from "../src/ui/knot-size.ts";
import { PAGE_SIZE } from "../src/ui/layout-grid.ts";
import assert from "node:assert/strict";
import { beforeEach, describe, test } from "node:test";

// The modules of the Blueprint that are not typed are loaded as the page loads them, and typed here as far as the test uses them.
type Cell = { x: number; y: number; z?: number; index: number };
type Ref = { id: string; key: string; members: string[]; lensMeta?: { section?: string } };
type Block = { key: string; section?: string; keys: string[]; pages: number };
type Frame = { name?: string; count: number; keys: string[] };
type Side = "top" | "left" | "right" | "bottom" | "bottomLeft" | "bottomRight";
type Blueprint = {
  hierarchy: Map<string, Ref>;
  state: { N: Record<string, { type: string }> };
  knotType: Record<string, string>;
  sectionSides: Record<string, { side: Side; flow?: "in" | "out"; reference: boolean }>;
  arrange: (keys: string[], setKey: string) => Map<string, Cell>;
  blocksOf: (keys: string[], setKey: string) => Block[];
  frameBlocks: (blocks: Block[]) => Frame[];
  flowOf: (edge: { a: string; b: string }) => "in" | "out" | undefined;
};
const load = (name: string): Promise<Record<string, unknown>> => import(`../src/ui/blueprint/${name}.js`);
const blueprint = async (): Promise<Blueprint> => {
  const model = await load("model"),
    blocks = await load("kind-blocks"),
    edges = await load("edges"),
    state = await load("state");
  return {
    hierarchy: model.hierarchy,
    state: state.S,
    knotType: model.knotType,
    sectionSides: model.sectionSides,
    arrange: blocks.arrange,
    blocksOf: blocks.blocksOf,
    frameBlocks: blocks.frameBlocks,
    flowOf: edges.flowOf,
  } as Blueprint;
};

const { worldWidth, worldHeight } = knotBox(false);
const open = "@view/open";

const b = await blueprint();

describe("The knots that an open knot says lie around it as the table of its sections says", () => {
  /** A knot of a view below the open knot, which is a knot of `type`, said by `section`, and holds `members` knots of `type`. */
  const knot = (name: string, type: string, section?: string, members = 0) => {
    const key = `${open}/${name}`;
    b.state.N[name] = { type: b.knotType[type]! };
    b.hierarchy.set(key, {
      id: name,
      key,
      lensMeta: section ? { section } : {},
      members: Array.from({ length: members }, (_, i) => {
        b.state.N[`${name}${i}`] = { type: b.knotType[type]! };
        b.hierarchy.set(`${key}/${name}${i}`, { id: `${name}${i}`, key: `${key}/${name}${i}`, members: [] });
        return `${key}/${name}${i}`;
      }),
    });
    return key;
  };
  /** Knots of one section, each with its own knot, of a kind. */
  const knots = (section: string, type: string, count: number) =>
    Array.from({ length: count }, (_, i) => knot(`${section}-${i}`, type, section));
  const box = (key: string, cells: Map<string, Cell>) => {
    const { x, y } = cells.get(key)!;
    return { x: x - worldWidth / 2, y: y - worldHeight / 2, w: worldWidth, h: worldHeight };
  };
  const apart = (a: ReturnType<typeof box>, c: ReturnType<typeof box>) =>
    a.x + a.w <= c.x || c.x + c.w <= a.x || a.y + a.h <= c.y || c.y + c.h <= a.y;

  beforeEach(() => {
    b.hierarchy.clear();
    for (const id of Object.keys(b.state.N)) {
      delete b.state.N[id];
    }
  });

  test("every section is at a side, and says a flow only when the link is an execution or a data flow", () => {
    for (const [section, { side, flow, reference }] of Object.entries(b.sectionSides)) {
      assert.ok(
        ["top", "left", "right", "bottom", "bottomLeft", "bottomRight"].includes(side),
        `${section} has a side`,
      );
      assert.ok(flow === undefined || flow === "in" || flow === "out", `${section} has a flow or none`);
      assert.equal(typeof reference, "boolean");
    }
    const sideOf = (section: string) => b.sectionSides[section]!.side;
    // Top: what the knot works on. Left: what uses it, and the reverse of what a knot says. Bottom: what it runs, from its guards
    // down, and under it its mutations at the left and its queries at the right. Right: what it says of itself, and who is told.
    const sides = {
      top: ["models", "model"],
      left: ["usedBy", "usages", "outcomeOf", "publishedBy", "topicGuards", "publishedInto"],
      bottom: ["guards", "handler", "view", "operations", "hooks", "writers", "publishers"],
      bottomLeft: ["mutations"],
      bottomRight: ["queries"],
      right: [
        "publishes",
        "consumes",
        "raises",
        "metadata",
        "listenedBy",
        "subscribedBy",
        "topics",
        "broadcasts",
        "decorates",
      ],
    };
    for (const [side, sections] of Object.entries(sides)) {
      for (const section of sections) {
        assert.equal(sideOf(section), side, section);
      }
    }
    // What a knot requires is no knot around it, and nor is its plug, its Unit of Work, what it throws or what it implements.
    for (const section of [
      "requirements",
      "readers",
      "plug",
      "unitOfWork",
      "infrastructure",
      "implements",
      "thrownAt",
      "throws",
    ]) {
      assert.equal(Object.hasOwn(b.sectionSides, section), false, section);
    }
    // What the knot runs is in the order that it runs it, from the guards to what they guard.
    const order = Object.keys(b.sectionSides);
    assert.ok(order.indexOf("guards") < order.indexOf("handler") && order.indexOf("handler") < order.indexOf("view"));
  });

  test("a knot that several have is in the section that the open knot says it in, and not in the one that the first that has it does", () => {
    // `shared` is the knot of a view that two knots have: the first has it as its view, the open one as its handler.
    const first = "@view/first";
    b.state.N.shared = { type: b.knotType.query! };
    b.hierarchy.set(`${first}/shared`, {
      id: "shared",
      key: `${first}/shared`,
      members: [],
      lensMeta: { section: "view" },
      joiners: [{ key: open, holds: true, meta: { section: "handler" } }],
    } as never);
    b.hierarchy.set(open, { id: "open", key: open, children: [`${first}/shared`], members: [] } as never);
    const [block] = b.blocksOf([`${first}/shared`], open);
    assert.equal(block!.section, "handler");
    assert.deepEqual(
      b.blocksOf([`${first}/shared`], first).map(({ section }) => section),
      ["view"],
    );
    assert.equal(b.flowOf({ a: open, b: `${first}/shared` }), "out");
  });

  test("a link is an arrow only where the relation is an execution or a data flow, and then it points the way that it goes", () => {
    const edge = (section: string) => {
      knot(section, "reader", section);
      return { a: open, b: `${open}/${section}` };
    };
    // What the knot runs is run from it, and down: its guards, its handler and its view, and what it calls; what it consumes flows in.
    for (const section of [
      "guards",
      "handler",
      "view",
      "operations",
      "hooks",
      "writers",
      "publishers",
      "publishes",
      "raises",
    ]) {
      assert.equal(b.flowOf(edge(section)), "out", section);
    }
    for (const section of ["consumes", "publishedBy", "topicGuards", "publishedInto"]) {
      assert.equal(b.flowOf(edge(section)), "in", section);
    }
    // What uses a knot, its model, the knots of what a model declares and its metadata are structural: no arrow.
    for (const section of [
      "usedBy",
      "model",
      "models",
      "outcomeOf",
      "mutations",
      "queries",
      "metadata",
      "topics",
      "broadcasts",
      "decorates",
    ]) {
      assert.equal(b.flowOf(edge(section)), undefined, section);
    }
    // A knot that no section says, which is below the open knot, has none either.
    knot("inside", "reader");
    assert.equal(b.flowOf({ a: open, b: `${open}/inside` }), undefined);
  });

  test("the sections are at their sides: the top above the open knot, the left and the right beside it, the bottom below it", () => {
    const [used, model, guard, handler, error, mutation, query] = [
      knot("used", "command", "usedBy"),
      knot("model", "model", "model"),
      knot("guard", "guard", "guards"),
      knot("handler", "command", "handler"),
      knot("error", "error", "raises"),
      knot("mutation", "model", "mutations"),
      knot("query", "model", "queries"),
    ] as [string, string, string, string, string, string, string];
    const keys = [used, model, guard, handler, error, mutation, query];
    const cells = b.arrange(keys, open);
    const at = (key: string) => cells.get(key)!;

    assert.ok(at(model).y > 0);
    assert.ok(at(used).x < 0 && at(error).x > 0);
    // What the knot runs is under it, in the order that it runs it: the guards, and then the handler.
    assert.ok(at(guard).y < 0 && at(handler).y < at(guard).y);
    // What a model declares is under what the knot runs: its mutations at the left, and its queries at the right.
    assert.ok(at(mutation).y < at(handler).y && at(query).y < at(handler).y);
    assert.ok(at(mutation).x < 0 && at(query).x > 0);
    // The knots of the sides are in the plane of the open knot.
    assert.ok(keys.every((key) => at(key).z === 0));
  });

  test("the mutations and the queries are side by side, and apart, whatever the number of the knots of each", () => {
    for (const [mutations, queries] of [
      [1, 1],
      [3, 2],
      [7, 1],
      [2, 12],
    ] as const) {
      b.hierarchy.clear();
      const keys = [...knots("mutations", "model", mutations), ...knots("queries", "model", queries)];
      const cells = b.arrange(keys, open);
      for (const [i, key] of keys.entries()) {
        for (const other of keys.slice(i + 1)) {
          assert.ok(apart(box(key, cells), box(other, cells)), `${key} and ${other} cover each other`);
        }
      }
      const left = keys.filter((key) => key.includes("mutations")).map((key) => box(key, cells));
      const right = keys.filter((key) => key.includes("queries")).map((key) => box(key, cells));
      assert.ok(Math.max(...left.map((r) => r.x + r.w)) < Math.min(...right.map((r) => r.x)));
    }
  });

  test("the sections of one side are stacked, and no knot covers another", () => {
    // Four sections at the right, one of them of five knots, three at the bottom, the groups of a model under them, two at the left.
    const keys = [
      ...knots("publishes", "event", 1),
      ...knots("raises", "error", 1),
      ...knots("metadata", "operation", 1),
      ...knots("listenedBy", "listener", 5),
      ...knots("guards", "guard", 2),
      ...knots("handler", "command", 1),
      ...knots("writers", "writer", 5),
      ...knots("mutations", "model", 3),
      ...knots("queries", "model", 2),
      ...knots("usedBy", "expose", 1),
      ...knots("outcomeOf", "operation", 2),
    ];
    const cells = b.arrange(keys, open);

    assert.equal(cells.size, keys.length);
    for (const [i, key] of keys.entries()) {
      for (const other of keys.slice(i + 1)) {
        assert.ok(apart(box(key, cells), box(other, cells)), `${key} and ${other} cover each other`);
      }
    }
  });

  test("a frame holds the knots of its section and no knot of another, whichever sections share its side", () => {
    const writers = knots("writers", "writer", 5),
      guards = knots("guards", "guard", 3),
      models = knots("models", "model", 1),
      handler = knots("handler", "command", 1);
    const keys = [...handler, ...guards, ...writers, ...models];
    const cells = b.arrange(keys, open);
    const frames = b.frameBlocks(b.blocksOf(keys, open));

    // Those of a section that are two or more are a frame; one knot is shown directly.
    assert.deepEqual(frames.map(({ count }) => count).sort(), [3, 5]);
    for (const frame of frames) {
      const own = frame.keys.map((key) => box(key, cells));
      const x0 = Math.min(...own.map((r) => r.x)) - frameMargin.side,
        x1 = Math.max(...own.map((r) => r.x + r.w)) + frameMargin.side,
        y0 = Math.min(...own.map((r) => r.y)) - frameMargin.top,
        y1 = Math.max(...own.map((r) => r.y + r.h)) + frameMargin.side;
      for (const key of keys.filter((candidate) => !frame.keys.includes(candidate))) {
        assert.ok(
          apart({ x: x0, y: y0, w: x1 - x0, h: y1 - y0 }, box(key, cells)),
          `a frame of ${frame.count} is over ${key}`,
        );
      }
    }
  });

  test("a section of one knot is a knot, a section of two or more is one frame with a counter, and an empty section is nothing", () => {
    const single = knots("operations", "operation", 1),
      many = knots("writers", "writer", 2),
      group = [knot("publishers", "publisher", "publishers", 4)];

    assert.deepEqual(b.frameBlocks(b.blocksOf(single, open)), []);
    assert.deepEqual(
      b.frameBlocks(b.blocksOf(many, open)).map(({ count }) => count),
      [2],
    );
    // A group knot is one knot that stands for the knots that it holds: its frame counts all of them.
    const [frame, ...rest] = b.frameBlocks(b.blocksOf(group, open));
    assert.equal(frame!.count, 4);
    assert.equal(frame!.keys.length, 1);
    assert.deepEqual(rest, []);
    // No section, no block, and no cell.
    assert.deepEqual(b.blocksOf([], open), []);
    assert.equal(b.arrange([], open).size, 0);
  });

  test("the knots of a section that are more than a page are in pages, and are framed with all that they stand for", () => {
    const keys = knots("writers", "writer", PAGE_SIZE + 1);
    const [frame] = b.frameBlocks(b.blocksOf(keys, open));

    assert.equal(frame!.count, PAGE_SIZE + 1);
    assert.equal(frame!.keys.length, PAGE_SIZE);
  });

  test("the knots that no section says are below the open knot, in depth, and are clear of the knots at its sides", () => {
    const raised = knots("raises", "error", 1),
      thrown = knots("guards", "guard", 2),
      inside = [knot("a", "operation"), knot("b", "operation"), knot("c", "model")];
    const cells = b.arrange([...inside, ...raised, ...thrown], open);

    for (const key of inside) {
      // They lie where the knots of a knot do, behind it: no plane is said.
      assert.equal(cells.get(key)!.z, undefined);
      assert.ok(cells.get(key)!.y <= -firstRowDrop + 1e-9);
      for (const side of [...raised, ...thrown]) {
        assert.ok(
          cells.get(key)!.y + worldHeight / 2 <= cells.get(side)!.y - worldHeight / 2,
          `${key} is over ${side}`,
        );
      }
    }
  });

  test("a section is a group of its own, apart from the knots of a kind that is named alike", () => {
    const model = [knot("m", "model", "model")],
      inside = [knot("n", "model")];
    const blocks = b.blocksOf([...inside, ...model], open);

    assert.equal(blocks.length, 2);
    assert.notEqual(blocks[0]!.key, blocks[1]!.key);
    // The knots of the sections are before the knots in depth.
    assert.equal(blocks[0]!.section, "model");
    assert.equal(blocks[1]!.section, undefined);
  });
});
