import { cardHTML, drawDepthCards, makeCard } from "./cards.js";
import { drawDetailsLink, fitDistance, fitTarget, layoutFocusDetails, previewOpen, updateHUD } from "./details.js";
import { canvas, ctx, depthCanvas, labelLayer, reduced, stage } from "./dom.js";
import { edgeMap, regroup, worldLayout } from "./layout.js";
import { V, add, clamp, cross, dot, mix, mixV, mul, sub, unit } from "./math.js";
import { hierarchy, isUow } from "./model.js";
import { setPosition } from "./navigation.js";
import { syncNavigator } from "./navigator.js";
import { clearReviewHover, marking, paintReviewCard, reviewStatus } from "./review.js";
import { roomOf } from "./room.js";
import { syncSourcePreview } from "./source.js";
import { S } from "./state.js";
import {
  drawExposureWrappers,
  drawGuardContainers,
  drawInfrastructureFrames,
  drawUow,
  drawWorldLinks,
} from "./wireframe.js";

export const colors = { grid: "", accent: "", muted: "", panel: "", bar: "" };
// How strongly the lines of the room are drawn: the theme says.
export const roomAlpha = { grid: 0, box: 0, axis: 0 };

export function readColors() {
  const s = getComputedStyle(document.body);
  for (const k of Object.keys(colors)) {
    colors[k] = s.getPropertyValue("--" + k).trim();
  }
  for (const k of Object.keys(roomAlpha)) {
    roomAlpha[k] = Number(s.getPropertyValue("--room-" + k + "-alpha"));
  }
  S.contextSprites.clear();
  S.spritePalette = null;
}

function setCanvasRatio(r) {
  const w = Math.max(1, Math.round(S.W * r)),
    h = Math.max(1, Math.round(S.H * r));
  if (canvas.width !== w) {
    canvas.width = w;
  }
  if (canvas.height !== h) {
    canvas.height = h;
  }
  S.canvasRatio = r;
}

export function resize() {
  S.W = stage.clientWidth;
  S.H = stage.clientHeight;
  S.DPR = Math.min(devicePixelRatio || 1, 1.75);
  setCanvasRatio(S.DPR);
  canvas.style.width = S.W + "px";
  canvas.style.height = S.H + "px";
  S.depthRatio = Math.min(S.DPR, 0.5);
  depthCanvas.width = Math.max(1, Math.round(S.W * S.depthRatio));
  depthCanvas.height = Math.max(1, Math.round(S.H * S.depthRatio));
  S.focal = S.H * 1.21;
  const ratio = S.W / Math.max(S.H, 1);
  S.baseDist = Math.max(24, (24 * 1.48) / ratio, (S.focal * 19.45) / Math.max(1, S.W / 2 - 14) - 9);
  S.focusDist = Math.max(16.5, (16.5 * 1.48) / ratio);
  regroup();
  S.goal.distance = fitDistance();
  if (previewOpen()) {
    S.goal.target = fitTarget();
  }
  if (!S.anim) {
    S.cam.distance = S.goal.distance;
    if (previewOpen()) {
      S.cam.target = { ...S.goal.target };
    }
  } else {
    S.anim.to.distance = S.goal.distance;
    S.anim.to.target = { ...S.goal.target };
  }
  layoutFocusDetails();
  if (S.anim) {
    S.anim.toPan = S.framePanGoal;
  }
  S.fitZoomDistance = S.goal.distance;
  requestDraw();
}

function cameraBasis() {
  const { target, distance, yaw, pitch } = S.cam;
  const dir = V(Math.sin(yaw) * Math.cos(pitch), Math.sin(pitch), Math.cos(yaw) * Math.cos(pitch));
  const eye = add(target, mul(dir, distance)),
    forward = unit(sub(target, eye)),
    right = unit(cross(forward, V(0, 1, 0))),
    up = unit(cross(right, forward));
  S.view = { eye, forward, right, up };
}

function toCam(p) {
  const d = sub(p, S.view.eye);
  return V(dot(d, S.view.right), dot(d, S.view.up), dot(d, S.view.forward));
}

function screen(p) {
  return { x: S.W / 2 + S.framePan + (S.focal * p.x) / p.z, y: S.H / 2 - (S.focal * p.y) / p.z, z: p.z };
}

export function project(p) {
  const c = toCam(p);
  return c.z > 0.15 ? screen(c) : null;
}

export function path3(a, b) {
  let A = toCam(a),
    B = toCam(b);
  const near = 0.4;
  if (A.z < near && B.z < near) {
    return;
  }
  if (A.z < near) {
    A = mixV(A, B, (near - A.z) / (B.z - A.z));
  }
  if (B.z < near) {
    B = mixV(B, A, (near - B.z) / (A.z - B.z));
  }
  A = screen(A);
  B = screen(B);
  ctx.moveTo(A.x, A.y);
  ctx.lineTo(B.x, B.y);
}

