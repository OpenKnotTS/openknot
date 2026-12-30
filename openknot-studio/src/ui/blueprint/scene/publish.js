import { canvas } from "../dom.js";
import { depthOf } from "./rule.js";

const round = (n) => Number(n.toFixed(3));
const point = ({ x, y, z }) => [round(x), round(y), round(z)];
const laid = (slot) => point({ x: slot.x, y: slot.y, z: -depthOf(slot) });

function layout(front, knots, labels) {
  const members = [...knots.values()].filter((knot) => knot.slot);
  canvas.dataset.world = JSON.stringify({
    front: Object.fromEntries(Object.entries(front).map(([key, n]) => [key, round(n)])),
    knots: Object.fromEntries(members.map((knot) => [knot.key, point(knot.to.p)])),
    labels: [...labels.values()].filter((label) => label.slot).map((label) => point(label.to.p)),
    laid: Object.fromEntries(members.map((knot) => [knot.key, laid(knot.slot)])),
    levels: Object.fromEntries(members.map((knot) => [knot.key, knot.slot.level])),
  });
}

function motion(knots, labels) {
  const entries = (map) =>
    Object.fromEntries(
      [...map].map(([key, { from, to }]) => [
        key,
        {
          from: point(from.p),
          to: point(to.p),
          fromOpacity: round(from.opacity),
          toOpacity: round(to.opacity),
          fromBlur: round(from.blur),
          toBlur: round(to.blur),
        },
      ]),
    );
  canvas.dataset.motion = JSON.stringify({ knots: entries(knots), labels: entries(labels) });
}

function drawing(projected, links, knots) {
  // Dots are painted on the canvas. Their hidden DOM buttons no longer move with the camera.
  const centers = Object.fromEntries(
    [...knots].flatMap(([key, { rect, now }]) =>
      rect && now.opacity > 0 && now.form < 1 ? [[key, [round(rect.cx), round(rect.cy)]]] : [],
    ),
  );
  const dotData = JSON.stringify(centers);
  if (canvas.dataset.dots !== dotData) {
    canvas.dataset.dots = dotData;
  }
  const frames = [...projected.values()];
  const frameData = JSON.stringify(
    frames
      .filter(({ style, w }) => style === "kind" && w)
      .map(({ key, label, keys, pages, page, focused, anchor, now, x, y, w, h }) => ({
        key,
        label,
        keys,
        pages,
        page,
        focused,
        anchor,
        opacity: round(now.opacity),
        x: round(x),
        y: round(y),
        w: round(w),
        h: round(h),
      })),
  );
  const members = (key) => projected.get(key)?.keys ?? [key];
  const linkData = JSON.stringify(
    links.map(({ edge }) => ({ kind: edge.kind, from: members(edge.a), to: members(edge.b), told: edge.told })),
  );
  if (canvas.dataset.frames !== frameData) {
    canvas.dataset.frames = frameData;
  }
  if (canvas.dataset.links !== linkData) {
    canvas.dataset.links = linkData;
  }
}

/** Scene snapshots are opt-in. A host inspecting geometry requests them before the page starts. */
export const snapshots = document.querySelector('meta[name="openknot-scene-snapshots"]')
  ? { layout, motion, drawing }
  : null;
