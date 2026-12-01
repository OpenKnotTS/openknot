import { texts } from "../../texts/index.ts";
import { ctx, stage } from "./dom.js";
import { syncGroupPanel } from "./group-panel.js";
import { arrow } from "./html.js";
import { roleExposure, scopeOffset } from "./layout.js";
import { behaviorView, implementationFocus, lensVisibleKeys, pairedExposure, sideBindings } from "./lenses.js";
import { V, add, clamp } from "./math.js";
import { cardType, directUnits, graphTitle, hierarchy, isUow, layerName, pathUow } from "./model.js";
import { architectureKey, goHistory, openInArchitecture, resetOverview } from "./navigation.js";
import { colors } from "./scene.js";
import { sourcePanel, sourcePreviewPayload } from "./source.js";
import { S } from "./state.js";

const sourceMeasure = document.createElement("canvas").getContext("2d");

const sourceWidths = new Map();

function sourceLeft() {
  return innerWidth <= 800 ? 13 : 25;
}

export function previewOpen() {
  const p = sourcePreviewPayload();
  return !!p && previewRequested(p);
}

export function previewRequested(p) {
  if (!S.reviewMode) {
    return S.sourceVisible;
  }
  if (S.reviewPreviewOverride?.key === S.current.key) {
    return S.reviewPreviewOverride.visible;
  }
  return p.status === "change" || p.status === "new";
}

function naturalPreviewWidth() {
  if (!previewOpen()) {
    return 0;
  }
  const p = sourcePreviewPayload(),
    id = p.cacheKey,
    text = p.diff ? p.file.rows.map((r) => r.line).join("\n") : p.file.text;
  let natural = sourceWidths.get(id);
  if (natural === undefined) {
    sourceMeasure.font = '11px ui-monospace, SFMono-Regular, Consolas, "Liberation Mono", monospace';
    natural = 0;
    for (const line of text.split("\n")) {
      natural = Math.max(natural, sourceMeasure.measureText(line.replace(/\t/g, "  ")).width);
    }
    natural = Math.max(272, Math.ceil(natural + (p.diff ? 106 : 64)));
    sourceWidths.set(id, natural);
  }
  // Includes left margin and separation inside the left half of workspace.
  return Math.max(1, Math.min(natural, Math.floor(S.W / 2 - sourceLeft() - 18)));
}

function previewGeometry() {
  const cards = [];
  for (const o of S.sceneNodes.values()) {
    if (o.wanted) {
      const u = isUow(o.id) && !o.reference;
      const width = u ? 238 : 224,
        height = o.el ? o.height : u ? 135 : 91;
      const worldWidth = u ? 5.7 : 5.2;
      // Real card bounds, plus only the adornments actually rendered.
      let l = width / 2 + 3,
        r = width / 2 + 3,
        t = height / 2 + 4,
        b = height / 2 + 4;
      for (const a of o.el?.querySelectorAll(".publish-annotation,.error-annotation") || []) {
        if (a.offsetWidth) {
          r = Math.max(r, a.offsetLeft + a.offsetWidth - width / 2 + 4);
          t = Math.max(t, a.offsetHeight / 2 + 8);
          b = Math.max(b, a.offsetHeight / 2 + 8);
        }
      }
      if (roleExposure(hierarchy.get(o.key)) && o.children.some((k) => S.sceneNodes.get(k)?.wanted)) {
        l += 15;
        r += 15;
        t += 34;
        b += 14;
      }
      if (S.N[o.id].type === cardType.guard && roleExposure(hierarchy.get(o.parent))) {
        l += 12;
        r += 12;
        t += 32;
        b += 12;
      }
      if (u) {
        l = Math.max(l, (width * 3.1) / 5.7 + 3);
        r = Math.max(r, (width * 3.1) / 5.7 + 3);
        t = Math.max(t, (width * 1.9) / 5.7 + 3);
        b = Math.max(b, (width * 1.9) / 5.7 + 3);
      }
      cards.push({ key: o.key, p: o.end, width, worldWidth, l, r, t, b });
    }
  }
  return cards;
}