export function box(x0, x1, y0, y1, z0, z1) {
  for (const x of [x0, x1]) {
    for (const y of [y0, y1]) {
      path3(V(x, y, z0), V(x, y, z1));
    }
  }
  for (const z of [z0, z1]) {
    path3(V(x0, y0, z), V(x1, y0, z));
    path3(V(x0, y1, z), V(x1, y1, z));
    path3(V(x0, y0, z), V(x0, y1, z));
    path3(V(x1, y0, z), V(x1, y1, z));
  }
}

// The boxes that the room has to hold: the cards that are drawn where they are now, and the labels of the columns.
function roomBoxes() {
  const cards = S.drawNodes
    .filter((o) => o.alpha >= 0.008)
    .map((o) => {
      const u = isUow(o.id) && !o.reference,
        worldWidth = u ? 5.7 : 5.2,
        width = u ? 238 : 224,
        height = o.el ? o.height : u ? 135 : 91;
      return { p: o.p, w: worldWidth / 2, h: ((height / width) * worldWidth) / 2 };
    });
  return [...cards, ...S.labelList.map(({ p }) => ({ p, w: 0, h: 0 }))];
}

// Where the room is on the screen, from its corners, for what looks at the scene: nothing when a corner is behind the viewer.
function publishCube(room) {
  const corners = room
    ? [room.x0, room.x1].flatMap((x) =>
        [room.y0, room.y1].flatMap((y) => [room.z0, room.z1].map((z) => project(V(x, y, z)))),
      )
    : [];
  const complete = corners.length > 0 && corners.every(Boolean);
  const value = complete
    ? [
        Math.min(...corners.map((c) => c.x)),
        Math.min(...corners.map((c) => c.y)),
        Math.max(...corners.map((c) => c.x)),
        Math.max(...corners.map((c) => c.y)),
      ]
        .map((n) => n.toFixed(1))
        .join(" ")
    : "";
  if (canvas.dataset.cube !== value) {
    canvas.dataset.cube = value;
  }
}

function drawRoom() {
  // A literal 3D wireframe room: rear wall, sides, ceiling, and floor, around the cards that are drawn.
  const room = roomOf(roomBoxes());
  publishCube(room);
  if (!room) {
    return;
  }
  const { x0, x1, y0, y1, z0, z1 } = room;
  const step = (from, to) => Math.max(1, Math.ceil((to - from) / 26));
  const marks = (from, to) => {
    const every = step(from, to),
      found = [];
    for (let i = Math.ceil(from / every) * every; i <= to; i += every) {
      found.push(i);
    }
    return found;
  };
  ctx.save();
  ctx.strokeStyle = colors.grid;
  ctx.lineWidth = 0.65;
  ctx.globalAlpha = roomAlpha.grid;
  ctx.beginPath();
  for (const i of marks(x0, x1)) {
    path3(V(i, y0, z0), V(i, y1, z0));
    path3(V(i, y0, z0), V(i, y0, z1));
    path3(V(i, y1, z0), V(i, y1, z1));
  }
  for (const j of marks(y0, y1)) {
    path3(V(x0, j, z0), V(x1, j, z0));
    path3(V(x0, j, z0), V(x0, j, z1));
    path3(V(x1, j, z0), V(x1, j, z1));
  }
  const across = Math.max(1.5, (z1 - z0) / 28);
  for (let z = z0; z <= z1; z += across) {
    path3(V(x0, y0, z), V(x1, y0, z));
    path3(V(x0, y1, z), V(x1, y1, z));
    path3(V(x0, y0, z), V(x0, y1, z));
    path3(V(x1, y0, z), V(x1, y1, z));
  }
  ctx.stroke();
  ctx.globalAlpha = roomAlpha.box;
  ctx.lineWidth = 1;
  ctx.beginPath();
  box(x0, x1, y0, y1, z0, z1);
  ctx.stroke();
  // Axis lines add a technical drawing feel without decorative glow.
  const cx = (x0 + x1) / 2,
    cy = (y0 + y1) / 2;
  ctx.globalAlpha = roomAlpha.axis;
  ctx.setLineDash([3, 5]);
  ctx.beginPath();
  path3(V(cx, y0, z0), V(cx, y0, z1));
  path3(V(x0, cy, z0), V(x1, cy, z0));
  path3(V(cx, y0, z0), V(cx, y1, z0));
  ctx.stroke();
  ctx.restore();
}

