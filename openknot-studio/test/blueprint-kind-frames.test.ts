import { texts } from "../src/texts/index.ts";
import { knotBox, unitOfWorkBox } from "../src/ui/knot-size.ts";
import { VIEW_MARGIN } from "../src/ui/view-margin.ts";
import { flow } from "./fixtures/blueprint-frames.ts";
import { declaring, definition, openPage, skip, startBrowser } from "./fixtures/blueprint-page.ts";
import { choosePick } from "./fixtures/blueprint-picker.ts";
import { sceneAtRest } from "./fixtures/blueprint-scene.ts";
import { chooseKnot } from "./fixtures/blueprint-search.ts";
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";

type Definition = ReturnType<typeof definition>;
type Relations = {
  events?: { type: string }[];
  raises?: { type: string; expected?: boolean }[];
  models?: { name: string; id: number }[];
};
const operation = (id: number, name: string, relations: Relations = {}) =>
  ({ ...definition(id, "operation", name), ...relations }) as unknown as Definition;

type Rect = { x: number; y: number; w: number; h: number };
type Shown = {
  frames: (Rect & { label: string; keys: string[]; pages: number; focused: boolean })[];
  knots: (Rect & { key: string; name: string })[];
  labels: (Rect & { text: string })[];
  view: { x0: number; y0: number; x1: number; y1: number };
  front: { x: number; y: number; z: number; d: number };
};

