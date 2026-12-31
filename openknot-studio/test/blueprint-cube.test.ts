import { texts } from "../src/texts/index.ts";
// @ts-expect-error The Blueprint scene uses JavaScript modules.
import { spreadOf } from "../src/ui/blueprint/scene/rule.js";
import { bindingPixels, knotBox, layerGap, nearestDistance, viewFocal, wrapperPixels } from "../src/ui/knot-size.ts";
import { VIEW_MARGIN } from "../src/ui/view-margin.ts";
import { wired } from "./fixtures/blueprint-frames.ts";
import { definition, openPage, skip, startBrowser } from "./fixtures/blueprint-page.ts";
import { choosePick } from "./fixtures/blueprint-picker.ts";
import { sceneAtRest } from "./fixtures/blueprint-scene.ts";
import { chooseKnot } from "./fixtures/blueprint-search.ts";
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";

const load = (name: string): Promise<Record<string, unknown>> => import(`../src/ui/blueprint/${name}.js`);
const fitMath = (await load("fit-math")) as {
  distanceFitting: (knots: unknown[], z: number, view: unknown) => number;
};
const blueprintState = (await load("state")).S as { W: number; H: number; focal: number };
/** The slot of a knot in the layer `level` that the world says is laid at depth `z`: how far it is lifted out of its layer. */
const laidSlot = (level: number, z: number) => ({ level, lift: z + level * layerGap });

// A model that forty operations use, and an error that none of them raises.
const behaving = () => [
  definition(1, "model", "Role"),
  ...Array.from({ length: 40 }, (_, i) => ({
    ...definition(10 + i, "operation", `op${String(i).padStart(2, "0")}`),
    models: [{ name: "Role", id: 1 }],
  })),
  definition(60, "error", "Orphan"),
];

type Point = [number, number, number];
type Front = { x: number; y: number; z: number; d: number; reserve: number };
type World = {
  front: Front;
  knots: Record<string, Point>;
  labels: Point[];
  laid: Record<string, Point>;
  levels: Record<string, number>;
};
type MotionEntry = { from: Point; to: Point; fromOpacity: number; toOpacity: number };
type Motion = { knots: Record<string, MotionEntry>; labels: Record<string, MotionEntry> };