export function applyScene(initial = false, preserveCamera = false) {
  S.previewFitCache = null;
  clearReviewHover(false);
  document.body.classList.toggle("review-has-plan", marking());
  const l = worldLayout();
  const front = new Set([...l.desired].filter(([, t]) => t.front).map(([k]) => k));
  const near = new Set();
  for (const key of front) {
    const o = hierarchy.get(key);
    for (const k of o.children) {
      near.add(k);
    }
    for (let a = o.parent ? hierarchy.get(o.parent) : null; a; a = a.parent ? hierarchy.get(a.parent) : null) {
      near.add(a.key);
    }
  }
  // Background LOD is a rendering hint, never part of the model, selection,
  // world transforms, edge layout or hit-test geometry. The closest layers
  // remain intact; distant branches retain a representative depth silhouette.
  const ghostWeight = (o) => {
    if (reviewStatus(o.id) || front.has(o.key) || near.has(o.key) || !o.parent) {
      return 1;
    }
    const parent = hierarchy.get(o.parent);
    if (near.has(o.parent) && parent.children[0] === o.key) {
      return 0.8;
    }
    if (o.level === 1 && (!S.current.id || parent.children[0] === o.key)) {
      return 1;
    }
    return 0;
  };
  for (const [key, o] of S.sceneNodes) {
    const t = l.desired.get(key);
    o.wanted = t.front;
    o.start = { ...o.p };
    o.end = { ...t.p };
    o.startAlpha = o.alpha;
    o.endAlpha = t.alpha;
    o.startMix = o.domMix;
    o.endMix = t.front ? 1 : 0;
    o.startBlur = o.blur;
    o.endBlur = t.blur;
    o.startGhost = o.ghost ?? 0;
    o.endGhost = ghostWeight(o);
    if (Math.max(o.startAlpha, o.endAlpha) < 0.008) {
      o.rect = null;
    }
    if (t.front && !o.el) {
      o.el = makeCard(o.id, key);
    }
    if (o.el) {
      const selected = key === S.current.key;
      const labelOwner = o.parent === S.current.key;
      if (
        o.selected !== selected ||
        o.renderedLabelOwner !== labelOwner ||
        !o.el.innerHTML ||
        o.renderedChildren !== S.N[o.id].children.length
      ) {
        o.renderedLabelOwner = labelOwner;
        o.renderedChildren = S.N[o.id].children.length;
        o.el.classList.toggle("selected", selected);
        o.el.innerHTML = cardHTML(o.id, selected, key);
        o.selected = selected;
      }
      o.el.classList.toggle("inactive", !t.front);
      o.el.tabIndex = t.front ? 0 : -1;
      if (t.front) {
        o.el.removeAttribute("aria-hidden");
      } else {
        o.el.setAttribute("aria-hidden", "true");
      }
      paintReviewCard(o);
    }
  }
  for (const o of S.sceneNodes.values()) {
    if (o.el) {
      o.width = o.el.offsetWidth;
      o.height = o.el.offsetHeight;
    }
  }
  for (const e of edgeMap.values()) {
    e.startStrength = e.strength;
    e.startActive = e.active;
  }
  S.drawNodes = [...S.sceneNodes.values()].filter((o) => o.el || Math.max(o.startAlpha, o.endAlpha) > 0.006);
  S.drawEdges = [...edgeMap.values()].filter((e) => Math.max(e.startStrength, e.endStrength) > 0.009);
  labelLayer.replaceChildren();
  S.labelList = l.labels.map((info) => {
    const el = document.createElement("div");
    el.className = "floating-label";
    el.innerHTML = info.text + " <span>" + info.count + "</span>";
    labelLayer.append(el);
    return { ...info, el };
  });
  if (!preserveCamera || previewOpen() || S.framePanGoal > 0) {
    S.goal = { target: fitTarget(), distance: fitDistance(), yaw: 0, pitch: 0 };
  }
  updateHUD();
  syncNavigator();
  syncSourcePreview();
  layoutFocusDetails();
  S.fitZoomDistance = fitDistance();
  if (initial || reduced) {
    S.cam = { ...S.goal, target: { ...S.goal.target } };
    S.framePan = S.framePanGoal;
    settleScene();
    S.anim = null;
  } else {
    S.anim = {
      time: performance.now(),
      duration: 780,
      from: { ...S.cam, target: { ...S.cam.target } },
      to: { ...S.goal, target: { ...S.goal.target } },
      fromPan: S.framePan,
      toPan: S.framePanGoal,
    };
  }
  requestDraw();
}

