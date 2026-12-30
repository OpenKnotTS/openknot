import { texts } from "../../texts/index.ts";
import { labelRise } from "../knot-size.ts";
import { overviewLayout } from "../layout-grid.ts";
import { bindingKeys, childEdges, edgeMap, ensureEdge } from "./edges.js";
import { groupedRoots, layoutOf } from "./groups.js";
import { registerLens, registerSaid } from "./lenses.js";
import { graphKey, hierarchy, isUow, join, occurrences } from "./model.js";
import { S } from "./state.js";

/**
 * The Application has one occurrence of each knot: below the first that has it, or as a root when it is one. What else has it
 * below it is joined to it (`joiners`): it lists the knot among its children, and the line to it is a line of its own.
 */
function register(id, key, parent, root, level, homes, joins) {
  const held = S.rootLayout.members[id];
  const o = { id, key, parent, root, level, children: [], members: [] };
  hierarchy.set(key, o);
  homes.set(id, key);
  for (const child of held ?? S.N[id].children) {
    if (isUow(child)) {
      continue;
    }
    const home = homes.get(child);
    if (home) {
      o.children.push(home);
      joins.push([home, key]);
    } else {
      const childKey = key + "/" + child;
      o.children.push(childKey);
      register(child, childKey, key, root, level + 1, homes, joins);
    }
  }
  if (held) {
    o.members = o.children;
  }
  return o;
}

/** The columns of the overview, laid out as wide as the view is: where the knots, the labels and the plugs lie. */
function layOutOverview() {
  const { sides, columns } = overviewLayout(S.rootLayout.columns, S.layoutAspect);
  const positions = new Map(S.rootLayout.nodes.map(({ id, p }) => [id, p]));
  for (const [column, { middle, top, nodes }] of columns.entries()) {
    nodes.forEach(({ id, p }) => Object.assign(positions.get(id), p));
    const label = S.rootLayout.labels.find((candidate) => candidate.column === column);
    if (label) {
      Object.assign(label.p, { x: middle, y: top + labelRise, z: nodes[0].p.z });
    }
  }
  // The plugs wait on either side of the columns.
  for (const node of S.rootLayout.nodes.filter(({ id }) => S.infrastructure[id])) {
    node.p.x = (S.infrastructure[node.id].side === "input" ? -1 : 1) * sides;
  }
  for (const label of S.rootLayout.labels.filter(({ column }) => column === undefined)) {
    label.p.x = Math.sign(label.p.x) * sides;
  }
}

export function groupViews() {
  const roots = Object.fromEntries(Object.entries(S.graphLayouts).map(([mode, lens]) => [mode, groupedRoots(lens)]));
  return { roots, signature: layoutOf(roots) };
}

export function build({ roots, signature } = groupViews()) {
  for (const map of [hierarchy, occurrences, edgeMap, bindingKeys, S.sprites]) {
    map.clear();
  }
  layOutOverview();
  // A root is where its knot is, whichever knot has it below it.
  const homes = new Map(S.rootLayout.nodes.map(({ id }) => [id, id]));
  const joins = [];
  for (const r of S.rootLayout.nodes) {
    register(r.id, r.id, null, r.id, 0, homes, joins);
  }
  for (const [home, key] of joins) {
    join(home, key);
  }
  S.lensRoots = roots;
  for (const mode of Object.keys(roots)) {
    const known = {
      homes: new Map(S.lensRoots[mode].map(({ id }) => [id, graphKey(mode, id)])),
      joins: [],
      later: [],
    };
    for (const r of S.lensRoots[mode]) {
      registerLens(mode, r, null, r.id, 0, known);
    }
    registerSaid(mode, known);
  }
  S.groupsSignature = signature;
  for (const o of hierarchy.values()) {
    const entries = occurrences.get(o.id) ?? [];
    entries.push(o);
    occurrences.set(o.id, entries);
    // The knots that a composition holds are in its frame: no line leads from it to each of them.
    if (!o.alternate && !o.members.length) {
      for (const [a, b, kind] of childEdges(o)) {
        ensureEdge(a, b, kind, a === o.key ? undefined : o.key);
      }
    }
  }
  // A Unit of Work has the inputs that run in it below it when it is open, and they stay in their columns, each with its line to it.
  for (const [input, unit] of S.rootLayout.edges) {
    ensureEdge(input, unit, "scope");
    hierarchy.get(unit).children.push(input);
    join(input, unit, undefined, false);
  }
  /** The line to a knot of a view from the knot that has it below it, or from the knot of that one that it follows. */
  const lensLine = (from, o, meta) => {
    // A knot that follows another of the same open knot, as a view follows its handler, has its line from that knot.
    const after = meta.after && hierarchy.get(from).children.find((key) => hierarchy.get(key).id === meta.after);
    const e = ensureEdge(after ?? from, o.key, "lens-binding", after ? from : undefined);
    e.label = meta.relation ?? texts.engine.contains;
    e.reverse = meta.section === "usedBy";
    e.lens = o.alternate;
  };
  for (const o of hierarchy.values()) {
    // The knots that a group holds are in its frame: no line leads from the group to each of them.
    if (o.alternate && o.parent && !hierarchy.get(o.parent).members.includes(o.key)) {
      lensLine(o.parent, o, o.lensMeta);
    }
    for (const { key, meta } of o.joiners ?? []) {
      if (o.alternate) {
        lensLine(key, o, meta);
      }
    }
  }
  // The knots of a lens that is `childless`, which has no knot below the open knot, are linked as the graph links them: each
  // relation is a line with its name, in a solid line, whether it says a flow or not, and the lines that the knots of a frame have
  // with one end are drawn as one (see scene/layout.js).
  for (const [mode, { links = [] }] of Object.entries(S.graphLayouts)) {
    for (const { from, to, label, flow, removed } of links) {
      const e = ensureEdge(graphKey(mode, from), graphKey(mode, to), "lens-binding");
      Object.assign(e, { label, lens: mode, flow, removed });
    }
  }
  for (const [id, b] of Object.entries(S.bindingByUnit)) {
    const unitKey = b.root + "/" + id;
    const ports = (occurrences.get(b.port) ?? []).filter((o) => !o.alternate && !o.reference).map((o) => o.key);
    bindingKeys.set(id, ports);
    for (const key of ports) {
      ensureEdge(unitKey, key, "implementation");
      ensureEdge(b.root, key, "plug-reference");
    }
  }
}
