// @ts-expect-error The Blueprint scene uses JavaScript modules.
import { distanceFitting, fitBounds } from "../src/ui/blueprint/fit-math.js";
// @ts-expect-error The Blueprint scene uses JavaScript modules.
import { frameLook, frameRect } from "../src/ui/blueprint/scene/frame-rect.js";
// @ts-expect-error The Blueprint scene uses JavaScript modules.
import { bands, weight } from "../src/ui/blueprint/scene/grade.js";
// @ts-expect-error The Blueprint scene uses JavaScript modules.
import { countsOf, levelOf, windowLevel } from "../src/ui/blueprint/scene/levels.js";
// @ts-expect-error The Blueprint scene uses JavaScript modules.
import { projectLinks } from "../src/ui/blueprint/scene/links.js";
// @ts-expect-error The Blueprint scene uses JavaScript modules.
import { emphasisOf, look, peekLook } from "../src/ui/blueprint/scene/look.js";
// @ts-expect-error The Blueprint scene uses JavaScript modules.
import { behind, layersOf, widening } from "../src/ui/blueprint/scene/rule.js";
// @ts-expect-error The Blueprint scene uses JavaScript modules.
import { at, begin, duration, progress, retarget } from "../src/ui/blueprint/scene/transition.js";
// @ts-expect-error The Blueprint scene uses JavaScript modules.
import { S } from "../src/ui/blueprint/state.js";
import { childZ, layerGap, nearestDistance, tallestBox, viewFocal } from "../src/ui/knot-size.ts";
import { VIEW_MARGIN } from "../src/ui/view-margin.ts";
import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const front = { x: 0, y: 0, z: 0, d: 16.5 };
const origin = { x: 0, y: 0, lift: 0, level: 0 };
const equalWithin = (actual: number, expected: number) => assert.ok(Math.abs(actual - expected) < 1e-8);

test("the same pair rule builds two, three and four layers", () => {
  for (const counts of [
    [1, 6],
    [1, 6, 48],
    [1, 6, 48, 192],
  ]) {
    const layers = layersOf(counts);
    assert.equal(layers.length, counts.length);
    assert.deepEqual(layers[1], { level: 1, blur: 1, opacity: 0.46 });
    for (let i = 1; i < counts.length; i++) {
      const layer = layers[i],
        previous = layers[i - 1];
      assert.deepEqual(layer, behind(previous, counts[i]));
      assert.ok(layer.blur > previous.blur && layer.blur >= i && layer.blur < i + 1);
      assert.ok(layer.opacity < previous.opacity);
    }
  }
});

test("more children increase blur and decrease opacity", () => {
  let prior = behind(layersOf([1])[0], 12);
  for (const count of [48, 192, 1200]) {
    const next = behind(layersOf([1])[0], count);
    const crowd = 1 - Math.sqrt(12 / count);
    equalWithin(next.blur, 1 + crowd / 3);
    equalWithin(next.opacity, 0.46 * (1 - 0.5 * crowd));
    assert.ok(next.blur > prior.blur && next.opacity < prior.opacity);
    prior = next;
  }
});

test("the window follows facing knots and retains marks at its back", () => {
  const keys = ["0", "1", "2", "3", "4", "5", "6", "7"];
  let depth = 0;
  const slots = new Map<string, { level: number }>();
  keys.forEach((key, index) => {
    depth = levelOf(key, depth, keys[index - 1], new Set(["0"]), new Set());
    const level = windowLevel(depth, key === "6");
    if (level !== null) {
      slots.set(key, { level });
    }
  });
  assert.deepEqual(
    [...slots],
    [
      ["0", { level: 0 }],
      ["1", { level: 1 }],
      ["2", { level: 2 }],
      ["3", { level: 3 }],
      ["6", { level: 3 }],
    ],
  );
  assert.deepEqual(countsOf(slots), [1, 1, 1, 2]);
  depth = 0;
  const opened = new Set(keys);
  for (const [index, key] of keys.entries()) {
    depth = levelOf(key, depth, keys[index - 1], new Set(["7"]), opened);
    assert.equal(depth, key === "7" ? 0 : 1);
  }
});

