import { texts } from "../../../texts/index.ts";
import { labelRise } from "../../knot-size.ts";
import { blocksOf, depthKeys, pageCorner, rootBlocks } from "../kind-blocks.js";
import { graphKey, pathKeys } from "../model.js";
import { S } from "../state.js";

export function categoryView(focus) {
  const mode = S.graphMode;
  const lens = S.graphLayouts[mode];
  const roots = S.lensRoots[mode];
  const overview = rootBlocks();
  // The knots below the open knot are the blocks, whose lines to it are one line from each frame (see layout.js). A view whose
  // knots have none below them, and a view with no open knot, are of the blocks of its roots, which are below no knot.
  const underOpen = !!focus && !lens.childless;
  const blocks = underOpen ? blocksOf(focus.children, focus.key) : overview;
  function finishLabels(slots, frames) {
    const below = focus ? depthKeys(focus.children, focus.key) : [];
    const extents = [
      ...below.map((key) => slots.get(key)).filter(Boolean),
      ...frames
        .filter(({ pageStart }) => below.includes(pageStart))
        .map(({ pageStart }) => pageCorner(slots.get(pageStart))),
    ];
    if (extents.length) {
      const text = texts.engine.connectedUnitsLabel;
      return [
        {
          id: mode + ":" + text,
          text,
          count: String(below.length),
          slot: {
            x: (Math.min(...extents.map(({ x }) => x)) + Math.max(...extents.map(({ x }) => x))) / 2,
            y: Math.max(...extents.map(({ y }) => y)) + labelRise,
            lift: extents[0].lift,
            level: 0,
          },
        },
      ];
    }
    return [];
  }
  return {
    focus: focus?.key,
    roots: roots.map(({ id, p }) => [graphKey(mode, id), p]),
    expanded: pathKeys(focus?.key),
    shown: [...(focus ? [focus.key] : []), ...blocks.flatMap(({ keys }) => keys)],
    blocks,
    overview,
    labels: [],
    finishLabels,
    subject: [],
    overrides: new Map(),
    frames: [],
    extraEdges: [],
    eligible: () => true,
    keepEdge: ({ lens, a, b, reverse }, _key, facing) => {
      if (lens !== mode) {
        return false;
      }
      if (reverse) {
        return a === focus?.key;
      }
      return !(focus && b === focus.key && facing.has(a) && focus.children.includes(a));
    },
  };
}
