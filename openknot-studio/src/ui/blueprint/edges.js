import { hierarchy } from "./model.js";
import { S } from "./state.js";

export const edgeMap = new Map();

export function ensureEdge(a, b, kind = "tree", pipeline) {
  // A link between siblings describes only the exposure that ordered them.
  const key = pipeline ? JSON.stringify([pipeline, a, b]) : a + ">" + b;
  if (!edgeMap.has(key)) {
    edgeMap.set(key, { a, b, kind, pipeline });
  }
  return edgeMap.get(key);
}

// A guarded exposure runs its guards before its handler, and both are below it as siblings.
export function roleExposure(o) {
  return !!o && S.N[o.id].kind === "expose" && o.children.length > 0 && o.children.length <= 3;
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