test("the layers behind are centred on the front, and each is a little wider on the screen than the one in front of it", () => {
  const off = { x: 3, y: -2, z: 0, d: 16.5 };
  const layers = layersOf([1, 1, 1, 1]);
  // Where a slot that is laid at `dx` from the front is on the screen, as a share of where it is laid.
  const widened = (level: number, dx: number) => {
    const { p } = look({ x: off.x + dx, y: off.y + dx, lift: 0, level }, layers, off);
    assert.equal(p.z, -level * layerGap);
    const share = (axis: "x" | "y") => ((p[axis] - off[axis]) * off.d) / (off.d - p.z) / dx;
    equalWithin(share("x"), share("y"));
    return share("x");
  };
  let previous = 1;
  for (const level of [1, 2, 3]) {
    // A slot in the middle of the front is in the middle whatever its layer, and two slots on either side of it are as far from it.
    const { p } = look({ x: off.x, y: off.y, lift: 0, level }, layers, off);
    assert.deepEqual([p.x, p.y], [off.x, off.y]);
    equalWithin(widened(level, 2), widened(level, -2));
    // A layer further back is wider on the screen than the one in front of it, and a little: never twice as wide as it is laid.
    assert.ok(widened(level, 2) > previous && widened(level, 2) < 2, `level ${level}`);
    previous = widened(level, 2);
  }
});

test("a knot that is lifted out of its layer behind is on the screen as one lifted as much in the front, widened by its layer", () => {
  const layers = layersOf([1, 1, 1, 1]);
  // How far from the front a knot that is laid 2 from it is on the screen, in the units of the front.
  const onScreen = (level: number, lift: number) => {
    const { p } = look({ x: front.x + 2, y: front.y, lift, level }, layers, front);
    return ((p.x - front.x) * front.d) / (front.d + front.z - p.z);
  };
  for (const level of [1, 2, 3]) {
    for (const lift of [0, -9, 5]) {
      equalWithin(onScreen(level, lift) / onScreen(0, lift), 1 + widening * level);
    }
  }
  // A knot in the front is where it is laid, lifted or not: the camera is fitted to it there.
  equalWithin(look({ x: front.x + 2, y: front.y, lift: -9, level: 0 }, layers, front).p.x, front.x + 2);
});

test("review filters never change positions or forms", () => {
  const slot = { ...origin, x: 2, y: 4, level: 2 };
  const layers = layersOf([1, 6, 48, 192]);
  const plain = look(slot, layers, front);
  for (const visibility of ["all", "blur", "hide"]) {
    for (const status of [null, "ok", "modify", "remove"]) {
      const review = { visibility, planning: true, enabled: { ok: false, modify: true, remove: false } };
      const target = look(slot, layers, front, emphasisOf(status, review), status);
      assert.deepEqual(target.p, plain.p);
      assert.equal(target.form, plain.form);
      if (!status || status === "ok" || status === "remove") {
        assert.equal(target.opacity, 0);
      }
    }
  }
});

test("a link blends from a sharp endpoint to the blur of its farther endpoint", () => {
  const values = bands(0, 2.3) as { band: number; stops: [number, number][] }[];
  assert.deepEqual(
    values.map(({ band }) => band),
    [0, 1, 2, 3],
  );
  assert.deepEqual(
    values.map(({ stops }) => stops[0]![1]),
    [1, 0, 0, 0],
  );
  for (const [i, expected] of [0, 0, 0.7, 0.3].entries()) {
    equalWithin(values[i]!.stops.at(-1)![1], expected);
  }
  for (let i = 0; i <= 100; i++) {
    const blur = (2.3 * i) / 100;
    equalWithin(
      values.reduce((sum, { band }) => sum + weight(blur, band), 0),
      1,
    );
  }
  assert.equal(bands(2, 2).length, 1);
});

