import { texts } from "../../../texts/index.ts";
import { childZ, columnPitch, markerWorld, rowPitch } from "../../knot-size.ts";
import { edgeMap, roleExposure } from "../edges.js";
import { arrange, blocksOf, frameBlocks, hiddenOf, onPage } from "../kind-blocks.js";
import { holdersOf, knotType, hierarchy, isUow, ofView, unsaid } from "../model.js";
import { reviewStatus } from "../review-status.js";
import { S } from "../state.js";
import { countsOf, levelOf, windowLevel } from "./levels.js";
import { layerCount, lifted } from "./rule.js";
import { applicationView } from "./view-application.js";
import { categoryView } from "./view-category.js";

function offsets(owner, expanded) {
  const children = owner.children;
  if (expanded) {
    const pipeline = !owner.alternate && roleExposure(owner);
    const cells = pipeline ? null : arrange(children, owner.key);
    return children.map((key, i) => {
      if (pipeline) {
        return { x: 0, y: -3.55 - i * 3.4, lift: 0 };
      }
      const { x, y, z, index } = cells.get(key);
      return { x, y, lift: z ?? (S.N[owner.id].type === knotType.expose && !owner.alternate ? 0 : childZ(index)) };
    });
  }
  return children.map((_, i) => ({
    x:
      (i - (children.length - 1) / 2) * Math.min(fan.step, fan.span / Math.max(1, children.length - 1)) +
      (children.length === 1 ? fan.alone : 0),
    y: -fan.below - (i % 2) * fan.stagger,
    lift: 0,
  }));
}

/**
 * How the knots below a closed knot lie behind it: in a row a little below it, wider than it so that they show around it, and
 * within about half a cell of the grid, so that, spread as the layer behind is, each stays nearer its knot than the knot beside it.
 */
const fan = {
  span: columnPitch * 0.7,
  step: columnPitch * 0.35,
  below: rowPitch * 0.2,
  stagger: rowPitch * 0.12,
  alone: 0.28,
};

const add = (a, b) => ({ x: a.x + b.x, y: a.y + b.y, lift: a.lift + b.lift });
const pairKey = (a, b) => JSON.stringify([a, b].sort());

/**
 * The ends that the lines of the knots of each frame (`frameOf`, by knot) are gathered to: each knot or frame outside it that two
 * or more of its knots have a line with, either way, or its only knot has, which is a frame when the knot at the far end is in one.
 */
function hubsOf(edges, frameOf) {
  const ends = new Map();
  const far = (key) => frameOf.get(key)?.key ?? key;
  for (const { a, b } of edges) {
    for (const [own, other] of [
      [a, b],
      [b, a],
    ]) {
      const frame = frameOf.get(own);
      if (frame && far(other) !== frame.key) {
        const reach = ends.get(frame.key) ?? new Map();
        reach.set(far(other), (reach.get(far(other)) ?? new Set()).add(own));
        ends.set(frame.key, reach);
      }
    }
  }
  return (frame) =>
    new Set(
      [...(ends.get(frame.key) ?? [])].flatMap(([end, members]) =>
        members.size > 1 || frame.keys.length === 1 ? [end] : [],
      ),
    );
}

/**
 * The lines of a view: a line of a knot in a frame is from the frame when the frame gathers its lines to the far end, and to a
 * frame when that frame gathers its lines to this one, so that the lines that the knots of a frame have with one end are one line.
 * The line says the relation that all of them are, and its kind's own when they are not one; it is of a relation that a plan takes
 * away when any of them are, and leads to the step of a narration when any of them does.
 */
