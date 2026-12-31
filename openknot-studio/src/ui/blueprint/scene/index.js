import { knotBox, knotScale, viewFocal } from "../../knot-size.ts";
import { drawDetailsLink, layoutFocusDetails } from "../details.js";
import { canvas, ctx, labelLayer, nodeLayer, reduced, stage } from "../dom.js";
import { toldAt } from "../flow.js";
import { drawFramePagers } from "../frame-pager.js";
import { openLayoutOf } from "../groups.js";
import { updateHUD } from "../hud.js";
import { makeKnot } from "../knots.js";
import { V, add, clamp, mul } from "../math.js";
import { hierarchy } from "../model.js";
import { keepNarration, placeNarration } from "../narration.js";
import { regroup } from "../regroup.js";
import { marking, reviewLine, reviewStatus } from "../review-status.js";
import { reviewState } from "../review.js";
import { refreshSearch } from "../search.js";
import { settleSource, syncSourcePreview } from "../source.js";
import { S } from "../state.js";
import { measureViewTop } from "../view-margin.js";
import { aim, axesOf, cameraAt, projectFrom } from "./camera.js";
import { paintDepth } from "./dots.js";
import { paintFrames, projectFrames } from "./frames.js";
import { fitBlock, fitFront } from "./front.js";
import { describeView, layoutScene } from "./layout.js";
import { paintForegroundLinks, projectLinks } from "./links.js";
import { emphasisIn, emphasisOf, look, peekLook } from "./look.js";
import { linkEndpoints, mountLabel, paintKnot, paintLabel, updateKnot } from "./mount.js";
import { knotAt, mountPeek } from "./peek.js";
import { snapshots } from "./publish.js";
import { layersOf } from "./rule.js";
import { at, presenceAt, progress, retarget, retargetFrames, retire, settleFrames } from "./transition.js";

const knots = new Map(),
  labels = new Map(),
  links = new Map(),
  blocks = new Map();
const [relationships, bindings] = document.querySelectorAll(".legend .sample");
let layout, fit, frameRequest, peek;
/** The camera that the user has not moved: on what fits, at the fitted distance. */
export const fitted = () => ({ zoom: 1, offset: V(0, 0, 0) });
let camera = aim({ x: 0, y: 0, z: 0, d: 24, reserve: 0 }, fitted());
let frames = [];
let frameFit;
let transition = null;

function setTransition(next) {
  transition = next;
  nodeLayer.classList.toggle("moving", next !== null);
}

export function resetScene() {
  knots.clear();
  labels.clear();
  links.clear();
  relationships.hidden = bindings.hidden = true;
  blocks.clear();
  layout = fit = frameFit = peek = null;
  setTransition(null);
  frames = [];
  nodeLayer.replaceChildren();
  labelLayer.replaceChildren();
}

/**
 * The knot that the scene draws of one of the knots `ids`, and its element: the one at `previousKey` when that is still drawn, else
 * the first in the scene's order. A knot is drawn when it has a place and is to be seen where it is going to: what is leaving, what
 * is only a depth of another view and what the filter hides are not. It is told by where the knots are going, as an element that has
 * just come is hidden and inert until the transition has brought it.
 */
export function drawnKnot(ids, previousKey) {
  const drawn = [...knots.values()].filter(({ id, slot, to }) => ids.includes(id) && slot && to.form * to.opacity > 0);
  const knot = drawn.find(({ key }) => key === previousKey) ?? drawn[0];
  return knot && { id: knot.id, el: knot.el };
}

export const drawnFrames = () => frames;
export const focusedBlock = () => layout?.frames.find(({ key, pages }) => pages > 1 && key === S.focusedFrame?.key);

function setFrameFit() {
  const block = focusedBlock();
  frameFit = block ? fitBlock(block, fit.boxes, fit.front) : null;
  if (!block) {
    S.focusedFrame = null;
  }
}

function targetCamera(turn = camera) {
  return aim(frameFit ?? fit.front, S.view, turn);
}