function previewCameraFit() {
  const natural = naturalPreviewWidth();
  const key = JSON.stringify([
    S.current.key,
    S.graphMode,
    S.W,
    S.H,
    natural,
    [...S.sceneNodes.values()]
      .filter((o) => o.wanted)
      .map((o) => [o.key, o.end.x, o.end.y, o.end.z, o.height, o.width]),
  ]);
  if (S.previewFitCache?.key === key) {
    return S.previewFitCache.value;
  }
  const cards = previewGeometry(),
    focus = cards.find((c) => c.key === S.current.key) || cards[0];
  const z = focus?.p.z ?? S.current.anchor.z;
  // Keep a small gutter independent of the connector. The right pane can use
  // its full height; the left-side HUD does not limit the graph vertically.
  const gap = 12,
    margin = 13,
    top = 58,
    bottom = 55;
  const bounds = (d, width) => {
    const reserve = sourceLeft() + width + gap,
      halfW = Math.max(1, (S.W - reserve) / 2 - margin),
      halfH = Math.max(1, (S.H - top - bottom) / 2);
    let xmin = -Infinity,
      xmax = Infinity,
      ymin = -Infinity,
      ymax = Infinity;
    for (const c of cards) {
      const depth = d + z - c.p.z;
      if (depth <= 0.5) {
        return null;
      }
      const pixelPerWorld = S.focal / depth,
        scale = clamp((pixelPerWorld * c.worldWidth) / c.width, 0.13, 2.1);
      xmin = Math.max(xmin, c.p.x + (scale * c.r - halfW) / pixelPerWorld);
      xmax = Math.min(xmax, c.p.x + (halfW - scale * c.l) / pixelPerWorld);
      ymin = Math.max(ymin, c.p.y + (scale * c.t - halfH) / pixelPerWorld);
      ymax = Math.min(ymax, c.p.y + (halfH - scale * c.b) / pixelPerWorld);
    }
    if (xmin > xmax || ymin > ymax) {
      return null;
    }
    // Offset the vertical target to centre the usable viewport below the HUD.
    return V(
      cards.length ? (xmin + xmax) / 2 : 0,
      cards.length ? (ymin + ymax) / 2 + (((top - bottom) / 2) * d) / S.focal : 0,
      z,
    );
  };
  // Prefer a readable selected card. On dense views let code wrap a little
  // earlier, rather than forcing the entire graph to an unnecessarily tiny scale.
  const preferred = focus ? (S.focal * focus.worldWidth) / focus.width / 0.95 : 16.5;
  const minWidth = Math.min(natural, Math.max(245, Math.min(330, Math.floor(S.W * 0.32))));
  let width = natural;
  if (!bounds(preferred, width) && bounds(preferred, minWidth)) {
    let lo = minWidth,
      hi = width;
    for (let i = 0; i < 15; i++) {
      const mid = (lo + hi) / 2;
      if (bounds(preferred, mid)) {
        lo = mid;
      } else {
        hi = mid;
      }
    }
    width = Math.floor(lo);
  } else if (!bounds(preferred, width)) {
    width = minWidth;
  }
  // Find the tightest valid perspective fit without changing world positions.
  let lo = Math.max(7, focus ? (S.focal * focus.worldWidth) / focus.width / 1.18 : 12),
    hi = Math.max(lo, 20);
  while (!bounds(hi, width) && hi < 2000) {
    hi *= 1.5;
  }
  for (let i = 0; i < 28; i++) {
    const mid = (lo + hi) / 2;
    if (bounds(mid, width)) {
      hi = mid;
    } else {
      lo = mid;
    }
  }
  const distance = hi + 0.12,
    target = bounds(distance, width) || V(S.current.anchor.x, S.current.anchor.y, z);
  const value = { width, reserve: sourceLeft() + width + gap, target, distance };
  S.previewFitCache = { key, value };
  return value;
}

function previewWidth() {
  return previewOpen() ? previewCameraFit().width : 0;
}

function sourceReservation() {
  return previewOpen() ? previewCameraFit().reserve : 0;
}

// What the camera frames more than the cards that it frames: the distance that it keeps from them, at the least.
export const FRAME_MARGIN = 1.3;

// The target and the distance that frame boxes of cards, which lie on the plane at depth z or behind it, in the room
// that the HUD leaves, less `reserve` of its width.
export function frameBoxes(pts, z, reserve) {
  const minX = Math.min(...pts.map((q) => q.p.x - q.w)),
    maxX = Math.max(...pts.map((q) => q.p.x + q.w));
  const minY = Math.min(...pts.map((q) => q.p.y - q.h)),
    maxY = Math.max(...pts.map((q) => q.p.y + q.h + 1.45));
  const target = V((minX + maxX) / 2, (minY + maxY) / 2 + 0.4, z);
  const halfW = Math.max(65, (S.W - 76 - reserve) / 2),
    halfH = Math.max(65, (S.H - 200) / 2);
  let d = 16.5;
  for (const q of pts) {
    const p = q.p;
    d = Math.max(
      d,
      p.z - z + (S.focal * (Math.abs(p.x - target.x) + q.w)) / halfW,
      p.z - z + (S.focal * (Math.abs(p.y - target.y) + q.h + 0.9)) / halfH,
    );
  }
  return { target, distance: d };
}

// The box that a card takes in the view of a layer.
export const lensBox = (p, id) => ({ p, w: isUow(id) ? 2.85 : 2.6, h: isUow(id) ? 1.72 : 1.12 });