function routedLinks(edges, frameOf) {
  const far = (key) => frameOf.get(key)?.key ?? key;
  const end = (key, other) => {
    const frame = frameOf.get(key);
    return frame?.hubs.has(far(other)) ? frame.key : key;
  };
  const { id, from } = S.narration?.steps[S.narration.at] ?? {};
  const isTold = ({ a, b }) => {
    const ends = [a, b].map((key) => hierarchy.get(key).id);
    return from !== undefined && ends.includes(from) && ends.includes(id);
  };
  const links = new Map();
  for (const edge of edges) {
    const a = end(edge.a, edge.b),
      b = end(edge.b, edge.a);
    const key = a === edge.a && b === edge.b ? JSON.stringify([a, b]) : pairKey(a, b);
    const same = links.get(key);
    if (a === b) {
      continue;
    }
    if (!same) {
      links.set(key, { ...edge, source: edge.a, destination: edge.b, a, b, told: isTold(edge) });
    } else {
      same.label = same.label === edge.label ? same.label : null;
      same.removed ||= edge.removed;
      same.told ||= isTold(edge);
    }
  }
  return links;
}

export function describeView() {
  const focus = hierarchy.get(S.current.key);
  return S.graphMode === "architecture" ? applicationView(focus) : categoryView(focus);
}

