import { byKind, overviewLayout, rootPoints } from "../layout-grid.ts";
import { arrange, blockOf } from "./kind-blocks.js";
import { hierarchy, pathKeys } from "./model.js";
import { S } from "./state.js";

/**
 * The roots of a view, laid out: the knots of a kind together, in a block of their own, and in pages when there are too many; the
 * knots that nothing in the target wires are the blocks that come last.
 */
export function groupedRoots(lens) {
  const roots = byKind(lens.roots, blockOf),
    points = rootPoints(roots.map(blockOf), S.layoutAspect, !lens.childless);
  return roots.map((root, i) => ({ ...root, p: points[i] }));
}

/**
 * What the views have as their layout now: where their roots lie, and where the knots of the overview lie; nothing when no
 * view is. The aspect of the view is not in it: it changes with every size, and the scene is built again only when what lies
 * where it says is another.
 */
export const layoutOf = (roots) =>
  !Object.keys(roots).length
    ? ""
    : [
        overviewLayout(S.rootLayout.columns, S.layoutAspect)
          .columns.flatMap(({ nodes }) => nodes.map(({ p }) => `${p.x.toFixed(1)},${p.y.toFixed(1)}`))
          .join(";"),
        Object.values(roots)
          .flat()
          .map(({ id, p }) => `${id}:${p.x.toFixed(1)},${p.y.toFixed(1)}`)
          .join(";"),
      ].join("|");

/**
 * Where the knots lie below the knot that is open, and below every knot that holds it, as the aspect of the view says: they lie
 * in a row, or in blocks of rows by kind, and the blocks are as many columns wide as the aspect has room for. It is what a scene
 * that lays them out has to be laid out again for, when the view changes size and the roots of the views stay where they were.
 */
export const openLayoutOf = () =>
  (S.current.key ? [...pathKeys(S.current.key)] : [])
    .flatMap((key) =>
      [...arrange(hierarchy.get(key).children, key)].map(
        ([child, { x, y }]) => `${child}:${x.toFixed(1)},${y.toFixed(1)}`,
      ),
    )
    .join(";");
