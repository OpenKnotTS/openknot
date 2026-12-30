import { onStage, stage } from "../dom.js";
import { S } from "../state.js";
import { dotReach } from "./dots.js";
import { visible } from "./look.js";

const within = ({ x, y, w, h }, point) => point.x >= x && point.x <= x + w && point.y >= y && point.y <= y + h;
const distance = ({ cx, cy }, point) => Math.hypot(point.x - cx, point.y - cy);

/** Whether a knot of the background is drawn at a point: a dot as far as its blur reaches, and a blurred knot in its cell. */
const covers = (knot, point) =>
  knot.now.form < 0.5 ? distance(knot.rect, point) <= dotReach(knot) : within(knot.rect, point);

/** The knot that is peeked at while the point is on it, else the knot of the background whose middle is nearest to the point. */
export function knotAt(point, knots, peeked) {
  const current = knots.get(peeked);
  if (current?.rect && within(current.rect, point)) {
    return current;
  }
  let closest = null;
  for (const knot of knots.values()) {
    const { slot, rect, now, to } = knot;
    if (!slot || !rect || to.interactive || Math.min(now.opacity, to.opacity) < visible || !covers(knot, point)) {
      continue;
    }
    if (!closest || distance(rect, point) < distance(closest.rect, point)) {
      closest = knot;
    }
  }
  return closest;
}

export function mountPeek(knots, setPeek, peeked) {
  stage.addEventListener("pointermove", (event) => {
    if (S.drag || event.pointerType === "touch") {
      return;
    }
    // A knot of the background is inert, so an element under the pointer is a knot in front, the one that is peeked at, or a pager.
    const over = event.target.closest(".node, .frame-pager");
    if (!over) {
      setPeek(knotAt(onStage(event), knots, peeked())?.key ?? null);
    } else if (over.dataset.key !== peeked()) {
      setPeek(null);
    }
  });
  stage.addEventListener("pointerleave", () => setPeek(null));
}