describe("The knots of a kind that lie together are in one frame", { skip }, () => {
  let started: Awaited<ReturnType<typeof startBrowser>>;
  before(async () => {
    started = await startBrowser();
  });
  after(() => started?.browser.close());

  type Opened = Awaited<ReturnType<typeof openPage>>;
  const nodes = ({ studio }: Opened) => studio.locator(".node:not(.inactive)");
  /** The knot whose name is exactly `name`. */
  const knot = (opened: Opened, name: string) =>
    nodes(opened)
      .filter({ has: opened.studio.locator(".node-name", { hasText: new RegExp(`^${name}$`) }) })
      .first();
  /**
   * Behavior groups its operations under their models: an operation is a child of each model that it uses or returns, and of
   * the group of no model, `No model`, when it has none.
   */
  const noModel = "No model";

  /** The frames, the knots that are shown and the cube, in the coordinates of the canvas. */
  const shown = ({ studio }: Opened) =>
    studio.locator("#canvas").evaluate((canvas): Shown => {
      const origin = canvas.getBoundingClientRect();
      return {
        frames: JSON.parse(canvas.dataset.frames || "[]"),
        knots: [...document.querySelectorAll<HTMLElement>(".node:not(.inactive)")].map((el) => {
          const { x, y, width, height } = el.getBoundingClientRect();
          return {
            key: el.dataset.key!,
            name: el.querySelector(".node-name")!.textContent!,
            x: x - origin.x,
            y: y - origin.y,
            w: width,
            h: height,
          };
        }),
        labels: [...document.querySelectorAll<HTMLElement>(".floating-label")]
          .filter((el) => Number(el.style.opacity) > 0)
          .map((el) => {
            const { x, y, width, height } = el.getBoundingClientRect();
            return { text: el.textContent!, x: x - origin.x, y: y - origin.y, w: width, h: height };
          }),
        view: {
          x0: 0,
          y0: document.getElementById("hud")!.getBoundingClientRect().bottom - origin.top,
          x1: origin.width,
          y1: origin.height,
        },
        front: (JSON.parse(canvas.dataset.world || "{}") as { front?: { x: number; y: number; z: number; d: number } })
          .front ?? { x: 0, y: 0, z: 0, d: 0 },
      };
    });
  /** What is shown when the knots have come to their places, which is awaited. */
  const settled = async (opened: Opened) => {
    for (let previous = ""; ;) {
      const now = JSON.stringify(await shown(opened));
      if (now === previous) {
        return JSON.parse(now) as Shown;
      }
      previous = now;
      await new Promise((resolve) => setTimeout(resolve, 300));
    }
  };
  const apart = (a: Rect, b: Rect) => a.x + a.w <= b.x || b.x + b.w <= a.x || a.y + a.h <= b.y || b.y + b.h <= a.y;

  /** Each frame holds its knots and no other, is no bigger than a frame needs, and stays inside the view rect. */
  const frameFits = ({ frames, knots, view }: Shown) => {
    for (const frame of frames) {
      const own = knots.filter(({ key }) => frame.keys.includes(key));
      assert.equal(own.length, frame.keys.length, `${frame.label}: its knots are shown`);
      const left = Math.min(...own.map(({ x }) => x)),
        right = Math.max(...own.map(({ x, w }) => x + w)),
        top = Math.min(...own.map(({ y }) => y)),
        bottom = Math.max(...own.map(({ y, h }) => y + h));
      assert.ok(frame.x < left && frame.x + frame.w > right, `${frame.label}: holds its knots across`);
      assert.ok(frame.y < top && frame.y + frame.h > bottom, `${frame.label}: holds its knots down`);
      // A frame in pages is around a whole page, so that it is as big on every page: the last page, with fewer knots, is not tight.
      if (!(frame.pages > 1 && own.length < 12)) {
        assert.ok(
          left - frame.x < 20 && frame.x + frame.w - right < 20 && frame.y + frame.h - bottom < 20,
          frame.label,
        );
      }
      for (const foreign of knots.filter(({ key }) => !frame.keys.includes(key))) {
        assert.ok(apart(frame, foreign), `${frame.label} is over ${foreign.name}`);
      }
      assert.ok(
        frame.x >= view.x0 - 1 &&
          frame.y >= view.y0 - 1 &&
          frame.x + frame.w <= view.x1 + 1 &&
          frame.y + frame.h <= view.y1 + 1,
        `${frame.label} fits in view`,
      );
    }
    for (const [i, a] of frames.entries()) {
      for (const b of frames.slice(i + 1)) {
        assert.ok(apart(a, b), `${a.label} is over ${b.label}`);
      }
    }
  };

  /** The labels of the view are clear of every knot and every frame: they are between the open knot and the knots below it. */
  const labelsClear = ({ labels, knots, frames }: Shown) => {
    assert.ok(labels.length > 0, "the view has a label");
    for (const label of labels) {
      for (const other of [
        ...knots.map(({ name, ...rect }) => ({ ...rect, name })),
        ...frames.map((f) => ({ ...f, name: f.label })),
      ]) {
        assert.ok(apart(label, other), `${label.text} is over ${other.name}`);
      }
    }
  };

  const behavior = async (opened: Opened, open: string[]) => {
    await opened.studio.locator("#graph-view").selectOption("behavior");
    await opened.studio.locator("#headline").filter({ hasText: "Behavior · Operation" }).waitFor();
    if (open.length) {
      await opened.studio.locator("#group-by-model").check();
    } else {
      await choosePick(opened.studio, "");
    }
    for (const name of open) {
      await settled(opened);
      await knot(opened, name).click();
      await opened.studio
        .locator("#headline")
        .filter({ hasText: new RegExp(`^${name}$`) })
        .waitFor();
    }
  };

  test("events have individual knots and errors share a disclosure", async (t) => {
    const opened = await openPage(started, t, {
      definitions: [
        definition(1, "model", "Activity"),
        operation(2, "busy", {
          events: [{ type: "Started" }, { type: "Finished" }],
          raises: [{ type: "A", expected: true }, { type: "B", expected: false }, { type: "C" }],
          models: [{ name: "Activity", id: 1 }],
        }),
      ],
    });
    await behavior(opened, ["Activity", "busy"]);
    await knot(opened, "Started").waitFor();
    const state = await settled(opened);

    assert.deepEqual(
      state.frames.map(({ label }) => label),
      ["PUBLISHES 2"],
    );
    assert.deepEqual(state.knots.map(({ name }) => name).sort(), ["Errors (3)", "Finished", "Started", "busy"]);
    frameFits(state);
  });

  test("only grouped operations appear under their models", async (t) => {
    const opened = await openPage(started, t, {
      definitions: [
        definition(1, "model", "Activity"),
        definition(2, "model", "Team"),
        definition(3, "model", "Shift"),
        operation(4, "one", { models: [{ name: "Activity", id: 1 }] }),
        operation(5, "two", {
          models: [{ name: "Team", id: 2 }],
          events: [{ type: "E1" }, { type: "E2" }, { type: "E3" }],
        }),
        operation(6, "three", { models: [{ name: "Shift", id: 3 }] }),
      ],
    });
    // All shows both kinds independently.
    await behavior(opened, []);
    await knot(opened, "Shift").waitFor();
    await sceneAtRest(opened.studio);
    let state = await settled(opened);
    assert.deepEqual(
      state.frames.map(({ label }) => label),
      ["MODELS 3", "OPERATIONS 3"],
    );
    frameFits(state);

    await choosePick(opened.studio, "operation");
    await opened.studio.locator("#headline").filter({ hasText: "Behavior · Operation" }).waitFor();
    assert.deepEqual(
      (await settled(opened)).frames.map(({ label }) => label),
      ["OPERATIONS 3"],
    );
    await opened.studio.locator("#group-by-model").check();
    await knot(opened, "Shift").waitFor();
    await sceneAtRest(opened.studio);
    state = await settled(opened);
    assert.deepEqual(
      state.frames.map(({ label }) => label),
      ["MODELS 3"],
    );
    frameFits(state);
    await opened.studio.locator("#group-by-model").uncheck();
    assert.deepEqual(
      (await settled(opened)).frames.map(({ label }) => label),
      ["OPERATIONS 3"],
    );

    await choosePick(opened.studio, "event");
    assert.ok(await opened.studio.locator("#operation-grouping").isHidden());
    await opened.studio.locator("#headline").filter({ hasText: "Behavior · Event" }).waitFor();
    await knot(opened, "E3").waitFor();
    await sceneAtRest(opened.studio);
    state = await settled(opened);
    assert.deepEqual(
      state.frames.map(({ label }) => label),
      ["EVENTS 3"],
    );
    frameFits(state);
  });

  test("the guards of an exposure are one frame, as every kind is, and no guard has a frame of its own", async (t) => {
    const opened = await openPage(started, t, {
      definitions: [
        definition(1, "guard", "authenticated"),
        definition(2, "guard", "authorized"),
        definition(3, "command", "handler"),
        definition(4, "expose", "endpoint", [1, 2, 3]),
      ],
    });
    await knot(opened, "endpoint").click();
    await knot(opened, "authorized").waitFor();
    const state = await settled(opened);
    assert.deepEqual(
      state.frames.map(({ label }) => label),
      ["GUARDS 2"],
    );
    frameFits(state);
  });

  test("knots of a kind that are more than a page are in a frame that says how many they are, with a page of them in it", async (t) => {
    const exposures = Array.from({ length: 40 }, (_, i) =>
      definition(i + 1, "expose", `route${String(i).padStart(2, "0")}`),
    );
    const opened = await openPage(started, t, {
      definitions: [...exposures, definition(900, "listener", "onOne"), definition(901, "listener", "onTwo")],
    });
    await flow(opened);
    await knot(opened, "route11").waitFor();
    const state = await settled(opened);
    assert.deepEqual(
      state.frames.map(({ label, keys }) => [label, keys.length]),
      [
        ["EXPOSURES 40", 12],
        ["LISTENERS 2", 2],
      ],
    );
    frameFits(state);
  });

  /** Turn the pages of the frame that has a pager, to the next, and wait for the knots of the page that comes. */
  const nextPage = async (opened: Opened, label: string) => {
    await opened.studio.locator(".frame-pager button").last().click();
    await opened.studio.locator(".frame-pager span").filter({ hasText: label }).waitFor();
    return settled(opened);
  };
  const sameCube = (a: Shown, b: Shown) => {
    for (const axis of ["x", "y", "z", "d"] as const) {
      assert.ok(Math.abs(a.front[axis] - b.front[axis]) < 0.05, `front.${axis}: ${a.front[axis]} vs ${b.front[axis]}`);
    }
  };

  test("the frame of the last page of knots in pages, which has fewer knots, is in the room, which is as it was on the first", async (t) => {
    const exposures = Array.from({ length: 13 }, (_, i) =>
      definition(i + 1, "expose", `route${String(i).padStart(2, "0")}`),
    );
    const opened = await openPage(started, t, { definitions: exposures });
    await opened.studio.locator("#graph-view").selectOption("flow");
    await opened.studio
      .locator("#headline")
      .filter({ hasText: /^Flow · Exposure$/ })
      .waitFor();
    await knot(opened, "route11").waitFor();
    const first = await settled(opened);
    frameFits(first);
    const last = await nextPage(opened, "2 / 2");
    assert.deepEqual(
      last.frames.map(({ label, keys }) => [label, keys.length]),
      [["EXPOSURES 13", 1]],
    );
    frameFits(last);
    sameCube(first, last);
    assert.deepEqual(
      first.frames.map(({ x, y, w, h }) => [x, y, w, h].map(Math.round)),
      last.frames.map(({ x, y, w, h }) => [x, y, w, h].map(Math.round)),
    );
  });

  test("the frame of the last page of the knots below an open knot is in the room", async (t) => {
    const commands = Array.from({ length: 14 }, (_, i) =>
      definition(10 + i, "command", `step${String(i).padStart(2, "0")}`),
    );
    const opened = await openPage(started, t, {
      definitions: [
        ...commands,
        definition(
          2,
          "expose",
          "endpoint",
          commands.map(({ id }) => id),
        ),
      ],
    });
    await knot(opened, "endpoint").click();
    await opened.studio
      .locator("#headline")
      .filter({ hasText: /^endpoint$/ })
      .waitFor();
    await knot(opened, "step11").waitFor();
    const first = await settled(opened);
    frameFits(first);
    const last = await nextPage(opened, "2 / 2");
    assert.deepEqual(
      last.frames.map(({ label, keys }) => [label, keys.length]),
      [["COMMANDS 14", 2]],
    );
    frameFits(last);
    sameCube(first, last);
  });

  test("a frame in pages is as tall as the tallest knot that a cell holds: no knot is out of it, whatever the knots of a page", async (t) => {
    // The first knot publishes nothing and the others do, so that those of the last row are taller than the first.
    const operations = Array.from({ length: 13 }, (_, i) =>
      operation(10 + i, `op${String(i).padStart(2, "0")}`, i ? { events: [{ type: `A${i}` }, { type: `B${i}` }] } : {}),
    );
    // No operation has a model, so that they are the knots of the group of no model.
    const opened = await openPage(started, t, { definitions: operations });
    await behavior(opened, [noModel]);
    await knot(opened, "op11").waitFor();
    const state = await settled(opened);
    const [frame] = state.frames;
    assert.equal(state.frames.length, 1);
    frameFits(state);
    const own = state.knots.filter(({ key }) => frame!.keys.includes(key));
    assert.equal(own.length, 12);
    for (const { name, y, h } of own) {
      assert.ok(y >= frame!.y && y + h <= frame!.y + frame!.h, `${name} is out of the frame`);
    }
    sameCube(state, await settled(opened));
  });

  test("the knots below a knot that is open are below it, in the Application too, and no frame is over the open knot", async (t) => {
    const operations = Array.from({ length: 6 }, (_, i) => operation(10 + i, `step${i}`));
    const opened = await openPage(started, t, {
      definitions: [
        definition(
          2,
          "command",
          "handler",
          operations.map(({ id }) => id),
        ),
        definition(3, "expose", "endpoint", [2]),
        ...operations,
      ],
    });
    await knot(opened, "endpoint").click();
    await knot(opened, "handler").click();
    await opened.studio
      .locator("#headline")
      .filter({ hasText: /^handler$/ })
      .waitFor();
    await knot(opened, "step5").waitFor();
    const state = await settled(opened);
    assert.deepEqual(
      state.frames.map(({ label }) => label),
      ["OPERATIONS 6"],
    );
    frameFits(state);
  });

  test("grouped operations appear to the left of the model and each published event is visible", async (t) => {
    const opened = await openPage(started, t, {
      definitions: [
        definition(1, "model", "Activity"),
        operation(2, "one", { models: [{ name: "Activity", id: 1 }] }),
        operation(3, "two", {
          models: [{ name: "Activity", id: 1 }],
          events: [{ type: "Started" }, { type: "Finished" }],
          raises: [{ type: "Gone", expected: true }],
        }),
      ],
    });
    // The operations that use the model are what uses it, in a frame at its left, and no label of the knots below it is needed.
    await behavior(opened, ["Activity"]);
    await knot(opened, "two").waitFor();
    let state = await settled(opened);
    assert.deepEqual(
      state.frames.map(({ label }) => label),
      ["USED BY 2"],
    );
    assert.deepEqual(state.labels, []);
    frameFits(state);

    await knot(opened, "two").click();
    await opened.studio.locator("#headline").filter({ hasText: /^two$/ }).waitFor();
    await knot(opened, "Started").waitFor();
    state = await settled(opened);
    assert.deepEqual(
      state.frames.map(({ label }) => label),
      ["PUBLISHES 2"],
    );
    assert.deepEqual(state.labels, []);
    frameFits(state);
  });

  test("compositions in a composition are the knots that they hold, in one frame that says how many", async (t) => {
    const composition = (id: number, name: string, members: number[]) =>
      ({ ...definition(id, "composition", name), composition: "expose", members }) as unknown as Definition;
    const opened = await openPage(started, t, {
      definitions: [
        ...[1, 2, 3, 4, 5].map((id) => definition(id, "expose", `route${id}`)),
        composition(6, "inner", [1, 2, 3]),
        composition(7, "outer", [6, 4, 5]),
        definition(8, "listener", "first"),
        definition(9, "listener", "second"),
      ],
    });
    await flow(opened);
    await knot(opened, "outer").waitFor();
    const state = await settled(opened);
    assert.deepEqual(state.frames.map(({ label }) => label).sort(), ["EXPOSURES 5", "LISTENERS 2"]);
    frameFits(state);
  });

  // The scope of the knot that is open, and everything that is shown with it, are in the canvas, whatever its height is.
  const resize = ({ page }: Opened, height: number) =>
    page.evaluate((value) => void (document.querySelector("iframe")!.style.height = `${value}px`), height);
  /** Make the canvas `width` wide: the viewport is wider than it by what the page keeps around it, which is read from the page. */
  const narrowCanvas = async ({ page, studio }: Opened, width: number) => {
    const view = page.viewportSize()!;
    const canvas = (await studio.locator("#canvas").boundingBox())!;
    await page.setViewportSize({ width: view.width - canvas.width + width, height: view.height });
  };
  /**
   * A narrow stage, where a frame alone is bigger than the knots are as a whole, and as tall as the frame needs. The host
   * iframe starts at the height set in test/fixtures/host.ts before it is made as high as the page. The cells of a frame are
   * as tall as the tallest knot they hold. The stage width limits how near a frame is.
   */
  const tallStage = async (opened: Opened) => {
    await opened.page.setViewportSize({ width: 900, height: 1000 });
    await resize(opened, 1000);
  };
  const inCanvas = ({ studio }: Opened) =>
    studio.locator("#canvas").evaluate(
      (canvas, unit) => {
        const room = canvas.getBoundingClientRect();
        const within = (r: { x: number; y: number; width: number; height: number }) =>
          r.x >= room.x &&
          r.y >= room.y &&
          r.x + r.width <= room.x + room.width &&
          r.y + r.height <= room.y + room.height;
        const knots = [...document.querySelectorAll<HTMLElement>(".node:not(.inactive)")].map((el) => ({
          name: el.querySelector(".node-name")!.textContent!,
          uow: el.classList.contains("uow"),
          rect: el.getBoundingClientRect(),
        }));
        return {
          height: room.height,
          outside: knots.filter(({ rect }) => !within(rect)).map(({ name }) => name),
          // The box that the Unit of Work is drawn as is wider than its knot, by the share that its knot has of its width.
          scopes: knots
            .filter(({ uow }) => uow)
            .map(({ name, rect }) => {
              const perWorld = rect.width / unit.worldWidth;
              return {
                name,
                clear: within({
                  x: rect.x + rect.width / 2 - unit.x * perWorld,
                  y: rect.y + rect.height / 2 - unit.y * perWorld,
                  width: 2 * unit.x * perWorld,
                  height: 2 * unit.y * perWorld,
                }),
              };
            }),
          frames: JSON.parse(canvas.dataset.frames || "[]").filter(
            (f: Rect) => !within({ x: f.x + room.x, y: f.y + room.y, width: f.w, height: f.h }),
          ).length,
        };
      },
      { ...unitOfWorkBox, worldWidth: knotBox(true).worldWidth },
    );

  const scoped = (writers: number) => {
    const stores = Array.from({ length: writers }, (_, i) => definition(20 + i, "writer", `store${i}`));
    return [
      definition(50, "unit-of-work", "txn"),
      definition(10, "guard", "authenticated"),
      definition(11, "guard", "authorized"),
      definition(12, "guard", "throttled"),
      ...stores,
      definition(2, "command", "handler", [...stores.map(({ id }) => id), 50]),
      definition(3, "expose", "endpoint", [10, 11, 12, 2]),
    ];
  };

  for (const height of [736, 944, 1008]) {
    test(`the Unit of Work of an exposure is in the canvas, with its guards, at a canvas of ${height - 72}px`, async (t) => {
      const opened = await openPage(started, t, { definitions: scoped(1), height: 1100 });
      await resize(opened, height);
      await knot(opened, "endpoint").click();
      await opened.studio
        .locator("#headline")
        .filter({ hasText: /^endpoint$/ })
        .waitFor();
      await knot(opened, "txn").waitFor();
      await settled(opened);
      const shown = await inCanvas(opened);
      assert.ok(shown.height > height - 120, `the canvas is ${shown.height}px`);
      assert.deepEqual(shown.outside, []);
      assert.deepEqual(shown.scopes, [{ name: "txn", clear: true }]);
      assert.equal(shown.frames, 0);
    });

    for (const writers of [4, 7]) {
      test(`the Unit of Work of a command with ${writers} writers is in the canvas, with all its rows, at a canvas of ${height - 72}px`, async (t) => {
        const opened = await openPage(started, t, { definitions: scoped(writers), height: 1100 });
        await resize(opened, height);
        await knot(opened, "endpoint").click();
        await knot(opened, "handler").click();
        await opened.studio
          .locator("#headline")
          .filter({ hasText: /^handler$/ })
          .waitFor();
        await opened.studio.locator(".node.uow", { hasText: "txn" }).waitFor();
        await opened.studio.locator(`.node[data-id=n${20 + writers - 1}]`).waitFor();
        await settled(opened);
        const shown = await inCanvas(opened);
        assert.deepEqual(shown.outside, []);
        assert.deepEqual(shown.scopes, [{ name: "txn", clear: true }]);
        assert.equal(shown.frames, 0);
        assert.equal((await settled(opened)).frames.map(({ label }) => label).join(), `WRITERS ${writers}`);
      });
    }
  }

  /**
   * The overview of an application whose inputs and listeners, more than a page of each, are scoped by one Unit of Work, which has
   * a frame for each column: `unscoped` inputs, which come first, are of no Unit of Work.
   */
  const overviewOf = (unscoped = 0) => [
    definition(50, "unit-of-work", "txn"),
    definition(2, "command", "handler", [50]),
    ...Array.from({ length: 13 + unscoped }, (_, i) =>
      definition(100 + i, "expose", `route${i}`, i < unscoped ? [] : [2]),
    ),
    ...Array.from({ length: 13 }, (_, i) => definition(200 + i, "listener", `onEvent${i}`, [2])),
  ];

  /** The links that the canvas draws between a frame and the Unit of Work, and the frames, with the sides that they face. */
  const scopeLinks = async (opened: Opened) => {
    await knot(opened, "txn").waitFor();
    const { frames } = await settled(opened);
    const links = await opened.studio
      .locator("#canvas")
      .evaluate(
        (canvas) => JSON.parse(canvas.dataset.links || "[]") as { kind: string; from: string[]; to: string[] }[],
      );
    const anchors = await opened.studio
      .locator("#canvas")
      .evaluate((canvas) => JSON.parse(canvas.dataset.frames || "[]") as { anchor?: { x: number; y: number } }[]);
    return { frames, anchors, scopes: links.filter(({ kind }) => kind === "scope") };
  };

  test("a frame has one link to the Unit of Work that its knots are scoped by, and not one link for each of its knots", async (t) => {
    const opened = await openPage(started, t, { definitions: overviewOf(), height: 1100 });
    const { frames, anchors, scopes } = await scopeLinks(opened);
    assert.equal(frames.length, 2, "the inputs and the listeners are in a frame each");
    assert.deepEqual(
      scopes.map(({ from }) => from).sort(),
      frames.map(({ keys }) => keys).sort(),
      "each frame is one end of one link, which stands for all of its knots",
    );
    assert.ok(scopes.every(({ to }) => to.length === 1));
    assert.ok(
      anchors.every(({ anchor }) => anchor),
      "each frame has the side bracket that its link leaves from",
    );
  });

  test("a frame whose first knot is scoped by no Unit of Work has the side and the link that its other knots have", async (t) => {
    const opened = await openPage(started, t, { definitions: overviewOf(1), height: 1100 });
    const { frames, anchors, scopes } = await scopeLinks(opened);
    assert.equal(frames.length, 2);
    assert.equal(scopes.length, 2, "one link for each frame");
    assert.deepEqual(scopes.map(({ from }) => from).sort(), frames.map(({ keys }) => keys).sort());
    assert.ok(
      anchors.every(({ anchor }) => anchor),
      "the bracket and the link agree, whichever knot of the frame is first",
    );
  });

  for (const schedulers of [1, 3]) {
    test(`${schedulers} schedulers are in a frame as the other inputs are, with one line to their Unit of Work that passes over no other frame`, async (t) => {
      const definitions = [
        ...overviewOf(),
        ...Array.from({ length: schedulers }, (_, i) => definition(300 + i, "scheduler", `tick${i}`, [2])),
      ];
      const opened = await openPage(started, t, { definitions, height: 900 });
      const { frames, anchors, scopes } = await scopeLinks(opened);
      const labels = ["EXPOSURES 13", "LISTENERS 13", `SCHEDULERS ${schedulers}`];
      assert.deepEqual(
        frames.map(({ label }) => label),
        labels,
      );
      assert.equal(scopes.length, 3, "one line for each frame");
      const { knots } = await settled(opened);
      const unit = knots.find(({ name }) => name === "txn")!;
      for (const [i, frame] of frames.entries()) {
        assert.ok(unit.y + unit.h < frame.y, `${frame.label} is below the Unit of Work`);
        assert.ok(Math.abs(frame.y - frames[0]!.y) < 4, `${frame.label} starts where the other frames do`);
        assert.ok(Math.abs(anchors[i]!.anchor!.y - frame.y) < 2, `${frame.label} is met at its top`);
      }

      await knot(opened, "txn").click();
      await opened.studio.locator("#headline").filter({ hasText: /^txn$/ }).waitFor();
      assert.deepEqual(
        (await settled(opened)).frames.map(({ label }) => label),
        labels,
        "the frames are the same when the Unit of Work is open",
      );
    });
  }

  for (const view of ["application", "flow"]) {
    test(`the frames below a Unit of Work that is open in the ${view} view lie side by side in a wide view, and each is met at its top`, async (t) => {
      const opened = await openPage(started, t, { definitions: overviewOf(), height: 900 });
      await opened.page.setViewportSize({ width: 1600, height: 900 });
      if (view === "flow") {
        await opened.studio.locator("#graph-view").selectOption(view);
        await choosePick(opened.studio, "unit-of-work");
      }
      await knot(opened, "txn").click();
      await opened.studio.locator("#headline").filter({ hasText: /^txn$/ }).waitFor();
      const { frames } = await settled(opened);
      assert.deepEqual(
        frames.map(({ label }) => label),
        ["EXPOSURES 13", "LISTENERS 13"],
      );
      const [exposures, listeners] = frames;
      assert.ok(exposures!.x + exposures!.w < listeners!.x);
      const { anchors } = await scopeLinks(opened);
      for (const [index, { anchor }] of anchors.entries()) {
        assert.ok(Math.abs(anchor!.y - frames[index]!.y) < 2, `${frames[index]!.label} is met at its top`);
      }
    });
  }

  test("an input that is opened from its Unit of Work in the Application goes back to it", async (t) => {
    const opened = await openPage(started, t, { definitions: overviewOf(1), height: 900 });
    const headline = (name: string) => opened.studio.locator("#headline").filter({ hasText: new RegExp(`^${name}$`) });
    await knot(opened, "txn").click();
    await headline("txn").waitFor();
    const { knots } = await settled(opened);
    assert.ok(knots.some(({ name }) => name === "route1"));
    assert.ok(!knots.some(({ name }) => name === "route0"), "an input that runs in no Unit of Work is not below it");
    assert.equal(await opened.studio.locator("#leaf-info").isVisible(), false);
    assert.equal(
      await opened.studio.locator("#announce").textContent(),
      `txn, ${texts.engine.connectedUnits(26)}`,
      "what is announced counts the inputs that are shown",
    );
    await knot(opened, "route1").click();
    await headline("route1").waitFor();
    await opened.studio.locator("#back").click();
    await headline("txn").waitFor();
  });

  test("a canvas that is too short for the knots does not break the scene, which is as it was when the canvas is high again", async (t) => {
    const opened = await openPage(started, t, {
      definitions: [
        definition(50, "unit-of-work", "txn"),
        definition(20, "writer", "store"),
        definition(2, "command", "handler", [20, 50]),
        definition(3, "expose", "endpoint", [2]),
      ],
      height: 1100,
    });
    const errors: string[] = [];
    opened.page.on("pageerror", (error) => errors.push(error.message));
    await resize(opened, 900);
    await knot(opened, "endpoint").click();
    await opened.studio
      .locator("#headline")
      .filter({ hasText: /^endpoint$/ })
      .waitFor();
    await knot(opened, "handler").waitFor();
    const before = await settled(opened);

    for (const height of [190, 160]) {
      await resize(opened, height);
      await new Promise((resolve) => setTimeout(resolve, 600));
    }
    await chooseKnot(opened.studio, "handler");
    await opened.studio
      .locator("#headline")
      .filter({ hasText: /^handler$/ })
      .waitFor();
    await new Promise((resolve) => setTimeout(resolve, 600));
    assert.deepEqual(errors, []);

    await resize(opened, 900);
    await opened.studio.locator("#back").click();
    await opened.studio
      .locator("#headline")
      .filter({ hasText: /^endpoint$/ })
      .waitFor();
    const after = await settled(opened);
    assert.deepEqual(errors, []);
    const widths = (state: Shown) => state.knots.map(({ w }) => Math.round(w)).sort();
    assert.ok(
      widths(after).every((width) => width > 100 && width < 600),
      widths(after).join(),
    );
    assert.deepEqual(widths(after), widths(before));
    assert.deepEqual((await inCanvas(opened)).outside, []);
  });

  const narrow = 604;
  test("the knots that the open knot says are in the canvas and do not cover the controls of the page, in a view that is narrow", async (t) => {
    const opened = await openPage(started, t, {
      definitions: [
        definition(1, "model", "Activity"),
        definition(2, "model", "Team"),
        operation(3, "busy", {
          models: [
            { name: "Activity", id: 1 },
            { name: "Team", id: 2 },
          ],
          events: ["Started", "Paused", "Resumed", "Finished"].map((type) => ({ type })),
          raises: [{ type: "A", expected: true }, { type: "B", expected: false }, { type: "C" }],
        }),
      ],
    });
    await opened.page.setViewportSize({ width: 1500, height: 1000 });
    await narrowCanvas(opened, narrow);
    await resize(opened, 816);
    await opened.studio.locator("#graph-view").selectOption("behavior");
    await opened.studio.locator("#headline").filter({ hasText: "Behavior · Operation" }).waitFor();
    await opened.studio.locator("#group-by-model").check();
    await settled(opened);
    await knot(opened, "Activity").click();
    await opened.studio
      .locator("#headline")
      .filter({ hasText: /^Activity$/ })
      .waitFor();
    await settled(opened);
    await knot(opened, "busy").click();
    await opened.studio
      .locator("#headline")
      .filter({ hasText: /^busy$/ })
      .waitFor();
    await knot(opened, "Started").waitFor();
    await settled(opened);
    const shown = await opened.studio.locator("#canvas").evaluate((canvas) => {
      const room = canvas.getBoundingClientRect();
      const rect = (el: Element) => {
        const { x, y, width, height } = el.getBoundingClientRect();
        return { x, y, w: width, h: height };
      };
      return {
        room: { x: room.x, y: room.y, w: room.width, h: room.height },
        knots: [...document.querySelectorAll(".node:not(.inactive)")].map(rect),
        button: rect(document.querySelector("#source-toggle")!),
      };
    });
    assert.ok(Math.abs(shown.room.w - narrow) < 40, `the canvas is ${shown.room.w}px wide`);
    // The operation, its other model, four events and grouped errors.
    assert.equal(shown.knots.length, 7);
    for (const knot of shown.knots) {
      assert.ok(apart(knot, shown.button), "a knot is over the controls of the page");
      assert.ok(
        knot.x >= shown.room.x &&
          knot.y >= shown.room.y &&
          knot.x + knot.w <= shown.room.x + shown.room.w &&
          knot.y + knot.h <= shown.room.y + shown.room.h,
        "a knot is in the canvas",
      );
    }
  });

  /** The labels that are shown, as high as they are, and where the HUD ends, in the coordinates of the page that they are on. */
  const labelsBelowHud = ({ studio }: Opened) =>
    studio.locator("#canvas").evaluate(() => ({
      hud: document.getElementById("hud")!.getBoundingClientRect().bottom,
      labels: [...document.querySelectorAll<HTMLElement>(".floating-label")]
        .filter((el) => Number(el.style.opacity) > 0)
        .map((el) => ({ text: el.textContent!, top: el.getBoundingClientRect().top })),
    }));
  for (const view of ["architecture", "flow"] as const) {
    for (const height of [600, 900]) {
      test(`the labels of the ${view} are below the HUD, as the knots are, at a frame of ${height}px`, async (t) => {
        // The inputs are named by their frames, in the Application as in Flow, and have no label: its Units of Work do.
        const exposures = Array.from({ length: view === "flow" ? 40 : 12 }, (_, i) =>
          definition(i + 1, "expose", `route${String(i).padStart(2, "0")}`, view === "flow" ? [] : [300]),
        );
        const scoped = [
          ...Array.from({ length: 12 }, (_, i) =>
            definition(200 + i, "listener", `on${String(i).padStart(2, "0")}`, [301]),
          ),
          definition(300, "command", "request", [302]),
          definition(301, "command", "react", [303]),
          definition(302, "unit-of-work", "requestUow"),
          definition(303, "unit-of-work", "eventUow"),
        ];
        const opened = await openPage(started, t, {
          definitions: [...exposures, ...(view === "flow" ? [] : scoped)],
          height: 1200,
        });
        if (view === "flow") {
          await opened.studio.locator("#graph-view").selectOption(view);
          await opened.studio
            .locator("#headline")
            .filter({ hasText: /^Flow · Exposure$/ })
            .waitFor();
        }
        await resize(opened, height);
        await knot(opened, "route00").waitFor();
        const scene = await settled(opened);
        const { hud, labels } = await labelsBelowHud(opened);
        if (view === "flow") {
          const top = await opened.studio.locator("#canvas").evaluate((el) => el.getBoundingClientRect().top);
          assert.deepEqual(labels, []);
          assert.equal(scene.frames[0]!.label, "EXPOSURES 40");
          assert.ok(top + scene.frames[0]!.y >= hud - 0.5);
          return;
        }
        assert.ok(labels.length > 0, "the view has a label");
        for (const { text, top } of labels) {
          assert.ok(top >= hud - 0.5, `${text} is at ${top}px, over the HUD that ends at ${hud}px`);
        }
      });
    }
  }

  test("an exposure that has more than a page of knots of one kind is in the frame of its pipeline, with the count of its stages, on every page", async (t) => {
    const commands = Array.from({ length: 13 }, (_, i) =>
      definition(10 + i, "command", `step${String(i).padStart(2, "0")}`),
    );
    const opened = await openPage(started, t, {
      definitions: [
        ...commands,
        definition(
          2,
          "expose",
          "endpoint",
          commands.map(({ id }) => id),
        ),
      ],
    });
    // What is written on the canvas, from now on, which is how the frame of the pipeline says what it is.
    await opened.studio.locator("#canvas").evaluate(() => {
      const written = new Set<string>();
      const { fillText } = CanvasRenderingContext2D.prototype;
      CanvasRenderingContext2D.prototype.fillText = function (
        this: CanvasRenderingContext2D,
        text: string,
        ...at: number[]
      ) {
        written.add(text);
        return fillText.call(this, text, at[0]!, at[1]!, at[2]);
      };
      Object.assign(window, { written });
    });
    // What the canvas says when the scene is at rest and is drawn again, which a height of the frame that is not the one that it had
    // does: the knots that fade in or out while it moves are not what is asked of.
    let heights = 0;
    const writtenNow = async () => {
      await settled(opened);
      await opened.studio
        .locator("#canvas")
        .evaluate(() => (window as unknown as { written: Set<string> }).written.clear());
      await resize(opened, 800 + 20 * ++heights);
      const state = await settled(opened);
      return {
        state,
        written: await opened.studio
          .locator("#canvas")
          .evaluate(() => [...(window as unknown as { written: Set<string> }).written]),
      };
    };
    await knot(opened, "endpoint").click();
    await opened.studio
      .locator("#headline")
      .filter({ hasText: /^endpoint$/ })
      .waitFor();
    let { state, written } = await writtenNow();
    assert.deepEqual(
      state.frames.map(({ label }) => label),
      ["COMMANDS 13"],
    );
    assert.ok(written.includes("EXPOSURE PIPELINE"), `the pipeline has no frame: ${written.join(" | ")}`);
    assert.ok(written.includes("13 STAGES"), `the stages are not counted: ${written.join(" | ")}`);

    // The frame is there on the page that has one knot of the kind too.
    await opened.studio.locator(".frame-pager button").last().click();
    await opened.studio.locator(".frame-pager span").filter({ hasText: "2 / 2" }).waitFor();
    ({ state, written } = await writtenNow());
    assert.equal(state.frames[0]!.keys.length, 1);
    assert.ok(written.includes("EXPOSURE PIPELINE"), `the pipeline has no frame on page 2: ${written.join(" | ")}`);
    assert.ok(written.includes("13 STAGES"), `the stages are not counted on page 2: ${written.join(" | ")}`);
  });

  // The Application of 106 exposures and 33 listeners: the frames of the columns of its overview are in pages.
  const ports = () => [
    ...Array.from({ length: 106 }, (_, i) => definition(i + 1, "expose", `route${String(i).padStart(3, "0")}`)),
    ...Array.from({ length: 33 }, (_, i) => definition(200 + i, "listener", `on${String(i).padStart(2, "0")}`)),
  ];
  const portsFrame = ({ frames }: Shown) => frames.find(({ label }) => label === "EXPOSURES 106")!;
  /** Where every knot and every label lies, as the layout puts them. */
  const worldOf = ({ studio }: Opened) => studio.locator("#canvas").evaluate((canvas) => canvas.dataset.world);
  const zoomOf = ({ studio }: Opened) => studio.locator("#zoom").innerText().then(parseInt);
  /** Click the header of a frame, which is no knot and no pager, where it is on the page. */
  const clickHeader = async ({ studio, page }: Opened, { x, y, w }: Rect) => {
    const canvas = (await studio.locator("#canvas").boundingBox())!;
    await page.mouse.click(canvas.x + x + w / 2, canvas.y + y + 6);
  };
  /** Where the view is, as it is shown: the middle of what the HUD leaves of it, with the gap and the controls that it keeps. */
  const viewOf = ({ studio }: Opened) =>
    studio.locator("#canvas").evaluate(
      (canvas, margin) => {
        const { top, width, height } = canvas.getBoundingClientRect();
        const hud = document.getElementById("hud")!.getBoundingClientRect().bottom - top;
        return { centreX: width / 2, centreY: (hud + margin.gap + height - margin.bottom) / 2, hud, height };
      },
      { gap: VIEW_MARGIN.gap, bottom: VIEW_MARGIN.bottom },
    );

  test("a click on a frame in pages takes the camera to it alone, in the middle below the HUD, focused; Back takes it off", async (t) => {
    const opened = await openPage(started, t, { definitions: ports(), height: 1000 });
    // A narrow stage, where the overview is as small as its width lets it be: in a wide one, the frames are as high as the view
    // fits them already, and a frame alone is no bigger.
    await narrowCanvas(opened, 668);
    await knot(opened, "route000").waitFor();
    const overview = await settled(opened);
    const was = portsFrame(overview);
    assert.equal(was.pages, 9);
    assert.equal(was.focused, false);
    const zoomBefore = await zoomOf(opened);
    const laidOut = await worldOf(opened);
    assert.ok(laidOut);

    await clickHeader(opened, was);
    const focused = await settled(opened);
    assert.equal(await worldOf(opened), laidOut, "the camera on a frame moves no element");
    const frame = portsFrame(focused);
    const view = await viewOf(opened);
    assert.equal(frame.focused, true);
    assert.deepEqual(
      focused.frames.filter(({ focused: on }) => on).map(({ label }) => label),
      ["EXPOSURES 106"],
    );
    const middle = { x: frame.x + frame.w / 2, y: frame.y + frame.h / 2 };
    assert.ok(Math.abs(middle.x - view.centreX) < 6, `${middle.x} is not in the middle, ${view.centreX}`);
    assert.ok(Math.abs(middle.y - view.centreY) < 6, `${middle.y} is not in the middle, ${view.centreY}`);
    assert.ok(frame.y >= view.hud && frame.y + frame.h <= view.height, "the frame is below the HUD, and in the view");
    assert.ok(frame.w > was.w && frame.h > was.h, "the frame is as big as the view fits it");
    assert.ok((await zoomOf(opened)) > zoomBefore, "the zoom is more than the overview has");
    assert.equal(await opened.studio.locator(".frame-pager.focused").count(), 1);
    assert.equal(await opened.studio.locator("#back").isDisabled(), false);

    // The page of the frame is turned: the camera does not move, staying knots keep their positions, and turning pages fade in place.
    await opened.studio.locator(".frame-pager.focused button").last().click();
    await opened.studio.locator(".frame-pager.focused span").filter({ hasText: "2 / 9" }).waitFor();
    const turnedState = await settled(opened);
    const turned = portsFrame(turnedState);
    assert.equal(turned.focused, true);
    const page2World = await worldOf(opened);
    const beforeWorld = JSON.parse(laidOut!) as {
      front: Record<string, number>;
      knots: Record<string, number[]>;
      labels: number[][];
    };
    const afterWorld = JSON.parse(page2World!) as typeof beforeWorld;
    assert.deepEqual(afterWorld.front, beforeWorld.front, "a page that is turned does not change the front frame");
    assert.deepEqual(afterWorld.labels, beforeWorld.labels, "a page that is turned does not move labels");
    for (const [key, pos] of Object.entries(afterWorld.knots)) {
      if (key in beforeWorld.knots) {
        assert.deepEqual(pos, beforeWorld.knots[key], `staying knot ${key} does not move on page turn`);
      }
    }
    const motion = await opened.studio.locator("#canvas").evaluate(
      (canvas) =>
        JSON.parse(canvas.dataset.motion || "{}") as {
          knots: Record<string, { from: number[]; to: number[] }>;
          labels: Record<string, { from: number[]; to: number[] }>;
        },
    );
    for (const [key, entry] of Object.entries(motion.knots)) {
      assert.deepEqual(entry.from, entry.to, `knot ${key} fades in place without gliding on page turn`);
    }
    for (const [id, entry] of Object.entries(motion.labels)) {
      assert.deepEqual(entry.from, entry.to, `label ${id} fades in place without gliding on page turn`);
    }
    for (const side of ["x", "y", "w", "h"] as const) {
      assert.ok(Math.abs(turned[side] - frame[side]) < 2, `${side}: ${turned[side]} ${frame[side]}`);
    }

    // Escape takes the camera off the frame, to the overview that it had.
    await opened.page.keyboard.press("Escape");
    const back = await settled(opened);
    assert.equal(await worldOf(opened), page2World, "the camera that is off the frame has moved no element");
    assert.equal(portsFrame(back).focused, false);
    for (const side of ["x", "y", "w", "h"] as const) {
      assert.ok(Math.abs(portsFrame(back)[side] - was[side]) < 2, `${side}: ${portsFrame(back)[side]} ${was[side]}`);
    }
    assert.equal(await zoomOf(opened), zoomBefore);
    assert.equal(await opened.studio.locator("#back").isDisabled(), true);
  });

  test("Back, and Fit, take the camera off a frame that is focused, and a click on a knot in it opens the knot", async (t) => {
    const opened = await openPage(started, t, { definitions: ports(), height: 1000 });
    await knot(opened, "route000").waitFor();
    const was = portsFrame(await settled(opened));

    await clickHeader(opened, was);
    assert.equal(portsFrame(await settled(opened)).focused, true);
    await opened.studio.locator("#back").click();
    assert.equal(portsFrame(await settled(opened)).focused, false);

    await clickHeader(opened, was);
    assert.equal(portsFrame(await settled(opened)).focused, true);
    await opened.studio.locator("#fit").click();
    const fitted = portsFrame(await settled(opened));
    assert.equal(fitted.focused, false);
    assert.ok(Math.abs(fitted.w - was.w) < 2 && Math.abs(fitted.x - was.x) < 2, "Fit frames the knots as it did");

    await clickHeader(opened, was);
    assert.equal(portsFrame(await settled(opened)).focused, true);
    await knot(opened, "route000").click();
    await opened.studio
      .locator("#headline")
      .filter({ hasText: /^route000$/ })
      .waitFor();
    const opening = await settled(opened);
    assert.equal(
      opening.frames.some(({ focused }) => focused),
      false,
    );
  });

  const sameFrame = (a: Rect, b: Rect) => {
    for (const side of ["x", "y", "w", "h"] as const) {
      assert.ok(Math.abs(a[side] - b[side]) < 2, `${side}: ${a[side]} ${b[side]}`);
    }
  };
  const noFocus = (state: Shown) =>
    assert.equal(
      state.frames.some(({ focused }) => focused),
      false,
    );

  /** The knot at the top left of a frame, which is the first of its page: where its middle is, and how wide it is. */
  const topLeft = ({ frames, knots }: Shown, label: string) => {
    const frame = frames.find((candidate) => candidate.label === label)!;
    const own = knots.filter(({ key }) => frame.keys.includes(key)),
      top = Math.min(...own.map(({ y, h }) => y + h / 2)),
      [first] = own.filter(({ y, h }) => y + h / 2 < top + 4).sort((a, b) => a.x - b.x);
    return { x: first!.x + first!.w / 2, y: first!.y + first!.h / 2, w: first!.w };
  };
  const rectOf = ({ frames }: Shown, label: string) => {
    const { x, y, w, h } = frames.find((candidate) => candidate.label === label)!;
    return { x, y, w, h };
  };
  const rectOfFirst = ({ frames }: Shown) => {
    const { x, y, w, h } = frames[0]!;
    return { x, y, w, h };
  };
  /** What is the same on two pages: the numbers are as near as a pixel is, and not what a camera that moves leaves. */
  const sameNumbers = (what: string, a: Record<string, number>, b: Record<string, number>) => {
    for (const name of Object.keys(a)) {
      assert.ok(Math.abs(a[name]! - b[name]!) < 1.5, `${what}, ${name}: ${a[name]} and ${b[name]}`);
    }
  };

  test("turning the page of a frame whose first knot is not as tall as the first of the next page leaves the frame and the knot where they are, focused or not", async (t) => {
    // The first three commands require nothing, and the others require a publisher, so that their knots are taller: the first
    // knot of the first page is not as tall as the first knot of the second.
    const commands = Array.from({ length: 13 }, (_, i) =>
      definition(10 + i, "command", `cmd${String(i).padStart(2, "0")}`, i < 3 ? [] : [1]),
    );
    const opened = await openPage(started, t, { definitions: [definition(1, "publisher", "store"), ...commands] });
    const { studio } = opened;
    await knot(opened, "cmd00").waitFor();
    const label = "KNOTS 13";
    const pager = (which: "first" | "last") => studio.locator(".frame-pager button")[which]();
    const pageText = (text: string) => studio.locator(".frame-pager span").filter({ hasText: text });

    const first = await settled(opened);
    const zoom = await zoomOf(opened);
    assert.equal(first.frames.find((candidate) => candidate.label === label)?.pages, 2);
    await pager("last").click();
    await pageText("2 / 2").waitFor();
    const second = await settled(opened);
    sameNumbers("the frame", rectOf(second, label), rectOf(first, label));
    sameNumbers("the first knot", topLeft(second, label), topLeft(first, label));
    sameCube(first, second);
    assert.equal(await zoomOf(opened), zoom);

    // The camera is on the frame, and the page is turned again.
    await pager("first").click();
    await pageText("1 / 2").waitFor();
    const before = await settled(opened);
    await clickHeader(
      opened,
      before.frames.find((candidate) => candidate.label === label)!,
    );
    const focused = await settled(opened);
    const focusedZoom = await zoomOf(opened);
    assert.equal(focused.frames.find((candidate) => candidate.label === label)?.focused, true);
    await pager("last").click();
    await pageText("2 / 2").waitFor();
    const turned = await settled(opened);
    assert.equal(turned.frames.find((candidate) => candidate.label === label)?.focused, true);
    sameNumbers("the focused frame", rectOf(turned, label), rectOf(focused, label));
    sameNumbers("the first knot of the focused frame", topLeft(turned, label), topLeft(focused, label));
    sameCube(turned, focused);
    assert.equal(await zoomOf(opened), focusedZoom);
  });

  test("turning the page of the knots below an open knot, whose first is not as tall as the first of the next page, leaves the frame where it is", async (t) => {
    // The first operation publishes nothing, and the others do: the knots of the second page are all taller.
    const operations = Array.from({ length: 13 }, (_, i) =>
      operation(10 + i, `op${String(i).padStart(2, "0")}`, i ? { events: [{ type: `A${i}` }, { type: `B${i}` }] } : {}),
    );
    const opened = await openPage(started, t, { definitions: operations });
    await behavior(opened, [noModel]);
    await knot(opened, "op00").waitFor();
    const first = await settled(opened);
    const second = await nextPage(opened, "2 / 2");
    assert.equal(first.frames.length, 1);
    assert.equal(second.frames.length, 1);
    sameNumbers("the frame", rectOfFirst(second), rectOfFirst(first));
  });

  /** Click a point of a frame where there is nothing to press: no knot, no pager and no control of the HUD, as the page has it. */
  const clickEmpty = async ({ studio, page }: Opened, { x, y, w, h }: Rect) => {
    const point = await studio.locator("#canvas").evaluate(
      (canvas, frame) => {
        const own = canvas.getBoundingClientRect();
        for (let dy = 3; dy < frame.h; dy += 6) {
          for (let dx = 3; dx < frame.w; dx += 6) {
            const at = document.elementFromPoint(own.x + frame.x + dx, own.y + frame.y + dy);
            if (at?.closest("#stage") && !at.closest(".node, .frame-pager")) {
              return { x: frame.x + dx, y: frame.y + dy };
            }
          }
        }
        return null;
      },
      { x, y, w, h },
    );
    assert.ok(point, "the frame has a point where nothing is");
    const canvas = (await studio.locator("#canvas").boundingBox())!;
    await page.mouse.click(canvas.x + point.x, canvas.y + point.y);
  };

  test("a frame that is focused after the zoom is set is taken off at the zoom that was set", async (t) => {
    const opened = await openPage(started, t, { definitions: ports(), height: 1000 });
    await tallStage(opened);
    await knot(opened, "route000").waitFor();
    await settled(opened);
    for (let i = 0; i < 3; i++) {
      await opened.studio.locator("#plus").click();
    }
    const zoomed = await settled(opened);
    assert.equal(await zoomOf(opened), 147);

    await clickEmpty(opened, portsFrame(zoomed));
    const focused = await settled(opened);
    assert.equal(portsFrame(focused).focused, true);
    assert.ok((await zoomOf(opened)) > 147, "the frame is as near as it fits");

    await opened.page.keyboard.press("Escape");
    const back = await settled(opened);
    assert.equal(portsFrame(back).focused, false);
    assert.equal(await zoomOf(opened), 147);
    sameNumbers("the frame", rectOf(back, "EXPOSURES 106"), rectOf(zoomed, "EXPOSURES 106"));
  });

  test("a frame that is focused is not any more once the graph is read again: the overview is framed as Fit frames it", async (t) => {
    const opened = await openPage(started, t, { definitions: ports(), height: 1000 });
    await tallStage(opened);
    await knot(opened, "route000").waitFor();
    const was = portsFrame(await settled(opened));
    const zoomBefore = await zoomOf(opened);

    await clickHeader(opened, was);
    assert.equal(portsFrame(await settled(opened)).focused, true);
    assert.ok((await zoomOf(opened)) > zoomBefore);

    await opened.studio.locator("#refresh").click();
    await opened.studio.locator('#stage[aria-busy="false"]').waitFor();
    await knot(opened, "route000").waitFor();
    const refreshed = await settled(opened);
    noFocus(refreshed);
    sameFrame(portsFrame(refreshed), was);
    assert.equal(await opened.studio.locator(".frame-pager.focused").count(), 0);
    assert.equal(await zoomOf(opened), zoomBefore);
    assert.equal(await opened.studio.locator("#back").isDisabled(), true);
  });

  test("a frame that is focused is not any more once the stage is another size: the knots are framed as Fit frames them", async (t) => {
    const opened = await openPage(started, t, { definitions: ports(), height: 1000 });
    await tallStage(opened);
    await knot(opened, "route000").waitFor();
    const was = portsFrame(await settled(opened));

    await clickHeader(opened, was);
    assert.equal(portsFrame(await settled(opened)).focused, true);

    await resize(opened, 900);
    const resized = await settled(opened);
    noFocus(resized);
    assert.equal(await opened.studio.locator(".frame-pager.focused").count(), 0);
    assert.equal(await zoomOf(opened), 100);
    assert.equal(await opened.studio.locator("#back").isDisabled(), true);
    // Fit has nothing to change: it is what the knots are framed as.
    await opened.studio.locator("#fit").click();
    const fitted = await settled(opened);
    sameFrame(portsFrame(fitted), portsFrame(resized));
  });

  test("a frame that is focused is taken off when the view is left: the Application is as it was, at the zoom that it had", async (t) => {
    const opened = await openPage(started, t, { definitions: ports(), height: 1000 });
    await tallStage(opened);
    await knot(opened, "route000").waitFor();
    const was = portsFrame(await settled(opened));
    const zoomBefore = await zoomOf(opened);
    const backBefore = await opened.studio.locator("#back").isDisabled();
    assert.equal(zoomBefore, 100);

    await clickHeader(opened, was);
    assert.equal(portsFrame(await settled(opened)).focused, true);
    assert.ok((await zoomOf(opened)) > zoomBefore);

    await opened.studio.locator("#graph-view").selectOption("flow");
    await opened.studio
      .locator("#headline")
      .filter({ hasText: /^Flow · Exposure$/ })
      .waitFor();
    await settled(opened);
    await opened.studio.locator("#graph-view").selectOption("application");
    await knot(opened, "route000").waitFor();
    const back = await settled(opened);
    noFocus(back);
    sameFrame(portsFrame(back), was);
    assert.equal(await zoomOf(opened), zoomBefore);
    assert.equal(await opened.studio.locator("#back").isDisabled(), backBefore);
  });

  // The Units of Work of the overview have a label, and its inputs are in frames.
  const team = () => [
    definition(1, "expose", "createTeam", [5]),
    definition(2, "expose", "renameTeam", [5]),
    definition(3, "listener", "onTeamCreated", [6]),
    definition(4, "listener", "onTeamRenamed", [6]),
    definition(5, "command", "write", [7]),
    definition(6, "command", "react", [8]),
    definition(7, "unit-of-work", "requestUow"),
    definition(8, "unit-of-work", "eventUow"),
  ];
  for (const height of [816, 1080]) {
    test(`the knots of the overview are apart, and the label of its Units of Work is clear of them and of the frames, at a canvas of ${height - 72}px`, async (t) => {
      const opened = await openPage(started, t, { definitions: team(), height: 1200 });
      await resize(opened, height);
      await knot(opened, "createTeam").waitFor();
      const state = await settled(opened);
      assert.equal(state.knots.length, 6);
      assert.equal(state.knots.filter(({ h }) => h > 0).length, 6);
      for (const [i, a] of state.knots.entries()) {
        for (const b of state.knots.slice(i + 1)) {
          assert.ok(apart(a, b), `${a.name} is over ${b.name}`);
        }
      }
      labelsClear(state);
    });
  }

  test("a view that is not the Application has no frame of an exposure in its fit: the knots are as near as the canvas lets them be", async (t) => {
    const opened = await openPage(started, t, {
      definitions: [
        definition(1, "guard", "access"),
        definition(2, "command", "handler"),
        declaring(definition(3, "expose", "endpoint", [1, 2]), { guards: [1], handler: [2] }),
      ],
      height: 1100,
    });
    // The canvas is so short that the knots fill it, which are three in a column, and as small as a knot is drawn when it is that
    // short: the highest is where the page leaves room for it, and no further down.
    await resize(opened, 330);
    await flow(opened);
    await settled(opened);
    await knot(opened, "endpoint").click();
    await opened.studio
      .locator("#headline")
      .filter({ hasText: /^endpoint$/ })
      .waitFor();
    await opened.studio.locator(".node[data-id=n1]:not(.inactive)").waitFor();
    const { knots } = await settled(opened);
    assert.equal(knots.length, 3);
    // The page leaves room below the HUD, which is as high as what it says: the highest knot is below it, and not far below.
    const hud = await opened.page.frames()[1]!.evaluate(() => {
      const bottom = document.getElementById("hud")!.getBoundingClientRect().bottom;
      return bottom - document.getElementById("canvas")!.getBoundingClientRect().top;
    });
    const highest = Math.min(...knots.map(({ y }) => y));
    assert.ok(highest >= hud && highest <= hud + 30, `the highest knot is at ${highest}px, the HUD ends at ${hud}px`);
  });

  test("the knots are on a layer of their own while the scene moves, and not once it is at rest, so that their text is drawn at the size it has", async (t) => {
    const opened = await openPage(started, t, {
      definitions: [
        definition(1, "guard", "access"),
        definition(2, "command", "handler"),
        definition(3, "expose", "endpoint", [1, 2]),
      ],
    });
    const willChange = () => nodes(opened).evaluateAll((all) => all.map((knot) => getComputedStyle(knot).willChange));
    await settled(opened);
    await knot(opened, "endpoint").click();
    await opened.studio.locator("#nodes.moving").waitFor({ state: "attached" });
    assert.ok((await willChange()).every((value) => value === "transform, opacity"));

    await sceneAtRest(opened.studio);
    const rest = await willChange();
    assert.ok(rest.length > 0);
    assert.deepEqual([...new Set(rest)], ["auto"]);
  });
});