let narrationPending = false;

/**
 * Every change of what the scene draws (a graph that is read, a view, a filter, a list, a page, the preview, the size of the stage,
 * a peek) comes to `retargetLooks`, which may be run again by the same update, as the graph is laid out more than once while it is
 * read. The panel of a narration is kept once, when the update is over, against what it came to.
 */
function keepNarrationAfter() {
  if (!narrationPending) {
    narrationPending = true;
    queueMicrotask(() => {
      narrationPending = false;
      keepNarration();
    });
  }
}

function retargetLooks() {
  const review = reviewState();
  const front = fit.front;
  const layers = layersOf(layout.counts);
  const targets = new Map();
  for (const [key, slot] of layout.slots) {
    const { id } = hierarchy.get(key);
    const status = reviewStatus(id);
    const told = S.narration ? toldAt(S.narration, id) : [];
    const emphasis = S.narration ? emphasisIn(S.narration, told) : emphasisOf(status, review);
    const base = look(slot, layers, front, emphasis, status, reviewLine(id, key));
    targets.set(key, { slot, told, look: key === peek && base.opacity > 0 ? peekLook(base) : base });
  }
  retarget(knots, targets, (key) => {
    const { id } = hierarchy.get(key);
    return { key, id, el: makeKnot(id, key), rect: null };
  });
  for (const knot of knots.values()) {
    updateKnot(knot);
  }
  const descriptions = new Map(layout.labels.map((info) => [info.id, info]));
  const labelTargets = new Map(layout.labels.map(({ id, slot }) => [id, { slot, look: look(slot, layers, front) }]));
  retarget(labels, labelTargets, (key) => mountLabel(descriptions.get(key)));
  for (const [key, info] of descriptions) {
    labels.get(key).info = info;
  }
  keepNarrationAfter();
}

function retargetLinks() {
  for (const key of layout.links.keys()) {
    if (!links.has(key)) {
      links.set(key, { now: 0 });
    }
  }
  for (const [key, record] of links) {
    const edge = layout.links.get(key);
    Object.assign(record, { edge: edge ?? record.edge, from: record.now, to: Number(!!edge) });
  }
}

function retargetBlocks() {
  retargetFrames(blocks, new Map(layout.frames.map((spec) => [spec.key, spec])));
}

function start(goal = transition?.goal ?? camera) {
  setTransition({ time: performance.now(), from: camera, goal });
  snapshots?.motion(knots, labels);
  if (reduced) {
    renderFrame(transition.time);
  } else {
    requestDraw();
  }
}

function setPeek(key) {
  if (key === peek || !layout) {
    return;
  }
  peek = key;
  retargetLooks();
  retargetLinks();
  retargetBlocks();
  start();
}

export function mountScene() {
  mountPeek(knots, setPeek, () => peek);
}

/** The knot of the background that is at a point of the stage, by its key. */
export const knotBehind = (point) => knotAt(point, knots, peek)?.key;

export function applyFilter() {
  if (!layout) {
    return;
  }
  peek = null;
  retargetLooks();
  retargetLinks();
  retargetBlocks();
  refreshSearch();
  start();
}

export function applyScene({ preserveCamera = false, turn, view = describeView() } = {}) {
  settleSource();
  peek = null;
  document.body.classList.toggle("review-has-plan", marking());
  layout = layoutScene(view);
  S.openSignature = openLayoutOf();
  if (!focusedBlock()) {
    clearFrameFocus();
  }
  updateHUD();
  measureViewTop();
  reframe({ preserveCamera, turn: turn ?? (preserveCamera ? cameraTurn() : {}) });
  refreshSearch();
}