export function layoutScene(view) {
  const application = S.graphMode === "architecture";
  const { expanded } = view;
  // Only shared children on the open knot's current page override their home page.
  const open = view.focus && hierarchy.get(view.focus);
  const brought = new Set(
    open?.children.length ? view.blocks.flatMap(onPage).filter((key) => hierarchy.get(key).parent !== open.key) : [],
  );
  const hidden = hiddenOf(
    [...view.overview, ...[...expanded].flatMap((key) => blocksOf(hierarchy.get(key).children, key))],
    [...view.subject, ...brought],
  );
  const facing = new Set(view.shown.filter((key) => !hidden.has(key)));
  S.facing = facing;
  const marked = new Set();
  const markedPaths = new Set();
  for (const o of hierarchy.values()) {
    if (ofView(o) && reviewStatus(o.id)) {
      marked.add(o.key);
      for (let ancestor = o; ancestor && !markedPaths.has(ancestor.key); ancestor = hierarchy.get(ancestor.parent)) {
        markedPaths.add(ancestor.key);
      }
    }
  }

  const rootPositions = new Map(view.roots);
  const positions = new Map();
  function childOffset(owner, key) {
    let offsetsByKey = positions.get(owner.key);
    if (!offsetsByKey) {
      const list = offsets(owner, expanded.has(owner.key));
      offsetsByKey = new Map(owner.children.map((child, i) => [child, list[i]]));
      positions.set(owner.key, offsetsByKey);
    }
    return offsetsByKey.get(key);
  }
  function basePosition(key) {
    const root = rootPositions.get(key);
    if (root) {
      return lifted(root);
    }
    const o = hierarchy.get(key),
      parent = hierarchy.get(o.parent);
    return add(basePosition(parent.key), childOffset(parent, key));
  }
  const moved = new Map([...view.overrides].map(([key, offset]) => [key, add(basePosition(offset.key), offset)]));
  // The open knot lays the knots that it has below it where it says, whoever else has them too: those that it brings, and those
  // that are in front of it.
  const origin = open && (moved.get(open.key) ?? basePosition(open.key));
  if (open && !moved.has(open.key)) {
    moved.set(open.key, origin);
  }
  for (const key of open?.children ?? []) {
    if ((brought.has(key) || facing.has(key)) && !moved.has(key)) {
      moved.set(key, add(origin, childOffset(open, key)));
    }
  }
  const slots = new Map();
  // First, which knots are laid out and in which layer, and which of the knots laid out have each: a knot that several have is in
  // the layer behind the furthest of them. A knot is reached by the knots that have it, and by none that only says it.
  const levels = new Map();
  const holders = new Map();
  const stack = new Set();
  const sharedHolders = new Map();
  function heldBy(child, key) {
    const node = hierarchy.get(child);
    if (node.parent === key) {
      return true;
    }
    if (!sharedHolders.has(child)) {
      sharedHolders.set(child, new Set(holdersOf(node)));
    }
    return sharedHolders.get(child).has(key);
  }
  // The roots are in the layer that the view puts them in, and so is what the open knot brings: no knot that has one lays it deeper.
  const pinned = new Map([
    ...view.roots.map(([key]) => [key, levelOf(key, 0, hierarchy.get(key).parent, facing, expanded)]),
    ...Array.from(brought, (key) => [key, 0]),
  ]);
  function reach(key, below, via) {
    const level = pinned.get(key) ?? below;
    if (hidden.has(key) || stack.has(key)) {
      return;
    }
    const layer = windowLevel(level, marked.has(key));
    if (layer === null && !markedPaths.has(key) && !expanded.has(key)) {
      return;
    }
    // A knot that is on the way down to what has it is not what lays it out.
    if (via !== undefined) {
      holders.set(key, (holders.get(key) ?? new Set()).add(via));
    }
    if (levels.get(key) >= level) {
      return;
    }
    levels.set(key, level);
    if (level < layerCount - 1 || markedPaths.has(key) || expanded.has(key)) {
      stack.add(key);
      for (const child of hierarchy.get(key).children) {
        if (heldBy(child, key)) {
          reach(child, levelOf(child, level, key, facing, expanded), key);
        }
      }
      stack.delete(key);
    }
  }
  for (const [key, level] of pinned) {
    reach(key, level);
  }
  // Then each knot is laid out where its place says, after all the knots that have it. The knots that the view puts (the roots, what
  // the open knot brings and has in front of it, the knots of the way down to it) are first, then the knots of a layer, those that
  // more knots have first, and the others in the order of the graph. No knot lies over another of its layer: it lies at the nearest
  // place to the one that it asks for that is clear of the dots that are there, and the places are tried in the same order every
  // time, so that a view is the same when it is laid out again.
  const graphOrder = new Map();
  for (const key of hierarchy.keys()) {
    if (levels.has(key)) {
      graphOrder.set(key, graphOrder.size);
    }
  }
  const where = new Map();
  const puts = new Map(
    [...levels.keys()].flatMap((key) => {
      const p = moved.get(key) ?? (rootPositions.has(key) ? lifted(rootPositions.get(key)) : undefined);
      return p ? [[key, p]] : [];
    }),
  );
  const put = (key) => puts.get(key);
  const none = new Set();
  const holding = (key) => holders.get(key) ?? none;
  /** The place that a knot asks for: behind the knot that has it, or in the middle of those that have it. */
  const asked = (key) => {
    const having = [...holding(key)].filter((holder) => where.has(holder));
    if (having.length === 1) {
      const holder = hierarchy.get(having[0]);
      return add(where.get(holder.key), childOffset(holder, key));
    }
    const mean = (field) => having.reduce((sum, holder) => sum + where.get(holder)[field], 0) / having.length;
    return { x: mean("x"), y: mean("y") - fan.below, lift: mean("lift") };
  };
  // The dots of each layer, by the cell of a dot's size that each is in: the dots that a place is too near to are in the cells next to it.
  const grid = new Map();
  const cell = (v) => Math.floor(v / markerWorld);
  const dotsIn = (layer, cx, cy) => grid.get(layer)?.get(`${cx},${cy}`) ?? [];
  const take = (layer, p) => {
    const cells = grid.get(layer) ?? new Map();
    const key = `${cell(p.x)},${cell(p.y)}`;
    const points = cells.get(key) ?? [];
    points.push(p);
    cells.set(key, points);
    grid.set(layer, cells);
  };
  const clear = (layer, { x, y }) => {
    for (let cx = cell(x) - 1; cx <= cell(x) + 1; cx++) {
      for (let cy = cell(y) - 1; cy <= cell(y) + 1; cy++) {
        if (dotsIn(layer, cx, cy).some((dot) => Math.hypot(dot.x - x, dot.y - y) < markerWorld)) {
          return false;
        }
      }
    }
    return true;
  };
  const clearOf = (p, layer) => {
    for (let ring = 0; ; ring++) {
      const around = ring ? 6 * ring : 1;
      for (let at = 0; at < around; at++) {
        const angle = (2 * Math.PI * at) / around;
        const q = {
          ...p,
          x: p.x + Math.cos(angle) * ring * markerWorld,
          y: p.y + Math.sin(angle) * ring * markerWorld,
        };
        if (clear(layer, q)) {
          return q;
        }
      }
    }
  };
  const lay = (key) => {
    const level = levels.get(key),
      o = hierarchy.get(key),
      layer = windowLevel(level, marked.has(key)),
      shown = layer !== null && (marked.has(key) || (view.eligible(o, facing) && !unsaid(key, facing)));
    let p = put(key);
    if (!p) {
      p = asked(key);
      if (shown && level > 0 && !expanded.has(key)) {
        p = clearOf(p, layer);
      }
    }
    where.set(key, p);
    if (shown) {
      slots.set(key, { ...p, level: layer });
      take(layer, p);
    }
  };
  const ready = (key) => !!put(key) || [...holding(key)].every((holder) => where.has(holder));
  const earlier = (a, b) =>
    Number(!put(a)) - Number(!put(b)) ||
    levels.get(a) - levels.get(b) ||
    holding(b).size - holding(a).size ||
    graphOrder.get(a) - graphOrder.get(b);
  for (let waiting = [...levels.keys()].sort(earlier); waiting.length;) {
    const rest = [];
    for (const key of waiting) {
      if (ready(key)) {
        lay(key);
      } else {
        rest.push(key);
      }
    }
    // Knots that have each other are laid out from the one that was reached first, which has a knot that is laid out.
    const first =
      rest.length === waiting.length && rest.find((key) => [...holding(key)].some((holder) => where.has(holder)));
    if (first) {
      lay(first);
    }
    waiting = rest.filter((key) => key !== first);
  }

  const edges = [...edgeMap]
    .flatMap(([key, edge]) => (view.keepEdge(edge, key, facing) ? [edge] : []))
    .concat(view.extraEdges)
    .filter(({ a, b, pipeline }) => {
      if (pipeline && facing.has(a) && facing.has(b) && pipeline !== view.focus) {
        return false;
      }
      return slots.has(a) && slots.has(b);
    });
  const frames = frameBlocks(view.blocks).flatMap((block) => {
    const keys = block.keys.filter((key) => slots.has(key));
    if (!keys.length) {
      return [];
    }
    return [
      {
        ...block,
        keys,
        // The knot that the cells of a frame in pages hang from, which the drawing, the fit and the label of the frame all read.
        pageStart: block.pages > 1 ? keys[0] : null,
        style: "kind",
        label: texts.engine.frameLabel(block.name ?? texts.blueprint.plural[block.kind], block.count),
      },
    ];
  });
  const frameOf = new Map(frames.flatMap((frame) => frame.keys.map((key) => [key, frame])));
  const hubs = hubsOf(edges, frameOf);
  for (const frame of frames) {
    frame.hubs = hubs(frame);
  }
  if (application) {
    for (const key of facing) {
      const o = hierarchy.get(key);
      if (!o.parent && isUow(o.id) && slots.has(key)) {
        frames.push({ key: key + "|scope", style: "scope", keys: [key] });
      }
      if (S.N[o.id].type !== knotType.expose || !slots.has(key)) {
        continue;
      }
      const children = new Set(o.children.filter((child) => facing.has(child) && slots.has(child)));
      if (children.size) {
        frames.push({
          key: key + "|pipeline",
          style: "pipeline",
          label: texts.engine.pipeline,
          caption: texts.engine.stages(o.children.length),
          keys: [key, ...children],
          inner: frames.filter((frame) => frame.keys.every((member) => children.has(member))).map(({ key }) => key),
        });
      }
    }
  }
  frames.push(...view.frames);
  const labels = [...view.labels, ...(view.finishLabels?.(slots, frames) ?? [])];
  return { slots, counts: countsOf(slots), links: routedLinks(edges, frameOf), frames, labels };
}