function lensFit() {
  const lens = S.graphLayouts[S.graphMode],
    keys = lensVisibleKeys(),
    active = [...keys].map((k) => S.sceneNodes.get(k)).filter(Boolean);
  if (!active.length) {
    return { target: V(0, 0.25, lens.z), distance: S.baseDist };
  }
  const focus = hierarchy.get(S.current.key),
    z = focus?.alternate ? S.sceneNodes.get(focus.key).end.z : lens.z;
  const framed = frameBoxes(
    active.map((o) => lensBox(o.end, o.id)),
    z,
    sourceReservation(),
  );
  let d = framed.distance;
  if (!S.current.id) {
    d = Math.max(d, S.baseDist * 0.85);
  }
  return { target: framed.target, distance: d + FRAME_MARGIN };
}

function overviewBox() {
  const flow = S.rootLayout.nodes.filter((n) => !S.infrastructure[n.id]),
    xs = flow.map((n) => n.p.x),
    ys = flow.map((n) => n.p.y);
  if (!xs.length) {
    return { x: 0, y: 0.1, width: 14.4, height: 9 };
  }
  const minX = Math.min(...xs),
    maxX = Math.max(...xs),
    minY = Math.min(...ys),
    maxY = Math.max(...ys);
  return {
    x: (minX + maxX) / 2,
    y: (minY + maxY) / 2,
    width: Math.max(14.4, maxX - minX + 5.2),
    height: Math.max(9, maxY - minY + 3.8),
  };
}

function fitDistanceBase() {
  if (S.graphMode !== "architecture") {
    return lensFit().distance;
  }
  if (!S.current.id) {
    const box = overviewBox();
    return Math.max(
      S.baseDist,
      (S.focal * (box.width / 2 + 1.2)) / Math.max(1, S.W / 2 - 40) + 0.5,
      (S.focal * (box.height / 2 + 1.1)) / Math.max(1, S.H / 2 - 70) + 0.5,
    );
  }
  const n = directUnits(S.current.id).length;
  let d = S.focusDist + (n > 3 ? 1.5 : 0);
  // Frame the matching UoW as well as the selected node, rather than
  // zooming solely to the selection and clipping the persistent scope.
  const focus = hierarchy.get(S.current.key);
  if (implementationFocus(focus)) {
    const count = sideBindings(focus).length;
    const paired = pairedExposure(focus);
    if (paired) {
      const width = roleExposure(paired) ? 16.8 : 22;
      return Math.max(
        d,
        roleExposure(paired) ? 22 : 18,
        (S.focal * width) / Math.max(1, S.W - 72 - sourceReservation()),
      );
    }
    const width = count > 1 ? 13.3 : 6.6;
    return Math.max(d, 17.5, (S.focal * width) / Math.max(1, S.W - 72 - sourceReservation()));
  }
  if (roleExposure(focus)) {
    d = Math.max(d, 20.5);
  }
  if (focus && !behaviorView(focus) && !isUow(focus.root) && (pathUow(focus.root) || pathUow(focus.id))) {
    const p = scopeOffset(focus),
      halfWidth = 5.7 / 2,
      margin = 32;
    d = Math.max(d, (S.focal * (Math.abs(p.x) + halfWidth)) / Math.max(1, S.W / 2 - margin) + p.z);
  }
  return d;
}

export function fitDistance() {
  return previewOpen() ? previewCameraFit().distance : fitDistanceBase();
}

export function fitTarget() {
  if (previewOpen()) {
    return previewCameraFit().target;
  }
  if (S.graphMode !== "architecture") {
    return lensFit().target;
  }
  if (!S.current.id) {
    const box = overviewBox();
    return V(box.x, box.y, 0);
  }
  if (implementationFocus(hierarchy.get(S.current.key))) {
    const paired = pairedExposure(hierarchy.get(S.current.key));
    return add(S.current.anchor, paired ? V(4.75, roleExposure(paired) ? -3.5 : -0.65, 0) : V(0, -3.35, 0));
  }
  const n = directUnits(S.current.id).length;
  return add(
    S.current.anchor,
    V(0, roleExposure(hierarchy.get(S.current.key)) ? -5.05 : n === 0 || n > 3 ? 0 : -1.75, 0),
  );
}

export function layoutFocusDetails() {
  const details = document.getElementById("source-preview");
  if (!previewOpen() || details.hidden) {
    S.framePanGoal = 0;
    S.detailsRect = null;
    return;
  }
  S.detailsWidth = previewWidth();
  S.framePanGoal = sourceReservation() / 2;
  details.style.setProperty("--details-width", S.detailsWidth + "px");
  // Keep the existing HUD and bottom controls visible, including long files.
  const hudBottom =
    document.querySelector(".hud-left").getBoundingClientRect().bottom - stage.getBoundingClientRect().top;
  const minTop = Math.min(Math.max(62, hudBottom + 12), Math.max(62, S.H - 158));
  const available = Math.max(80, S.H - minTop - 48);
  details.style.setProperty("--source-max-height", available + "px");
  const top = Math.max(minTop, Math.min((S.H - details.offsetHeight) / 2, S.H - 48 - details.offsetHeight));
  details.style.setProperty("--source-top", top + "px");
  S.detailsRect = { right: sourceLeft() + details.offsetWidth, top, bottom: top + details.offsetHeight };
}