export function reframe({ preserveCamera = false, turn = cameraTurn() } = {}) {
  if (!layout) {
    return;
  }
  if (!preserveCamera) {
    S.view = fitted();
  }
  const entering = !fit;
  fit = fitFront(layout);
  setFrameFit();
  retargetLooks();
  retargetLinks();
  retargetBlocks();
  snapshots?.layout(fit.front, knots, labels);
  syncSourcePreview();
  layoutFocusDetails(fit.front.preview);
  const goal = targetCamera(turn);
  if (entering) {
    camera = goal;
  }
  start(goal);
}

export function resize() {
  const changed = S.W !== stage.clientWidth || S.H !== stage.clientHeight;
  S.W = stage.clientWidth;
  S.H = stage.clientHeight;
  S.focal = Math.max(1, S.H * viewFocal);
  S.DPR = Math.min(devicePixelRatio || 1, 1.75);
  if (changed) {
    if (clearFrameFocus(false)) {
      updateHUD();
    }
    S.view = fitted();
  }
  measureViewTop();
  if (!regroup(!changed)) {
    reframe({ preserveCamera: !changed });
  }
  requestDraw();
}

export const cameraTurn = () => {
  const { yaw, pitch } = transition?.goal ?? camera;
  return { yaw, pitch };
};

function moveCamera(turn) {
  if (!fit) {
    return;
  }
  for (const records of [knots, labels, links]) {
    for (const record of records.values()) {
      record.from = record.now;
    }
  }
  for (const { presence } of blocks.values()) {
    presence.from = presence.now;
  }
  start(targetCamera(turn));
}

/** Take the camera to where the view is, turned as `turn` says. A drag has it there at once, or as the transition under way ends. */
export function turnCamera(turn) {
  if (!fit) {
    return;
  }
  if (!S.drag) {
    moveCamera(turn);
  } else if (transition) {
    transition.goal = targetCamera(turn);
  } else {
    camera = targetCamera(turn);
    requestDraw();
  }
}

export function clearFrameFocus(keep = true) {
  if (!S.focusedFrame) {
    return false;
  }
  S.view = keep ? S.focusedFrame.view : fitted();
  S.focusedFrame = frameFit = null;
  return true;
}

export function unfocusFrame() {
  const turn = S.focusedFrame?.turn;
  if (!clearFrameFocus()) {
    return false;
  }
  updateHUD();
  moveCamera(turn);
  return true;
}

/** Fit: the camera on what fits again, not turned, and nearer or moved by nothing. */
export function fitView() {
  clearFrameFocus(false);
  S.view = fitted();
  updateHUD();
  moveCamera({});
}

export function focusFrame(key) {
  const block = layout?.frames.find((frame) => frame.key === key && frame.pages > 1);
  if (!block) {
    return;
  }
  const turn = cameraTurn();
  S.focusedFrame = { key, view: S.focusedFrame?.view ?? S.view, turn: S.focusedFrame?.turn ?? turn };
  S.view = fitted();
  setFrameFit();
  updateHUD();
  moveCamera(turn);
}

/**
 * Bring the camera nearer by `factor` (further when it is more than 1), towards `point` of the stage, which stays where it is: the
 * point of the plane that the camera looks at that is under it is under it after. Without a point, towards the middle of the view.
 * The camera comes as near as a knot in front is drawn at its maximum size, and goes as far as a little more than what fits.
 */
export function zoomAt(factor, point) {
  if (!fit) {
    return;
  }
  const goal = transition?.goal ?? camera,
    fits = frameFit ?? fit.front;
  const { width, worldWidth } = knotBox(false);
  const nearest = Math.min(1, (S.focal * worldWidth) / (width * knotScale.max * fits.d));
  const zoom = clamp(S.view.zoom * factor, nearest, 1.85);
  const { x, y } = point ?? { x: S.W / 2 + goal.pan, y: S.H / 2 };
  const { right, up } = axesOf(goal);
  const shift = (goal.distance - fits.d * zoom) / S.focal;
  const across = mul(right, (x - S.W / 2 - goal.pan) * shift),
    down = mul(up, -(y - S.H / 2) * shift);
  S.view = { zoom, offset: add(S.view.offset, add(across, down)) };
  turnCamera(cameraTurn());
}