test("sampled frames move and blur continuously and an interruption starts at the displayed state", () => {
  const layers = layersOf([1, 6, 48, 192]);
  const from = look(origin, layers, front);
  const target = look({ ...origin, x: 4, level: 2 }, layers, front);
  const motion = begin(from, target);
  let previous = from;
  for (let i = 1; i <= 60; i++) {
    const current = at(motion, progress((duration * i) / 60, false));
    assert.ok(current.p.x > previous.p.x && current.p.z < previous.p.z && current.blur > previous.blur);
    assert.ok((current.p.x - previous.p.x) / target.p.x < 0.03);
    assert.ok((current.blur - previous.blur) / target.blur < 0.03);
    assert.ok(current.form < previous.form && current.opacity < previous.opacity);
    previous = current;
  }
  const now = at(motion, progress(294, false));
  assert.deepEqual(at(begin(now, target), 0), now);
  assert.deepEqual(at(motion, progress(0, true)), target);
  assert.deepEqual(at(begin(null, target), 0.5).p, target.p);
  assert.deepEqual(at(begin(from, null), 0.5).p, from.p);
});

test("hiding a member fades its contribution without changing the container bounds", () => {
  const rects = [
    { x: 0, y: 0, w: 10, h: 10, scale: 1 },
    { x: 30, y: 20, w: 10, h: 10, scale: 1 },
  ];
  const margins = { pad: 2, header: 2 };
  const items = [
    { opacity: 1, form: 1, blur: 0 },
    { opacity: 0.5, form: 1, blur: 0 },
  ];
  const bounds = frameRect(rects, margins);
  assert.equal(frameLook(items).opacity, 1);
  items[0]!.opacity = 0;
  assert.equal(frameLook(items).opacity, 0.5);
  assert.deepEqual(frameRect(rects, margins), bounds);
});

test("layout levels keep ancestors, siblings and bays behind the facing knots without inferring depth from lift", () => {
  const facing = new Set(["handler", "store"]),
    expanded = new Set(["endpoint", "handler"]);
  const levels = new Map<string, number>();
  for (const [key, parent] of [
    ["endpoint", null],
    ["access", "endpoint"],
    ["rule", "access"],
    ["handler", "endpoint"],
    ["store", "handler"],
    ["deep", "store"],
    ["listener", null],
    ["other handler", "listener"],
    ["bay", null],
    ["binding", "bay"],
  ] as const) {
    levels.set(key, levelOf(key, parent ? levels.get(parent) : 0, parent, facing, expanded));
  }
  assert.deepEqual([...levels.values()], [1, 1, 2, 0, 0, 1, 1, 2, 1, 2]);
  const layers = layersOf([2, 5, 3]);
  for (const lift of [0, -3.1, ...Array.from({ length: 6 }, (_, index) => childZ(index))]) {
    assert.ok(Math.abs(lift) < layerGap / 2);
    const at = look({ ...origin, x: 4, y: -5, lift }, layers, front);
    assert.deepEqual(at.p, { x: 4, y: -5, z: lift });
    assert.equal(at.form, 1);
    assert.equal(at.blur, 0);
  }
});

test("a layer is as much wider on the screen whatever the viewport and the depth that the fit gives, in portrait and landscape", () => {
  // For each layer, how much wider than in front each knot is on the screen, for every knot and every viewport.
  const widening = new Map<number, number[]>();
  for (const [width, height] of [
    [1600, 900],
    [900, 1600],
  ] as const) {
    Object.assign(S, { W: width, H: height, focal: height * viewFocal });
    const boxes = [-18, 18].flatMap((x) =>
      [-9, 9].map((y) => ({
        p: { x, y, z: 4 },
        width: tallestBox.width,
        worldWidth: tallestBox.worldWidth,
        l: tallestBox.width / 2 + 3,
        r: tallestBox.width / 2 + 3,
        t: tallestBox.height / 2 + 4,
        b: tallestBox.height / 2 + 4,
      })),
    );
    const view = { reserve: 0, margin: VIEW_MARGIN.side, top: 64, bottom: VIEW_MARGIN.bottom };
    const d = Math.max(nearestDistance, distanceFitting(boxes, 4, view));
    const { target } = fitBounds(boxes, 4, d, view);
    const front = { ...target, d };
    const layers = layersOf([1, 1, 1, 1]);
    for (const { p } of boxes) {
      for (let level = 1; level < 4; level++) {
        const back = look({ ...p, level, lift: 0 }, layers, front).p;
        const share = (axis: "x" | "y") =>
          ((back[axis] - front[axis]) * d) / (d + front.z - back.z) / (p[axis] - front[axis]);
        equalWithin(share("x"), share("y"));
        widening.set(level, [...(widening.get(level) ?? []), share("x")]);
      }
    }
  }
  let previous = 1;
  for (const [level, shares] of widening) {
    shares.forEach((share) => equalWithin(share, shares[0]!));
    assert.ok(shares[0]! > previous, `level ${level} is wider than the one in front of it`);
    previous = shares[0]!;
  }
});

