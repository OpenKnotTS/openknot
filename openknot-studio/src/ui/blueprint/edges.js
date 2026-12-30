import { knotType, hierarchy, metaOf, sectionSides } from "./model.js";
import { S } from "./state.js";

export const edgeMap = new Map();

/**
 * The direction of the link between an open knot and a knot that it says by a section, as that section says it: `out` when the
 * flow is from the open knot to the knot, `in` when it is from the knot to the open knot, and nothing when the link is
 * structural, which has no direction. The same table says where the knots lie, so that a section is one thing everywhere.
 */
export const flowOf = (edge) => edge.flow ?? sectionSides[metaOf(edge.b, edge.pipeline ?? edge.a)?.section]?.flow;

export function ensureEdge(a, b, kind = "tree", pipeline) {
  // A link between siblings describes only the exposure that ordered them.
  const key = pipeline ? JSON.stringify([pipeline, a, b]) : a + ">" + b;
  if (!edgeMap.has(key)) {
    edgeMap.set(key, { a, b, kind, pipeline });
  }
  return edgeMap.get(key);
}

// Guarded exposures execute their guard before invoking the next unit.
// The guard and Flow (or Action) remain sibling nodes in the hierarchy.
export function roleExposure(o) {
  return !!o && S.N[o.id].type === knotType.expose && o.children.length > 0 && o.children.length <= 3;
}

export function childEdges(o) {
  const after = S.N[o.id].after;
  if (!after) {
    return o.children.map((key) => [o.key, key, "tree"]);
  }
  const keys = new Map(o.children.map((key) => [hierarchy.get(key).id, key]));
  return o.children.map((key) => {
    const previous = keys.get(after[hierarchy.get(key).id]);
    return [previous ?? o.key, key, "sequence"];
  });
}

// Each binding references an existing architecture occurrence, not a new execution step.
export const bindingKeys = new Map();
