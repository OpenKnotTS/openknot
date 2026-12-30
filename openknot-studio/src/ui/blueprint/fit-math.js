import { knotScale } from "../knot-size.ts";
import { V, clamp } from "./math.js";
import { S } from "./state.js";

// The arithmetic of where a camera has to be to frame boxes, of the view and the boxes alone: no module that has the page. The
// camera that frames the knots that are shown, and the front of the scene that the layers behind it are spread from, are framed
// by it alike.

/**
 * Where a camera at distance `d` looks, on the plane at depth `z`, so that the knots are in the view that is left of its
 * width by `reserve` and `margin`, and of its height by `top` and `bottom`: the middle of where it can look, or the place
 * of that which is nearest to `x` when it is given. `fits` says whether all of the knots are in the view from there; when
 * they are not, the target is where the knots are least out of it.
 */
export function fitBounds(knots, z, d, { reserve, margin, top, bottom, x }) {
  const halfW = Math.max(1, (S.W - reserve) / 2 - margin),
    halfH = Math.max(1, (S.H - top - bottom) / 2);
  let fits = true,
    xmin = -Infinity,
    xmax = Infinity,
    ymin = -Infinity,
    ymax = Infinity;
  for (const c of knots) {
    let depth = d + z - c.p.z;
    if (depth <= 0.5) {
      fits = false;
      depth = 0.5;
    }
    const pixelPerWorld = S.focal / depth,
      // A box that is `fixed` is as big as it is drawn at any distance, as a label is.
      scale = c.fixed ? 1 : clamp((pixelPerWorld * c.worldWidth) / c.width, knotScale.min, knotScale.max);
    xmin = Math.max(xmin, c.p.x + (scale * c.r - halfW) / pixelPerWorld);
    xmax = Math.min(xmax, c.p.x + (halfW - scale * c.l) / pixelPerWorld);
    ymin = Math.max(ymin, c.p.y + (scale * c.t - halfH) / pixelPerWorld);
    ymax = Math.min(ymax, c.p.y + (halfH - scale * c.b) / pixelPerWorld);
  }
  fits = fits && xmin <= xmax && ymin <= ymax;
  const alongX = x !== undefined && xmin <= xmax ? clamp(x, xmin, xmax) : (xmin + xmax) / 2;
  // Offset the vertical target to centre the usable viewport below the HUD.
  const target = knots.length ? V(alongX, (ymin + ymax) / 2 + (((top - bottom) / 2) * d) / S.focal, z) : V(0, 0, z);
  return { target, fits };
}

/**
 * The furthest that the camera is of use, from the plane at depth `z`: from there each knot is as small as it is drawn, and
 * further away the knots are only nearer to each other, so that nothing that does not fit from there fits from further.
 */
export function farthestUseful(knots, z) {
  return Math.max(20, ...knots.map((c) => (S.focal * c.worldWidth) / (c.width * knotScale.min) + c.p.z - z));
}

/**
 * The nearest distance, from `from` to `limit`, from which `fits(distance)`, as it does from any distance further away up to
 * the limit; the limit when the knots do not fit from it.
 */
export function nearestFit(fits, from, limit) {
  let hi = Math.max(from, limit);
  if (fits(from)) {
    return from;
  }
  if (!fits(hi)) {
    return hi;
  }
  let lo = from;
  for (let i = 0; i < 28; i++) {
    const mid = (lo + hi) / 2;
    if (fits(mid)) {
      hi = mid;
    } else {
      lo = mid;
    }
  }
  return hi;
}

/** The nearest distance from which the `knots` fit the `view`, on the plane at depth `z`. */
export const distanceFitting = (knots, z, view) =>
  nearestFit((d) => fitBounds(knots, z, d, view).fits, 7, farthestUseful(knots, z)) + 0.12;