function settleScene() {
  for (const o of S.sceneNodes.values()) {
    o.p = { ...o.end };
    o.alpha = o.endAlpha;
    o.domMix = o.endMix;
    o.blur = o.endBlur;
    o.ghost = o.endGhost;
    if (!o.wanted && o.el && !(marking() && S.reviewHoverKey === o.key)) {
      o.el.remove();
      o.el = null;
    }
  }
  for (const e of edgeMap.values()) {
    e.strength = e.endStrength;
    e.active = e.endActive;
  }
  for (const o of S.drawNodes) {
    if (o.alpha < 0.008) {
      o.rect = null;
    }
  }
  S.drawNodes = S.drawNodes.filter((o) => o.el || o.alpha > 0.006);
  S.drawEdges = S.drawEdges.filter((e) => e.strength > 0.009);
}

function render(moving = false) {
  setCanvasRatio(moving ? Math.min(S.DPR, 1) : S.DPR);
  ctx.setTransform(S.canvasRatio, 0, 0, S.canvasRatio, 0, 0);
  ctx.clearRect(0, 0, S.W, S.H);
  cameraBasis();
  drawRoom();
  for (const o of S.drawNodes) {
    setPosition(o);
  }
  drawWorldLinks();
  drawDepthCards();
  if (S.graphMode === "architecture") {
    drawExposureWrappers();
    drawGuardContainers();
    drawInfrastructureFrames();
  }
  drawWorldLinks(true);
  if (S.graphMode === "architecture") {
    drawUow();
  }
  drawDetailsLink();
  for (const l of S.labelList) {
    const p = project(l.p);
    if (!p) {
      l.el.style.opacity = 0;
      continue;
    }
    l.el.style.left = p.x + "px";
    l.el.style.top = p.y + "px";
    l.el.style.opacity = S.anim ? 0.5 : 1;
  }
  document.getElementById("zoom").textContent =
    Math.round(((S.fitZoomDistance || fitDistance()) / S.cam.distance) * 100) + "%";
}

export function requestDraw() {
  if (!S.frame) {
    S.frame = requestAnimationFrame(tick);
  }
}

function tick(t) {
  S.frame = 0;
  const dt = S.lastT ? Math.min(60, t - S.lastT) : 16;
  S.lastT = t;
  let active = false;
  if (S.anim) {
    const q = clamp((t - S.anim.time) / S.anim.duration, 0, 1),
      e = q * q * (3 - 2 * q);
    // One shared easing/timebase: the camera, parent, children and every
    // connection travel together. Existing sprites become active DOM cards
    // at their actual prior coordinates, without any visibility gap.
    S.cam = {
      target: mixV(S.anim.from.target, S.anim.to.target, e),
      distance: mix(S.anim.from.distance, S.anim.to.distance, e),
      yaw: mix(S.anim.from.yaw, S.anim.to.yaw, e),
      pitch: mix(S.anim.from.pitch, S.anim.to.pitch, e),
    };
    S.framePan = mix(S.anim.fromPan, S.anim.toPan, e);
    for (const o of S.drawNodes) {
      o.p = mixV(o.start, o.end, e);
      o.alpha = mix(o.startAlpha, o.endAlpha, e);
      o.domMix = mix(o.startMix, o.endMix, e);
      o.blur = mix(o.startBlur, o.endBlur, e);
      o.ghost = mix(o.startGhost, o.endGhost, e);
    }
    for (const link of S.drawEdges) {
      link.strength = mix(link.startStrength, link.endStrength, e);
      link.active = mix(link.startActive, link.endActive, e);
    }
    if (q >= 1) {
      settleScene();
      S.anim = null;
    } else {
      active = true;
    }
  } else {
    const k = reduced ? 1 : 1 - Math.pow(0.79, dt / 16);
    S.cam.target = mixV(S.cam.target, S.goal.target, k);
    S.cam.distance = mix(S.cam.distance, S.goal.distance, k);
    S.cam.yaw = mix(S.cam.yaw, S.goal.yaw, k);
    S.cam.pitch = mix(S.cam.pitch, S.goal.pitch, k);
    S.framePan = mix(S.framePan, S.framePanGoal, k);
    active =
      Math.abs(S.framePan - S.framePanGoal) > 0.05 ||
      Math.abs(S.cam.distance - S.goal.distance) > 0.004 ||
      Math.abs(S.cam.yaw - S.goal.yaw) > 0.0005 ||
      Math.abs(S.cam.pitch - S.goal.pitch) > 0.0005 ||
      Math.hypot(S.cam.target.x - S.goal.target.x, S.cam.target.y - S.goal.target.y, S.cam.target.z - S.goal.target.z) >
        0.004;
  }
  render(active);
  if (active) {
    requestDraw();
  }
}
