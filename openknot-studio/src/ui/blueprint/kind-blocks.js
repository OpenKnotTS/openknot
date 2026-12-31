import { inputKinds } from "../../graph.ts";
import { texts } from "../../texts/index.ts";
import { listedKind } from "../categories.ts";
import { columnPitch, firstRowDrop, labelRise, rowPitch, tallestBox } from "../knot-size.ts";
import { PAGE_SIZE, byKind, kindPoints, pageGrid, sidePoints, unitsColumn } from "../layout-grid.ts";
import { VIEW_MARGIN } from "../view-margin.ts";
import { add, clamp } from "./math.js";
import { boxOf, graphKey, hierarchy, holdersOf, metaOf, pathKeys, sectionOrder, sectionSides } from "./model.js";
import { S } from "./state.js";

// The knots that a knot of a view stands for: itself, or the knots of the group or the composition that it is, to any depth.
const leavesOf = (ref) => (ref.members?.length ? ref.members.flatMap(leavesOf) : [ref]);

/** The kind that the knots are listed by that a knot of a view stands for, and how many they are: `ref` has an `id` and its `members`. */
export function standsFor(ref) {
  const leaves = leavesOf(ref);
  return { kind: listedKind(S.N[leaves[0].id] ?? {}), count: leaves.length };
}

/**
 * What a knot of a view is a block of with the knots that are with it: the section of what nothing in the target wires, which is
 * a block of its own whatever the kinds of its knots are, or else the kind that the knot stands for.
 */
export const blockOf = (ref) => ref.unwired ?? standsFor(ref).kind;

// A knot of a view, by its key, as what it stands for is told of: with the knots that it holds.
const refOfKey = (key) => {
  const o = hierarchy.get(key);
  return { id: o.id, members: o.members.map(refOfKey) };
};
const standsForKey = (key) => standsFor(refOfKey(key));
const kindOfKey = (key) => standsForKey(key).kind;
// The section of the roots of a view that a knot is in, when nothing wires what it is. It is no `section`: that is where a knot lies
// around the open knot, by a side, and a root has no open knot and no side, and would be stacked before the other blocks.
const unwiredOfKey = (key) => hierarchy.get(key).lensMeta?.unwired;
const blockOfKey = (key) => unwiredOfKey(key) ?? kindOfKey(key);

// The section of the open knot (`setKey`) that says a knot, which puts it at a side of the open knot, when it is below as what it
// says: a section that has no side is not around the knot, and its knots are below it, in depth, as the knots that are its own are.
// A knot that several have is said by each in the section that it says it in (see `metaOf`).
const sectionOfKey = (key, setKey) => {
  const section = metaOf(key, setKey)?.section;
  return Object.hasOwn(sectionSides, section) ? section : undefined;
};
// A section is a group of its own, whatever kind its knots are of, and is not the group of the knots of a kind that is named alike.
const groupOfKey = (key, setKey) =>
  sectionOfKey(key, setKey)
    ? `@${sectionOfKey(key, setKey)}`
    : unwiredOfKey(key)
      ? `@${unwiredOfKey(key)}`
      : kindOfKey(key);
const aroundKeys = (keys, setKey) => keys.filter((key) => sectionOfKey(key, setKey));

/** The knots that are below the open knot, in depth, and not around it at a side: those that no section says. */
export const depthKeys = (keys, setKey) => keys.filter((key) => !sectionOfKey(key, setKey));

/** The share that the view is wider than high, as the knots are laid out for it: what the knots are framed in. */
export const currentAspect = () =>
  clamp((S.W - 2 * VIEW_MARGIN.side) / Math.max(1, S.H - S.viewTop - VIEW_MARGIN.bottom), 0.5, 3);

/** The keys of the roots of a view. */
const rootKeys = (mode) => S.lensRoots[mode].map((r) => graphKey(mode, r.id));

/** What names the set of the roots of a view, as the knot that holds a set names it. */
const rootsKey = (mode) => `@${mode}`;

/**
 * The blocks of a set of knots, `setKey` being what names the set: the knots of a section together, which names the block, in
 * the order that the table of the sections has them, and then the knots of a kind together, kinds in the order that they first
 * appear. A block has `pages`, which are more than one when it has more than a page of knots, and `key`, which names the page
 * of it that is shown.
 */
