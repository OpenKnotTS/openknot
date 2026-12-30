import { bindingPixels, framePixels, wrapperPixels } from "../../knot-size.ts";

export const frameMargins = {
  kind: framePixels,
  pipeline: wrapperPixels,
  plug: bindingPixels.outer,
  binding: bindingPixels.inner,
};

export function frameRect(rects, { pad, header }) {
  let scale = Infinity,
    left = Infinity,
    top = Infinity,
    right = -Infinity,
    bottom = -Infinity;
  for (const rect of rects) {
    scale = Math.min(scale, rect.scale);
    left = Math.min(left, rect.x);
    top = Math.min(top, rect.y);
    right = Math.max(right, rect.x + rect.w);
    bottom = Math.max(bottom, rect.y + rect.h);
  }
  const x = left - pad * scale;
  const y = top - (pad + header) * scale;
  const w = right + pad * scale - x;
  const h = bottom + pad * scale - y;
  return { x, y, w, h, cx: x + w / 2, cy: y + h / 2, scale };
}

export function frameLook(looks) {
  let opacity = 0,
    blur = Infinity;
  for (const look of looks) {
    if (look.opacity > 0) {
      opacity = Math.max(opacity, look.opacity * look.form);
      blur = Math.min(blur, look.blur);
    }
  }
  return { opacity, blur: blur === Infinity ? 0 : blur, form: 1 };
}

/** The knots that a frame stands on, those of both of its compositions while it moves, and its look: theirs, as present as it is. */
export function frameNow({ spec, presence }, knots) {
  const members = spec.current.keys.map((key) => knots.get(key)).filter(Boolean);
  const look = frameLook(members.map(({ now }) => now));
  return { members, now: { ...look, opacity: look.opacity * presence.now } };
}