/** Move the camera so that the plane that it looks at follows the pointer, which moved by `dx` and `dy` pixels. */
export function panBy(dx, dy) {
  const goal = transition?.goal ?? camera,
    perPixel = goal.distance / S.focal;
  const { right, up } = axesOf(goal);
  S.view = { ...S.view, offset: add(S.view.offset, add(mul(right, -dx * perPixel), mul(up, dy * perPixel))) };
  turnCamera(cameraTurn());
}

/** The camera that a step of the way back had, or what fits when it has none: to take it again, with the turn that it had. */
export function returnTo({ view, turn, focusedFrame } = { view: fitted(), turn: {}, focusedFrame: null }) {
  S.view = view;
  S.focusedFrame = focusedFrame;
  return { preserveCamera: true, turn };
}

/** The camera as it is, to be taken again when the way leads back to where it is now. */
export const cameraNow = () => ({ view: S.view, turn: cameraTurn(), focusedFrame: S.focusedFrame });

/** The transition is over: what left is gone, so that the last drawing is of the scene at rest, and not of the one that moved. */
function finish() {
  for (const [key, link] of links) {
    if (!link.to) {
      links.delete(key);
    }
  }
  settleFrames(blocks);
  setTransition(null);
}

function paint(t) {
  const ratio = t < 1 ? Math.min(S.DPR, 1) : S.DPR;
  const width = Math.max(1, Math.round(S.W * ratio)),
    height = Math.max(1, Math.round(S.H * ratio));
  if (canvas.width !== width || canvas.height !== height) {
    canvas.width = width;
    canvas.height = height;
  }
  canvas.style.width = S.W + "px";
  canvas.style.height = S.H + "px";
  ctx.setTransform(ratio, 0, 0, ratio, 0, 0);
  ctx.clearRect(0, 0, S.W, S.H);
  projectFrom(camera);
  for (const knot of knots.values()) {
    paintKnot(knot);
  }
  for (const label of labels.values()) {
    paintLabel(label);
  }
  const projectedFrames = projectFrames(blocks, knots, focusedBlock());
  frames = [...projectedFrames.values()];
  const endpoints = linkEndpoints(knots);
  const { links: drawn, byBand, solid, dashed } = projectLinks(links, endpoints, projectedFrames);
  relationships.toggleAttribute("hidden", !solid || !dashed);
  bindings.toggleAttribute("hidden", !dashed);
  paintDepth(ctx, knots, byBand, Math.min(ratio, 0.5));
  paintForegroundLinks(ctx, byBand[0], endpoints);
  paintFrames(ctx, projectedFrames, ratio);
  drawFramePagers();
  drawDetailsLink(knots.get(S.current.key));
  placeNarration();
  snapshots?.drawing(projectedFrames, drawn, knots);
  const zoom = document.getElementById("zoom");
  const percent = Math.round((fit.front.d / camera.distance) * 100) + "%";
  if (zoom.textContent !== percent) {
    zoom.textContent = percent;
  }
}

function renderFrame(time) {
  if (!layout || !fit) {
    return;
  }
  const journey = transition;
  const t = journey ? progress(time - journey.time, reduced) : 1;
  if (journey) {
    camera = cameraAt(journey.from, journey.goal, t);
    for (const records of [knots, labels]) {
      for (const record of records.values()) {
        record.now = at(record, t);
      }
    }
    for (const link of links.values()) {
      link.now = presenceAt(link, t);
    }
    for (const { presence } of blocks.values()) {
      presence.now = presenceAt(presence, t);
    }
  }
  retire(knots);
  retire(labels);
  if (journey && t === 1) {
    finish();
  }
  paint(t);
  if (t < 1) {
    requestDraw();
  }
}

export function requestDraw() {
  if (frameRequest) {
    return;
  }
  frameRequest = requestAnimationFrame((time) => {
    frameRequest = null;
    renderFrame(time);
  });
}