test("review emphasis and peek preserve the laid point and only peek lifts a dot to knot form", () => {
  const enabled = { ok: true, modify: true, new: true, remove: false };
  const all = { visibility: "all", enabled };
  assert.equal(emphasisOf("new", null), "plain");
  assert.equal(emphasisOf(null, { ...all, visibility: "hide" }), "hidden");
  assert.equal(emphasisOf("remove", all), "hidden");
  assert.equal(emphasisOf(null, { ...all, visibility: "blur" }), "receded");

  const layers = layersOf([1, 1]);
  const receded = look(origin, layers, front, "receded");
  assert.ok(receded.blur > 0 && receded.opacity > 0 && receded.opacity < 1);
  assert.equal(receded.form, 1);
  assert.equal(receded.interactive, false);
  const slot = { ...origin, x: 2, level: 1 };
  const plan = look(slot, layers, front, emphasisOf("new", all), "new");
  assert.deepEqual(plan.p, look(slot, layers, front).p);
  assert.equal(plan.blur, layers[1].blur);
  assert.ok(plan.opacity >= 0.65);
  const peeked = peekLook(plan);
  assert.deepEqual(peeked.p, plan.p);
  assert.deepEqual([peeked.form, peeked.opacity, peeked.blur], [1, 1, 0]);
});

test("link strength follows current endpoint Looks and frame visibility follows current knot form", () => {
  const layers = layersOf([1, 1, 1]);
  const sharp = look(origin, layers, front);
  const back = look({ ...origin, x: 5, level: 2 }, layers, front);
  const hidden = look(origin, layers, front, "hidden");
  const link = { a: "a", b: "b", kind: "tree" };
  const records = new Map([["link", { edge: link, now: 1 }]]);
  const endpoints = (now: typeof sharp) =>
    new Map([
      ["a", { rect: { cx: 0, cy: 0, w: 10, h: 10 }, now: sharp }],
      ["b", { rect: { cx: 100, cy: 0, w: 10, h: 10 }, now }],
    ]);
  const frontLink = projectLinks(records, endpoints(sharp), new Map()).links[0];
  assert.deepEqual([frontLink.opacity, frontLink.fromBlur, frontLink.toBlur, frontLink.active], [0.67, 0, 0, 1]);
  const depth = projectLinks(records, endpoints(back), new Map()).links[0];
  assert.equal(frontLink.points[0].x, 5);
  assert.ok(depth.points[0].x > 0 && depth.points[0].x < frontLink.points[0].x);
  equalWithin(depth.opacity, 0.67 * back.opacity);
  assert.deepEqual([depth.fromBlur, depth.toBlur, depth.active], [0, 2, 0]);
  assert.equal(projectLinks(records, endpoints(hidden), new Map()).links.length, 0);
  assert.equal(frameLook([hidden, back]).opacity, 0);
  assert.equal(frameLook([hidden, back, sharp]).opacity, 1);
});