export function blocksOf(keys, setKey) {
  const blocks = new Map();
  const order = (key) => sectionOrder.indexOf(sectionOfKey(key, setKey));
  for (const key of [
    ...aroundKeys(keys, setKey).sort((a, b) => order(a) - order(b)),
    ...byKind(depthKeys(keys, setKey), blockOfKey),
  ]) {
    const group = groupOfKey(key, setKey),
      section = sectionOfKey(key, setKey);
    blocks.set(
      group,
      blocks.get(group) ?? {
        key: `${setKey}|${group}`,
        kind: kindOfKey(key),
        section,
        // A block that no section says lies below the open knot.
        below: !section && hierarchy.has(setKey),
        unwired: unwiredOfKey(key),
        name: section
          ? texts.blueprint.sections[section]
          : unwiredOfKey(key) && texts.blueprint.unwired[unwiredOfKey(key)],
        keys: [],
      },
    );
    blocks.get(group).keys.push(key);
  }
  return [...blocks.values()].map((block) => ({ ...block, pages: Math.ceil(block.keys.length / PAGE_SIZE) }));
}

/**
 * The blocks of the overview of the Application: the columns of the inputs, below the Units of Work, and the Units of Work when they
 * are more than a page. Those that are not are in no frame, so that a line of the inputs says which of them it leads to. A column is
 * a block as a kind is, and says what it is by the label that it has, which names the frame.
 */
export function overviewBlocks() {
  return S.rootLayout.columns
    .map((keys, column) => ({
      key: `@architecture|${column}`,
      column,
      kind: keys.length ? kindOfKey(keys[0]) : undefined,
      name: S.rootLayout.labels.find((label) => label.column === column)?.text,
      below: column !== unitsColumn,
      keys,
      pages: Math.ceil(keys.length / PAGE_SIZE),
    }))
    .filter(({ below, pages }) => pages > (below ? 0 : 1));
}

/** The blocks of the roots of the view that is shown: those of its kinds, or the columns of the overview. */
export const rootBlocks = () =>
  S.graphMode === "architecture" ? overviewBlocks() : blocksOf(rootKeys(S.graphMode), rootsKey(S.graphMode));

/** The page of a block that is shown. */
const pageOf = (block) => Math.min(S.pages.get(block.key) ?? 0, block.pages - 1);

/** The knots of a block that are on the page of it that is shown. */
export const onPage = (block) => block.keys.slice(pageOf(block) * PAGE_SIZE, (pageOf(block) + 1) * PAGE_SIZE);

/**
 * The knots that are not shown, as the blocks of knots are in pages: those that are not on the page of their block, and every
 * knot that hangs from one of them, to any depth, unless another that has it is shown: a knot that several have is shown while one
 * of them is. What is hidden is not drawn, is not active and is not framed, and there is no other notion of what is off its page
 * than this set, which a layout computes once. `kept` are the knots that the view is of, with the knots that hold them: they are
 * the subject of the view, so they are not off any page, whichever page they are on.
 */
export function hiddenOf(blocks, kept = []) {
  const subject = new Set(kept.flatMap((key) => [...pathKeys(key)]));
  const away = new Set(
    blocks.flatMap((block) => {
      const shown = new Set(onPage(block));
      return block.keys.filter((key) => !shown.has(key) && !subject.has(key));
    }),
  );
  if (!away.size) {
    return away;
  }
  // A knot is away when it is on a page that is not shown, or when every knot that has it is away.
  const gone = new Map();
  const isGone = (key) => {
    if (!gone.has(key)) {
      // A knot that is among those that have it, through a cycle, is not what keeps it.
      gone.set(key, false);
      // Roots have their own page. A consumer on a different page cannot hide them.
      const occurrence = hierarchy.get(key);
      gone.set(key, away.has(key) || (occurrence.parent !== null && holdersOf(occurrence).every(isGone)));
    }
    return gone.get(key);
  };
  return new Set([...hierarchy.keys()].filter(isGone));
}

/**
 * Where the knots lie that the open knot says, each at the side of it that its section says: the knots of a section together,
 * and the sections of one side one after the other, in the order of the table of the sections, so that none is over another.
 */