export function drawDetailsLink() {
  if (!S.current.key || sourcePanel.hidden || !S.detailsRect) {
    return;
  }
  const o = S.sceneNodes.get(S.current.key),
    r = o?.rect;
  if (!r || o.alpha < 0.015) {
    return;
  }
  const ax = S.detailsRect.right + 1;
  const ay = clamp(r.cy, S.detailsRect.top + 12, S.detailsRect.bottom - 12);
  const bx = r.x - 2,
    by = r.cy;
  const gap = bx - ax;
  if (gap < 2 || bx > S.W || by < 0 || by > S.H) {
    return;
  }
  ctx.save();
  ctx.strokeStyle = colors.accent;
  ctx.fillStyle = colors.accent;
  ctx.globalAlpha = 0.48 * o.alpha * clamp(gap / 10, 0, 1);
  ctx.lineWidth = 0.85;
  ctx.setLineDash([3, 5]);
  ctx.beginPath();
  ctx.moveTo(ax, ay);
  ctx.lineTo(bx, by);
  ctx.stroke();
  ctx.setLineDash([]);
  ctx.beginPath();
  ctx.arc(bx, by, 1.7, 0, Math.PI * 2);
  ctx.fill();
  ctx.restore();
}

export function updateHUD() {
  const cr = document.getElementById("crumbs");
  cr.replaceChildren();
  function crumb(text, fn) {
    if (fn) {
      const b = document.createElement("button");
      b.textContent = text;
      b.addEventListener("click", fn);
      cr.append(b);
    } else {
      const s = document.createElement("span");
      s.className = "current";
      s.textContent = text;
      cr.append(s);
    }
  }
  crumb(S.target.kind, S.current.id ? resetOverview : null);
  if (S.current.id) {
    const chain = S.history.filter((x) => x.id);
    chain.forEach((s, i) => {
      cr.insertAdjacentHTML("beforeend", arrow);
      crumb(S.N[s.id].name, () => goHistory(i));
    });
    cr.insertAdjacentHTML("beforeend", arrow);
    crumb(S.N[S.current.id].name, null);
  }
  const d = S.current.id ? S.N[S.current.id] : null;
  document.getElementById("headline").textContent = d ? d.name : S.target.name;
  document.getElementById("description").textContent = d ? d.summary : S.target.summary;
  document.getElementById("status").textContent = S.reviewMode ? texts.engine.changeReview : layerName(S.current.id);
  document.getElementById("status").title = layerName(S.current.id);
  document.getElementById("back").disabled = !S.current.id;
  document
    .getElementById("leaf-info")
    .classList.toggle(
      "visible",
      !!d &&
        !hierarchy.get(S.current.key)?.children.length &&
        !hierarchy.get(S.current.key)?.members?.length &&
        !S.bindingByUnit[S.current.id],
    );
  document.getElementById("announce").textContent = d
    ? `${d.name}, ${texts.engine.connectedUnits(d.children.length + (S.bindingByUnit[S.current.id] ? 1 : 0))}`
    : texts.engine.overview;
  syncGroupPanel();
  const jump = document.getElementById("open-architecture");
  jump.hidden = true;
  if (S.graphMode !== "architecture") {
    const lens = S.graphLayouts[S.graphMode],
      focus = hierarchy.get(S.current.key);
    cr.replaceChildren();
    crumb(graphTitle(S.graphMode), S.current.id ? resetOverview : null);
    if (d) {
      S.history
        .filter((x) => x.id)
        .forEach((h, i) => {
          cr.insertAdjacentHTML("beforeend", arrow);
          crumb(S.N[hierarchy.get(h.key).id].name, () => goHistory(i));
        });
      cr.insertAdjacentHTML("beforeend", arrow);
      crumb(d.name, null);
    }
    document.getElementById("headline").textContent = d ? d.name : lens.title;
    document.getElementById("description").textContent = d ? d.summary : lens.summary;
    document.getElementById("status").textContent = focus ? texts.engine.layer.unitDetails : lens.rootLabel;
    document.getElementById("status").title = lens.title;
    document.getElementById("leaf-info").classList.remove("visible");
    jump.hidden = !d || !architectureKey(S.current.id);
    jump.onclick = () => openInArchitecture(S.current.id);
  }
}
