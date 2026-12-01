import { texts } from "../../texts/index.ts";
import { rootPoint } from "../layout-grid.ts";
import { FRAME_MARGIN, frameBoxes, lensBox } from "./details.js";
import { lensExpandedOffset } from "./lenses.js";
import { cardType, graphKey, kindOfType } from "./model.js";
import { S } from "./state.js";

// The cards of a kind that lie together are one card when the zoom that fits them in the view is below this share of the
// maximum zoom, which is the zoom of the nearest distance that the camera frames a card from.
export const GROUP_MIN_ZOOM = 0.5;

/** The zoom that fits the boxes in the view, as a share of the maximum zoom. */
function fitZoom(boxes, z) {
  const { distance } = frameBoxes(boxes, z, 0);
  return S.focusDist / (distance + FRAME_MARGIN);
}

/**
 * The siblings, with the cards of each kind that would not fit the view replaced by one group card that holds them. Where
 * the cards of a kind would lie is told by `point(i, n)`, as the `i`th of `n`, on the plane at depth `z`.
 */
function collapseGroups(mode, parentKey, siblings, point, z) {
  const kinds = new Map();
  for (const ref of siblings) {
    const type = S.N[ref.id]?.type;
    kinds.set(type, [...(kinds.get(type) ?? []), ref]);
  }
  const groups = new Map();
  for (const [type, members] of kinds) {
    const kind = kindOfType(type);
    if (kind === undefined || members.length < 2) {
      continue;
    }
    const boxes = members.map((_, i) => lensBox(point(i, members.length)));
    if (fitZoom(boxes, z) >= GROUP_MIN_ZOOM) {
      continue;
    }
    const id = ["group", mode, parentKey ?? "", kind].join(":"),
      plural = texts.blueprint.plural[kind];
    S.N[id] = {
      name: texts.engine.group.name(plural, members.length),
      type: cardType.group,
      icon: "layers",
      detail: texts.engine.group.members(members.length),
      summary: texts.engine.group.summary(plural, members.length),
      children: members.map((member) => member.id),
    };
    groups.set(type, { ref: { id, children: [], members }, placed: false });
  }
  return siblings.flatMap((ref) => {
    const group = groups.get(S.N[ref.id]?.type);
    if (!group) {
      return [ref];
    }
    const first = !group.placed;
    group.placed = true;
    return first ? [group.ref] : [];
  });
}

// A card of a view with the groups below it, where `key` is the occurrence that it will be.
function grouped(mode, key, ref) {
  const children = collapseGroups(mode, key, ref.children, lensExpandedOffset, 0).map((child) =>
    grouped(mode, `${key}/${child.id}`, child),
  );
  const members = ref.members?.map((member) => grouped(mode, `${key}/${member.id}`, member));
  return { ...ref, children, ...(members ? { members } : {}) };
}

/** The roots of a view, with the cards of a kind that would not fit it as one group, and the roots that are left laid out again. */
export function groupedRoots(mode, lens) {
  const roots = collapseGroups(mode, null, lens.roots, (i, n) => rootPoint(i, n, lens.z), lens.z);
  return roots.map((root, i) =>
    grouped(mode, graphKey(mode, root.id), { ...root, p: rootPoint(i, roots.length, lens.z) }),
  );
}

/** The groups that the views have now, by the occurrence that holds them. */
export function groupsOf(roots) {
  const found = [];
  const walk = (ref) => {
    if (ref.members) {
      found.push(ref.id);
    }
    [...ref.children, ...(ref.members ?? [])].forEach(walk);
  };
  Object.values(roots).flat().forEach(walk);
  return found.sort().join("|");
}