function sideCells(blocks) {
  const sides = { top: [], left: [], right: [], bottom: [], bottomLeft: [], bottomRight: [] };
  for (const block of blocks) {
    sides[sectionSides[block.section].side].push(block);
  }
  const points = sidePoints(
    Object.fromEntries(Object.entries(sides).map(([side, at]) => [side, at.map(({ keys }) => keys.length)])),
  );
  return new Map(
    Object.entries(sides).flatMap(([side, at]) =>
      at.flatMap(({ keys }) => keys).map((key, i) => [key, { ...points[side][i], z: 0, index: 0 }]),
    ),
  );
}

/**
 * Where the knots lie that lie below another that is open: those that it says by its sections at the sides of it, and the
 * others, which are in depth, as their kinds say: in a row when they are three or fewer, and else in blocks, one for each kind,
 * with those of a kind together so that a frame holds them and no other, below each other or side by side, whichever makes the
 * knots larger, and in pages when there are too many. The
 * first row of the knots in depth is where the label of the knots and the frame are clear of the open knot, and of the knots at
 * its sides when there are any. The knots of a block that is in pages lie on one plane, which is `index` 0.
 */
export function arrange(keys, setKey) {
  const around = sideCells(blocksOf(aroundKeys(keys, setKey), setKey)),
    below = depthKeys(keys, setKey),
    ordered = byKind(below, blockOfKey);
  if (!ordered.length) {
    return around;
  }
  const cells =
    ordered.length > 3
      ? kindPoints(ordered.map(blockOfKey), S.layoutAspect)
      : ordered.map((_, i) => ({ x: (i - (ordered.length - 1) / 2) * columnPitch, y: 0 }));
  // The label of the first row is above it, and is clear of the lowest of the knots at the sides, with the gap of a row.
  const lowest = Math.min(0, ...[...around.values()].map(({ y }) => y - tallestBox.worldHeight / 2));
  const top = Math.min(-firstRowDrop, lowest - rowPitch + tallestBox.worldHeight - labelRise),
    shift = top - Math.max(...cells.map((c) => c.y)),
    paged = new Set(blocksOf(below, setKey).flatMap((block) => (block.pages > 1 ? block.keys : [])));
  return new Map([
    ...around,
    ...ordered.map((key, i) => [key, { x: cells[i].x, y: cells[i].y + shift, index: paged.has(key) ? 0 : i }]),
  ]);
}

/**
 * From the cell of the first knot of a page to its last cell, in world units: the frame of a block that is in pages is around
 * all the cells of a page, whatever the number of the knots that it has, so that it is the same size on every page.
 */
const pageReach = {
  x: (pageGrid.columns - 1) * columnPitch,
  y: -(pageGrid.rows - 1) * rowPitch,
  z: 0,
};

/** All pages use the same bounds, including the last page when some cells are empty. */
export const pageCorner = (first) => add(first, pageReach);
export const pageCells = (first, box) => [
  { p: first, ...box },
  { p: pageCorner(first), ...box },
];

function pageBox(keys) {
  let tallest;
  for (const key of keys) {
    const box = boxOf(hierarchy.get(key));
    if (!tallest || box.worldHeight > tallest.worldHeight) {
      tallest = box;
    }
  }
  return tallest;
}

/**
 * Frames label groups and pages. The inputs that lie together are framed alike: when a kind of them has more than one knot, a kind
 * of a single knot has its frame too. Even a single caller needs the direction of its relationship.
 */
export function frameBlocks(blocks) {
  const counts = blocks.map(({ keys }) => keys.reduce((sum, key) => sum + standsForKey(key).count, 0));
  const isInput = ({ kind }) => inputKinds.has(kind);
  const inputsFramed = blocks.some((block, i) => isInput(block) && counts[i] > 1);
  return blocks.flatMap((block, i) => {
    if (
      !(
        block.unwired ||
        block.section === "usedBy" ||
        ((block.name || block.kind) && counts[i] > 1) ||
        (isInput(block) && inputsFramed)
      )
    ) {
      return [];
    }
    return [
      {
        key: block.key,
        kind: block.kind,
        name: block.name,
        below: block.below,
        keys: onPage(block),
        pageBox: block.pages > 1 ? pageBox(block.keys) : null,
        count: counts[i],
        pages: block.pages,
        page: pageOf(block),
      },
    ];
  });
}
