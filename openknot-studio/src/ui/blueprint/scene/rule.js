import { layerGap } from "../../knot-size.ts";

export const layerCount = 4;
export const maxBlur = 4;
export const lineBlurPixels = 2;
export const dotBlurPixels = 8;

export function behind(front, count) {
  const crowd = 1 - Math.min(1, Math.sqrt(12 / Math.max(count, 1)));
  return {
    level: front.level + 1,
    blur: front.blur + 1 + crowd / 3,
    opacity: front.opacity * 0.46 * (1 - 0.5 * crowd),
  };
}

export function layersOf(counts) {
  const layers = [{ level: 0, blur: 0, opacity: 1 }];
  for (const count of counts.slice(1, layerCount)) {
    layers.push(behind(layers.at(-1), count));
  }
  return layers;
}

/** Where a point that a layout gives lies in its layer: its depth in the plane of the view is how far it is lifted out of it. */
export const lifted = ({ x, y, z }) => ({ x, y, lift: z });

/** How far behind the front a slot lies: the layers in front of its own, less how far it is lifted out of its layer. */
export const depthOf = ({ level, lift }) => level * layerGap - lift;

/** How much wider on the screen each layer lies than the layer in front of it. */
export const widening = 0.1;

/**
 * How much farther from the middle of the fit a slot is laid, so that its screen offset is wider by `widening` for each layer
 * than that of the same slot at the front, with the same lift: the perspective of its depth is cancelled against the depth that
 * the slot has at the front. At the front it is 1, whatever the lift.
 */
export function spreadOf(slot, distance) {
  return ((1 + widening * slot.level) * (distance + depthOf(slot))) / (distance + depthOf({ ...slot, level: 0 }));
}