test("a line goes round the knots that lie between its ends, and is straight when none does, whatever its relation", () => {
  const sharp = look(origin, layersOf([1]), front);
  const back = look({ ...origin, level: 1 }, layersOf([1, 1]), front);
  const at = (cx: number, cy: number, now = sharp) => ({
    rect: { x: cx - 50, y: cy - 20, w: 100, h: 40, cx, cy, scale: 1 },
    now,
  });
  const pathOf = (edge: object, between: [string, ReturnType<typeof at>][], end = at(0, 400)) =>
    projectLinks(
      new Map([["link", { edge: { a: "open", b: "end", kind: "lens", lens: "flow", ...edge }, now: 1 }]]),
      new Map([["open", at(0, 0)], ["end", end], ...between]),
      new Map(),
    ).links[0].points as { x: number; y: number }[];
  for (const edge of [{ relation: "writers" }, { relation: "models" }, { lens: undefined, kind: "tree" }]) {
    assert.equal(pathOf(edge, []).length, 2, "nothing lies between");
    assert.equal(pathOf(edge, [["aside", at(200, 200)]]).length, 2, "a knot beside the line is not between");
    assert.equal(pathOf(edge, [["dot", at(0, 200, back)]]).length, 2, "a knot that recedes hides no line");
    const round = pathOf(edge, [["between", at(0, 200)]]);
    assert.equal(round.length, 4);
    assert.ok(round[1]!.x > 50 && round[1]!.x === round[2]!.x, "the line passes beside the knot");
  }
  assert.equal(pathOf({}, [["between", at(0, 200)]], at(0, 400, back)).length, 2, "a line that recedes is straight");
  // A line down leaves a knot where what it says ends, and one up at its top.
  const tall = at(0, 0);
  const long = { ...tall, rect: { ...tall.rect, foot: 45 } };
  const from = (end: ReturnType<typeof at>) =>
    projectLinks(
      new Map([["link", { edge: { a: "open", b: "end", kind: "lens", lens: "flow" }, now: 1 }]]),
      new Map([
        ["open", long],
        ["end", end],
      ]),
      new Map(),
    ).links[0].points[0].y;
  assert.equal(from(at(0, 400)), 45);
  assert.equal(from(at(0, -400)), -20);
  // Side by side is as one above the other.
  assert.equal(pathOf({}, [["below", at(200, 200)]], at(400, 0)).length, 2);
  const under = pathOf({}, [["between", at(200, 0)]], at(400, 0));
  assert.equal(under.length, 4);
  assert.ok(under[1]!.y > 20 && under[1]!.y === under[2]!.y, "the line passes below the knot");
});

test("entering and leaving appearances fade at their endpoints, and absent keys produce no record", () => {
  const target = look(origin, layersOf([1]), front);
  const enter = begin(null, target),
    leave = begin(target, null);
  for (const t of [0, 0.3, 1]) {
    assert.deepEqual(at(enter, t).p, target.p);
    assert.deepEqual(at(leave, t).p, target.p);
    equalWithin(at(enter, t).opacity, t);
    equalWithin(at(leave, t).opacity, 1 - t);
  }
  const hidden = look(origin, layersOf([1]), front, "hidden");
  const filtering = begin(target, hidden);
  assert.deepEqual(at(filtering, 0.3).p, target.p);
  assert.deepEqual(at(filtering, 1).p, target.p);
  assert.equal(at(filtering, 1).opacity, 0);
  const records = new Map();
  retarget(records, new Map(), () => assert.fail("no appearance to create"));
  assert.equal(records.size, 0);
});

test("deleted renderer paths and legacy scene state do not return", async () => {
  const dir = fileURLToPath(new URL("../src/ui/blueprint", import.meta.url));
  const forbidden =
    /\.(wanted|ghost)\b|\b(domMix|inFrontBand|frontBasis|fitZoomDistance|previewFitCache|endStrength|endActive|frameTransition|frameComposition|primarySlots)\b|current\.anchor/;
  const files = await readdir(dir, { recursive: true, withFileTypes: true });
  const hits: string[] = [];
  for (const entry of files.filter((entry) => entry.isFile() && entry.name.endsWith(".js"))) {
    const path = join(entry.parentPath, entry.name);
    const source = await readFile(path, "utf8");
    source.split("\n").forEach((line, i) => {
      if (forbidden.test(line)) {
        hits.push(`${path}:${i + 1}: ${line.trim()}`);
      }
    });
  }
  assert.deepEqual(hits, []);
});