describe("One scene model: single front fit, in-place transitions, and depth recession", { skip }, () => {
  let started: Awaited<ReturnType<typeof startBrowser>>;
  before(async () => {
    started = await startBrowser();
  });
  after(() => started?.browser.close());

  const open = (t: Parameters<typeof openPage>[1], definitions: ReturnType<typeof wired>, height?: number) =>
    openPage(started, t, { definitions, ...(height ? { height } : {}) });
  type Opened = Awaited<ReturnType<typeof open>>;
  /** The knot that is named so, by the whole of its name. */
  const knot = ({ studio }: Opened, name: string) =>
    studio.locator(".node:not(.inactive)").filter({
      has: studio.locator(".node-name", { hasText: new RegExp(`^${name}$`) }),
    });

  /** Where the viewport and the active knots are on the screen, once the scene has come to rest. */
  async function measured({ studio }: Opened) {
    const read = () =>
      studio.locator("#canvas").evaluate((canvas) => {
        const own = canvas.getBoundingClientRect();
        const hud = document.getElementById("hud")!.getBoundingClientRect().bottom - own.top;
        const world = JSON.parse(canvas.dataset.world || "{}") as World;
        const knots = [...document.querySelectorAll<HTMLElement>(".node:not(.inactive)")]
          .filter((node) => Number(getComputedStyle(node).opacity) > 0.05)
          .map((node) => {
            const box = node.getBoundingClientRect();
            return {
              name: node.querySelector(".node-name")?.textContent ?? "",
              left: box.left - own.left,
              top: box.top - own.top,
              right: box.right - own.left,
              bottom: box.bottom - own.top,
            };
          });
        return {
          view: { x0: 0, y0: hud, x1: own.width, y1: own.height },
          front: world.front,
          knots,
        };
      });
    let last = JSON.stringify(await read());
    for (let stable = 0; stable < 4;) {
      await new Promise((resolve) => setTimeout(resolve, 250));
      const now = JSON.stringify(await read());
      stable = now === last ? stable + 1 : 0;
      last = now;
    }
    return JSON.parse(last) as Awaited<ReturnType<typeof read>>;
  }

  /** Every active knot that is shown fits inside the view rect below the HUD, and there are some. */
  async function covered(opened: Opened, minimum = 1) {
    const { view, knots } = await measured(opened);
    assert.ok(knots.length >= minimum, `${knots.length} knots`);
    const tolerance = 1.5;
    const outside = knots.filter(
      ({ left, top, right, bottom }) =>
        left < view.x0 - tolerance ||
        top < view.y0 - tolerance ||
        right > view.x1 + tolerance ||
        bottom > view.y1 + tolerance,
    );
    assert.deepEqual(
      outside.map(({ name }) => name),
      [],
    );
  }

  /** Measure the stage, HUD, and active knots (with unscaled DOM sizes and rendered sections) to check the generic fit. */
  async function measureFitInputs({ studio }: Opened) {
    return studio.locator("#canvas").evaluate(
      (canvas, margin) => {
        const stage = document.getElementById("stage")!;
        const own = canvas.getBoundingClientRect();
        const hudBottom = document.getElementById("hud")!.getBoundingClientRect().bottom;
        const viewTop = Math.ceil(hudBottom - stage.getBoundingClientRect().top) + margin.gap;
        const world = JSON.parse(canvas.dataset.world || "{}") as World;
        const nodes = [...document.querySelectorAll<HTMLElement>(".node:not(.inactive)")].map((el) => {
          const box = el.getBoundingClientRect();
          const sections = [...el.querySelectorAll<HTMLElement>(".knot-sections")]
            .filter((a) => a.offsetWidth > 0)
            .map((a) => ({ offsetLeft: a.offsetLeft, offsetHeight: a.offsetHeight }));
          return {
            key: el.dataset.key!,
            id: el.dataset.id!,
            name: el.querySelector(".node-name")?.textContent ?? "",
            offsetWidth: el.offsetWidth,
            offsetHeight: el.offsetHeight,
            scale: box.width / Math.max(1, el.offsetWidth),
            left: box.left - own.left,
            top: box.top - own.top,
            right: box.right - own.left,
            bottom: box.bottom - own.top,
            sections,
          };
        });
        return {
          W: stage.clientWidth,
          H: stage.clientHeight,
          viewTop,
          hud: hudBottom - own.top,
          zoom: document.getElementById("zoom")!.textContent!,
          world,
          nodes,
        };
      },
      { gap: VIEW_MARGIN.gap },
    );
  }

  /** The Behavior category opens on its Operations, and shows all of its knots when the picker says so. */
  const behavior = async (opened: Opened) => {
    await opened.studio.locator("#graph-view").selectOption("behavior");
    await opened.studio.locator("#headline").filter({ hasText: "Behavior · Operation" }).waitFor();
    await choosePick(opened.studio, "");
    await opened.studio
      .locator("#headline")
      .filter({ hasText: /^Behavior$/ })
      .waitFor();
  };
  const resize = ({ page }: Opened, height: number) =>
    page.evaluate((value) => void (document.querySelector("iframe")!.style.height = `${value}px`), height);

  const world = async (opened: Opened) => {
    await measured(opened);
    return opened.studio.locator("#canvas").evaluate((canvas) => JSON.parse(canvas.dataset.world || "{}") as World);
  };
  const readMotion = ({ studio }: Opened) =>
    studio.locator("#canvas").evaluate((canvas) => JSON.parse(canvas.dataset.motion || "{}") as Motion);

  test("the front fit follows the laid knots, and the layers behind are spread from it by their level", async (t) => {
    const frontOf = async (definitions: ReturnType<typeof wired>) => {
      const opened = await open(t, definitions);
      await knot(opened, "endpoint").click();
      await opened.studio
        .locator("#headline")
        .filter({ hasText: /^endpoint$/ })
        .waitFor();
      await measured(opened);
      return { world: await world(opened) };
    };
    const front = [
      definition(20, "writer", "store"),
      definition(2, "command", "handler", [20]),
      definition(3, "expose", "endpoint", [2]),
    ];
    const behind = [
      definition(40, "reader", "deep"),
      { ...front[0]!, dependencies: [{ name: "requires", id: 40, optional: false }] },
      ...front.slice(1),
      definition(4, "listener", "onEvent", [2]),
      definition(5, "listener", "onOther", [2]),
    ];
    const bare = await frontOf(front);
    const layered = await frontOf(behind);
    const relativeFit = ({ front, laid }: World) => [
      front.x - laid.n3![0],
      front.y - laid.n3![1],
      front.z - laid.n3![2],
      front.d,
    ];
    relativeFit(bare.world).forEach((value, i) => {
      assert.ok(Math.abs(value - relativeFit(layered.world)[i]!) < 0.05, "fit follows the laid endpoint");
    });
    const { front: fit, knots, laid, levels } = layered.world;
    assert.ok(
      Object.values(levels).some((level) => level > 0),
      "there are knots behind",
    );
    for (const [key, [x, y, z]] of Object.entries(laid)) {
      const spread = spreadOf(laidSlot(levels[key]!, z!), fit.d);
      assert.ok(Math.abs(knots[key]![0]! - (fit.x + (x! - fit.x) * spread)) < 0.1, key + " x");
      assert.ok(Math.abs(knots[key]![1]! - (fit.y + (y! - fit.y) * spread)) < 0.1, key + " y");
    }
  });

  test("in the Application, the knots behind are centred on the knots in front, and only as much wider as their layer spreads", async (t) => {
    // Exposures that run one command, which writes to a store and which listeners hear: the command, its store and its listeners
    // are behind the exposures, laid among them.
    const opened = await open(t, [
      definition(20, "writer", "store"),
      definition(2, "command", "handler", [20]),
      definition(4, "listener", "onEvent", [2]),
      definition(5, "listener", "onOther", [2]),
      ...Array.from({ length: 6 }, (_, i) => definition(30 + i, "expose", `route${i}`, [2])),
    ]);
    await measured(opened);
    const { front, knots, laid, levels } = await world(opened);
    // How far from the middle of the front each knot is on the page, in the units of the front.
    const offset = (key: string) => {
      const [x, , z] = knots[key]!;
      return ((x! - front.x) * front.d) / (front.d + front.z - z!);
    };
    const keys = Object.keys(knots);
    const reach = Math.max(...keys.filter((key) => levels[key] === 0).map((key) => Math.abs(offset(key))));
    const behind = keys.filter((key) => levels[key]! > 0);
    assert.ok(behind.length > 0, "there are knots behind");
    for (const key of behind) {
      // A knot behind is as much wider on the page than where it is laid as its layer spreads, at the depth that it is at.
      const [, , z] = knots[key]!;
      const widened = (spreadOf(laidSlot(levels[key]!, laid[key]![2]!), front.d) * front.d) / (front.d + front.z - z!);
      assert.ok(
        Math.abs(offset(key)) <= reach * widened + 1e-6,
        `${key} is within the knots in front, widened by its layer`,
      );
    }
  });

  test("the label of the Units of Work of the overview stays over them when the camera turns", async (t) => {
    const opened = await open(t, [
      ...wired().filter(({ id }) => id !== 1),
      definition(1, "command", "handler", [6, 7, 8]),
      definition(6, "unit-of-work", "firstUow"),
      definition(7, "unit-of-work", "secondUow"),
      definition(8, "unit-of-work", "thirdUow"),
    ]);
    await opened.page.setViewportSize({ width: 700, height: 1200 });
    await resize(opened, 1100);
    await knot(opened, "endpoint").waitFor();
    await sceneAtRest(opened.studio);
    const label = opened.studio
      .locator(".floating-label")
      .filter({ hasText: texts.blueprint.plural["unit-of-work"]!.toUpperCase() });
    const centre = async (of: typeof label) => {
      const box = await of.boundingBox();
      return box!.x + box!.width / 2;
    };
    // The label is over the middle of the row, which is where the second of the three is.
    const centres = async () => ({
      label: await centre(label),
      knot: await centre(knot(opened, "secondUow")),
    });
    const before = await centres();
    const stage = (await opened.studio.locator("#stage").boundingBox())!;
    // The camera is turned by a drag with Shift held.
    await opened.page.mouse.move(stage.x + 24, stage.y + stage.height - 24);
    await opened.page.keyboard.down("Shift");
    await opened.page.mouse.down();
    await opened.page.mouse.move(stage.x + 324, stage.y + stage.height - 24, { steps: 12 });
    await opened.page.mouse.up();
    await opened.page.keyboard.up("Shift");
    await sceneAtRest(opened.studio);
    const after = await centres();
    assert.ok(Math.abs(after.knot - before.knot) > 2, "the knot moved as the camera turned");
    assert.ok(
      Math.abs(after.label - after.knot - (before.label - before.knot)) < 1,
      `the label moved with its knot: ${JSON.stringify({ before, after })}`,
    );
  });

  test("the overview front frame does not grow with the bays or bay labels behind it", async (t) => {
    const frontOf = async (definitions: ReturnType<typeof wired>) => {
      const opened = await open(t, definitions);
      await knot(opened, "endpoint").waitFor();
      return (await measured(opened)).front;
    };
    const without = wired().filter(({ kind }) => kind !== "plug");
    const bare = await frontOf(without);
    const bays = await frontOf(wired());
    for (const axis of ["x", "y", "z", "d"] as const) {
      assert.ok(Math.abs(bare[axis] - bays[axis]) < 0.05, `${axis}: ${bare[axis]} and ${bays[axis]}`);
    }
  });

  test("where the elements of a view lie is of the view, and not of the views that were shown before it", async (t) => {
    const flow = async (opened: Opened) => {
      await opened.studio.locator("#graph-view").selectOption("flow");
      await opened.studio
        .locator("#headline")
        .filter({ hasText: /^Flow · Exposure$/ })
        .waitFor();
    };
    const direct = await open(t, wired());
    await flow(direct);
    const reached = await world(direct);
    assert.ok(Object.keys(reached.knots).length > 0, "the view has knots");

    // The Application is gone through first: a root is opened, and what it laid out is left behind.
    const after = await open(t, wired());
    await knot(after, "endpoint").click();
    await after.studio
      .locator("#headline")
      .filter({ hasText: /^endpoint$/ })
      .waitFor();
    await flow(after);
    assert.deepEqual(await world(after), reached);
  });

  test("the overview bay label lands where the spread equation puts it, using the real camera fit", async (t) => {
    // 14 exposures plus an input plug: paged column where the real camera fit distance exceeds baseDist.
    const exposures = Array.from({ length: 14 }, (_, i) =>
      definition(10 + i, "expose", `route${String(i).padStart(2, "0")}`),
    );
    const opened = await open(t, [...exposures, { ...definition(99, "plug", "gateway"), references: [10] }], 600);
    await knot(opened, "route00").waitFor();
    const settledWorld = await world(opened);
    const { front, knots, laid } = settledWorld;
    assert.ok(front.d > 24, `real camera fit distance ${front.d} exceeds baseDist`);
    const [bx, by, bz] = knots.n99!,
      [laidX, laidY, laidZ] = laid.n99!;
    assert.equal(bz, laidZ);
    const expectedScale = spreadOf(laidSlot(1, laidZ!), front.d);
    assert.ok(Math.abs(bx - (front.x + (laidX - front.x) * expectedScale)) < 0.02, "bay spread uses real front.d");
    assert.ok(Math.abs(by - (front.y + (laidY - front.y) * expectedScale)) < 0.02, "bay spread y uses real front.d");

    // The bay label is one layer behind: on the page it is where it is laid, from the front, widened as that layer is, ± 1.5px.
    const onScreen = (expectedScale * front.d) / (front.d + layerGap);
    const labelCheck = await opened.studio.locator("#canvas").evaluate(
      (canvas, params) => {
        const own = canvas.getBoundingClientRect();
        const label = [...document.querySelectorAll<HTMLElement>(".floating-label")].find((el) =>
          el.textContent?.includes("INPUT PLUGS"),
        );
        if (!label) {
          return null;
        }
        const box = label.getBoundingClientRect();
        const style = getComputedStyle(label);
        const focal = own.height * params.viewFocal;
        return {
          actualX: box.left + box.width / 2 - own.left,
          actualY: box.top + box.height / 2 - own.top,
          expectedX: own.width / 2 + ((params.laidX - params.front.x) * focal * params.onScreen) / params.front.d,
          expectedY: own.height / 2 - ((4.45 - params.front.y) * focal * params.onScreen) / params.front.d,
          filter: style.filter,
          opacity: Number(style.opacity),
        };
      },
      { laidX, front, viewFocal, onScreen },
    );
    assert.ok(labelCheck, "INPUT PLUGS bay label is rendered");
    assert.ok(
      Math.abs(labelCheck.actualX - labelCheck.expectedX) < 1.5,
      `bay label x: actual ${labelCheck.actualX}, expected ${labelCheck.expectedX}`,
    );
    assert.ok(
      Math.abs(labelCheck.actualY - labelCheck.expectedY) < 1.5,
      `bay label y: actual ${labelCheck.actualY}, expected ${labelCheck.expectedY}`,
    );
    assert.match(labelCheck.filter, /blur\(/, "bay label blurs with its depth layer");
    assert.ok(
      labelCheck.opacity < 0.8 && labelCheck.opacity > 0.1,
      `bay label fades with depth: ${labelCheck.opacity}`,
    );
  });

  test("Application ↔ Flow: non-members are not spread and the bay fades in place without moving", async (t) => {
    const opened = await open(t, wired());
    await knot(opened, "endpoint").waitFor();
    const before = await world(opened);
    // Hidden views' knots are not members of Application and are never presented or spread.
    assert.deepEqual(
      Object.keys(before.knots).filter((key) => key.startsWith("@")),
      [],
      "no knot of a hidden view has a target in Application overview",
    );
    assert.ok("n5" in before.knots, "bay n5 is a member of Application");

    await opened.studio.locator("#graph-view").selectOption("flow");
    await opened.studio
      .locator("#headline")
      .filter({ hasText: /^Flow · Exposure$/ })
      .waitFor();
    // Capture the transition immediately: every leaving Application knot (including bay n5), leaving label (including bay label),
    // and entering Flow knot/label has from === to.
    const toFlowMotion = await readMotion(opened);
    assert.ok("n5" in toFlowMotion.knots, "bay n5 participates in the leave transition");
    assert.deepEqual(toFlowMotion.knots.n5!.from, before.knots.n5, "bay n5 leaves from its Application position");
    assert.deepEqual(toFlowMotion.knots.n5!.to, toFlowMotion.knots.n5!.from, "bay n5 does not glide while fading out");
    assert.equal(toFlowMotion.knots.n5!.toOpacity, 0);
    for (const [key, entry] of Object.entries(toFlowMotion.knots)) {
      assert.deepEqual(entry.from, entry.to, `knot ${key} fades in place during Application → Flow`);
    }
    assert.ok("architecture:INPUT PLUGS" in toFlowMotion.labels, "bay label participates in the leave transition");
    assert.equal(toFlowMotion.labels["architecture:INPUT PLUGS"]!.toOpacity, 0);
    for (const [id, entry] of Object.entries(toFlowMotion.labels)) {
      assert.deepEqual(entry.from, entry.to, `label ${id} fades in place during Application → Flow`);
    }

    const inFlow = await world(opened);
    assert.deepEqual(
      Object.keys(inFlow.knots).filter((key) => !key.startsWith("@flow:expose/")),
      [],
      "only Flow members exist in Flow world",
    );

    await opened.studio.locator("#graph-view").selectOption("application");
    await knot(opened, "endpoint").waitFor();
    const toAppMotion = await readMotion(opened);
    assert.ok("n5" in toAppMotion.knots, "bay n5 participates in the return transition");
    assert.deepEqual(
      toAppMotion.knots.n5!.from,
      toAppMotion.knots.n5!.to,
      "bay n5 fades back in place without gliding",
    );
    assert.deepEqual(toAppMotion.knots.n5!.to, before.knots.n5, "bay n5 returns to its exact Application position");
    assert.ok("architecture:INPUT PLUGS" in toAppMotion.labels, "bay label participates in the return transition");
    for (const [id, entry] of Object.entries(toAppMotion.labels)) {
      assert.deepEqual(entry.from, entry.to, `label ${id} fades in place during Flow → Application`);
    }
    const returned = await world(opened);
    assert.deepEqual(returned.knots, before.knots, "all Application targets match on return");
  });

  test("zoom moves the cards in front while the buttons behind them stay untouched", async (t) => {
    const opened = await open(t, wired());
    await sceneAtRest(opened.studio);
    const result = await opened.studio.locator("#nodes").evaluate(async (layer) => {
      const back = layer.querySelector<HTMLElement>('.node[data-key="n3/n2"]')!;
      const front = layer.querySelector<HTMLElement>('.node[data-key="n3"]')!;
      const before = front.style.transform;
      let changes = 0;
      const observer = new MutationObserver((records) => {
        changes += records.length;
      });
      observer.observe(back, { attributes: true, childList: true, subtree: true });
      document.getElementById("plus")!.click();
      while (layer.classList.contains("moving")) {
        await new Promise(requestAnimationFrame);
      }
      observer.disconnect();
      return {
        moved: front.style.transform !== before,
        changes,
        hidden: back.inert && back.style.visibility === "hidden",
      };
    });
    assert.deepEqual(result, { moved: true, changes: 0, hidden: true });
    await knot(opened, "endpoint").click();
    await sceneAtRest(opened.studio);
    assert.ok(await knot(opened, "access").isVisible());
  });

  test("opening a handler keeps its receded appearances in the DOM, hidden and inert", async (t) => {
    const opened = await open(t, wired());
    await knot(opened, "endpoint").click();
    await knot(opened, "handler").click();
    await opened.studio
      .locator("#headline")
      .filter({ hasText: /^handler$/ })
      .waitFor();
    const { knots, laid, levels } = await world(opened);

    assert.deepEqual(knots["n3/n1"], laid["n3/n1"], "open handler is unspread");
    assert.equal(await opened.studio.locator('.node:not(.inactive)[data-key="n3/n1"]').count(), 1);
    for (const key of ["n3", "n3/n2"]) {
      assert.equal(levels[key], 1, key + " is one layer back");
      const node = opened.studio.locator(`.node[data-key="${key}"]`);
      assert.equal(await node.count(), 1);
      assert.deepEqual(
        await node.evaluate((el: HTMLElement) => ({
          inert: el.inert,
          visibility: getComputedStyle(el).visibility,
        })),
        { inert: true, visibility: "hidden" },
      );
    }
  });

  test("implementation view (paired exposure and multi-binding plug) uses the generic fit and keeps every knot and frame inside the viewport", async (t) => {
    const plain = knotBox(false);
    type NodeMeasure = Awaited<ReturnType<typeof measureFitInputs>>["nodes"][number];
    const padBox = (node: NodeMeasure, laid: Point, padding: { l: number; r: number; t: number; b: number }) => {
      let l = plain.width / 2 + 3,
        r = plain.width / 2 + 3,
        t = node.offsetHeight / 2 + 4,
        b = node.offsetHeight / 2 + 4;
      for (const a of node.sections) {
        l = Math.max(l, plain.width / 2 - a.offsetLeft + 4);
        t = Math.max(t, a.offsetHeight / 2 + 8);
        b = Math.max(b, a.offsetHeight / 2 + 8);
      }
      return {
        key: node.key,
        p: { x: laid[0], y: laid[1], z: laid[2] },
        width: plain.width,
        worldWidth: plain.worldWidth,
        l: l + padding.l,
        r: r + padding.r,
        t: t + padding.t,
        b: b + padding.b,
      };
    };

    // Case 1: paired input plug (`adapter`) bound to exposure `endpoint` (with guard `access` and command `handler`).
    const paired = await open(t, wired(), 600);
    await knot(paired, "endpoint").locator(".plug-link").click();
    await paired.studio
      .locator("#headline")
      .filter({ hasText: /^adapter$/ })
      .waitFor();
    await measured(paired);
    const pairedInputs = await measureFitInputs(paired);
    assert.equal(pairedInputs.zoom, "100%");
    assert.equal(pairedInputs.nodes.length, 5, "plug, binding unit, exposure, guard, and handler are all in front");

    const pairedPads = (key: string) => {
      if (key === "n5") {
        return {
          l: bindingPixels.outer.pad,
          r: bindingPixels.outer.pad,
          t: bindingPixels.outer.pad + bindingPixels.outer.header,
          b: bindingPixels.outer.pad,
        };
      }
      if (key.startsWith("n5/")) {
        return {
          l: bindingPixels.inner.pad + bindingPixels.outer.pad,
          r: bindingPixels.inner.pad + bindingPixels.outer.pad,
          t: bindingPixels.inner.pad + bindingPixels.inner.header + bindingPixels.outer.pad,
          b: bindingPixels.inner.pad + bindingPixels.outer.pad,
        };
      }
      return {
        l: wrapperPixels.pad,
        r: wrapperPixels.pad,
        t: wrapperPixels.pad + (key === "n3" ? wrapperPixels.header : 0),
        b: wrapperPixels.pad,
      };
    };
    for (const node of pairedInputs.nodes) {
      const p = pairedPads(node.key);
      assert.ok(node.left - p.l * node.scale >= -1.5, `${node.name} left frame fits`);
      assert.ok(node.right + p.r * node.scale <= pairedInputs.W + 1.5, `${node.name} right frame fits`);
      assert.ok(node.top - p.t * node.scale >= pairedInputs.hud - 1.5, `${node.name} top frame fits below HUD`);
      assert.ok(node.bottom + p.b * node.scale <= pairedInputs.H + 1.5, `${node.name} bottom frame fits`);
    }
    blueprintState.W = pairedInputs.W;
    blueprintState.H = pairedInputs.H;
    blueprintState.focal = pairedInputs.H * viewFocal;
    const pairedFocusDist = Math.max(
      nearestDistance,
      (nearestDistance * 1.48) / (pairedInputs.W / Math.max(pairedInputs.H, 1)),
    );
    const pairedBoxes = pairedInputs.nodes.map((node) =>
      padBox(node, pairedInputs.world.laid[node.key]!, pairedPads(node.key)),
    );
    const expectedPairedD = Math.max(
      pairedFocusDist,
      fitMath.distanceFitting(pairedBoxes, pairedInputs.world.front.z, {
        reserve: 0,
        margin: VIEW_MARGIN.side,
        top: pairedInputs.viewTop,
        bottom: VIEW_MARGIN.bottom,
      }),
    );
    assert.ok(
      Math.abs(pairedInputs.world.front.d - expectedPairedD) < 0.05,
      `paired implementation front.d ${pairedInputs.world.front.d} equals generic fit ${expectedPairedD}`,
    );

    // Case 2: multi-binding output plug (`writers` implementing 6 writers) where generic fit strictly exceeds focusDist.
    const multi = await open(
      t,
      [
        ...Array.from({ length: 6 }, (_, i) => definition(10 + i, "writer", `store${i}`)),
        definition(1, "command", "save", [10, 11, 12, 13, 14, 15]),
        { ...definition(50, "plug", "writers"), references: [10, 11, 12, 13, 14, 15] },
      ],
      600,
    );
    await chooseKnot(multi.studio, "writers");
    await multi.studio
      .locator("#headline")
      .filter({ hasText: /^writers$/ })
      .waitFor();
    await measured(multi);
    const multiInputs = await measureFitInputs(multi);
    assert.equal(multiInputs.zoom, "100%");
    assert.equal(multiInputs.nodes.length, 13, "plug, 6 binding units, and 6 writer ports are all in front");

    const multiPads = (key: string) =>
      key === "n50"
        ? {
            l: bindingPixels.outer.pad,
            r: bindingPixels.outer.pad,
            t: bindingPixels.outer.pad + bindingPixels.outer.header,
            b: bindingPixels.outer.pad,
          }
        : {
            l: bindingPixels.inner.pad + bindingPixels.outer.pad,
            r: bindingPixels.inner.pad + bindingPixels.outer.pad,
            t: bindingPixels.inner.pad + bindingPixels.inner.header + bindingPixels.outer.pad,
            b: bindingPixels.inner.pad + bindingPixels.outer.pad,
          };
    for (const node of multiInputs.nodes) {
      const p = multiPads(node.key);
      assert.ok(node.left - p.l * node.scale >= -1.5, `${node.name} left frame fits`);
      assert.ok(node.right + p.r * node.scale <= multiInputs.W + 1.5, `${node.name} right frame fits`);
      assert.ok(node.top - p.t * node.scale >= multiInputs.hud - 1.5, `${node.name} top frame fits below HUD`);
      assert.ok(node.bottom + p.b * node.scale <= multiInputs.H + 1.5, `${node.name} bottom frame fits`);
    }
    blueprintState.W = multiInputs.W;
    blueprintState.H = multiInputs.H;
    blueprintState.focal = multiInputs.H * viewFocal;
    const multiFocusDist = Math.max(
      nearestDistance,
      (nearestDistance * 1.48) / (multiInputs.W / Math.max(multiInputs.H, 1)),
    );
    const multiBoxes = multiInputs.nodes.map((node) =>
      padBox(node, multiInputs.world.laid[node.key]!, multiPads(node.key)),
    );
    const genericMultiD = fitMath.distanceFitting(multiBoxes, multiInputs.world.front.z, {
      reserve: 0,
      margin: VIEW_MARGIN.side,
      top: multiInputs.viewTop,
      bottom: VIEW_MARGIN.bottom,
    });
    assert.ok(genericMultiD > multiFocusDist, `generic fit ${genericMultiD} exceeds focusDist ${multiFocusDist}`);
    assert.ok(
      Math.abs(multiInputs.world.front.d - genericMultiD) < 0.05,
      `multi-binding implementation front.d ${multiInputs.world.front.d} equals generic fit ${genericMultiD}`,
    );
  });

  test("the default category: the overview, with its plugs in their bays, and an open knot", async (t) => {
    const opened = await open(t, wired());
    await knot(opened, "endpoint").waitFor();
    await covered(opened, 2);
    await knot(opened, "endpoint").click();
    await opened.studio
      .locator("#headline")
      .filter({ hasText: /^endpoint$/ })
      .waitFor();
    await covered(opened, 2);
  });

  test("the Behavior category: its roots, the operations of an open model, a page at a time", async (t) => {
    const opened = await open(t, behaving());
    await behavior(opened);
    await covered(opened, 2);
    await choosePick(opened.studio, "operation");
    await opened.studio.locator("#group-by-model").check();
    await knot(opened, "Role").click();
    await opened.studio
      .locator("#headline")
      .filter({ hasText: /^Role$/ })
      .waitFor();
    const pager = opened.studio.locator(".frame-pager");
    await pager.waitFor();
    await covered(opened);
    while (await pager.locator("button").last().isEnabled()) {
      await pager.locator("button").last().click();
    }
    await knot(opened, "op39").waitFor();
    await covered(opened);
  });

  test("Flow opens on Exposures and shows a page of them at a time", async (t) => {
    const exposures = Array.from({ length: 40 }, (_, i) =>
      definition(i + 1, "expose", `route${String(i).padStart(2, "0")}`),
    );
    const opened = await open(t, [
      ...exposures,
      definition(900, "listener", "onOne"),
      definition(901, "listener", "onTwo"),
    ]);
    await opened.studio.locator("#graph-view").selectOption("flow");
    await opened.studio
      .locator("#headline")
      .filter({ hasText: /^Flow · Exposure$/ })
      .waitFor();
    // The pager of the frame of the Application fades out while that of Flow fades in: one is left at rest.
    await sceneAtRest(opened.studio);
    const pager = opened.studio.locator(".frame-pager");
    await pager.waitFor();
    assert.equal(await knot(opened, "onOne").count(), 0);
    await covered(opened);
    await pager.locator("button").last().click();
    await knot(opened, "route12").waitFor();
    await covered(opened);
  });

  test("after a layout change: another kind, a frame of another height, and the graph read again", async (t) => {
    const opened = await open(t, behaving());
    await behavior(opened);
    await covered(opened, 2);
    await resize(opened, 1400);
    await covered(opened, 2);
    await choosePick(opened.studio, "operation");
    await opened.studio.locator("#headline").filter({ hasText: "Behavior · Operation" }).waitFor();
    await covered(opened, 1);
    await resize(opened, 600);
    await covered(opened, 1);
    await opened.studio.locator("#refresh").click();
    await opened.studio.locator('#stage[aria-busy="false"]').waitFor();
    await covered(opened, 1);
  });
});
