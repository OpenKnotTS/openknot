import { texts } from "../../texts/index.ts";
import { nodeLayer } from "./dom.js";
import { groupedRoots, groupsOf } from "./groups.js";
import {
  behaviorView,
  implementationFocus,
  lensWorldLayout,
  pairedExposure,
  registerLens,
  sideBindings,
} from "./lenses.js";
import { V, add } from "./math.js";
import { cardType, hierarchy, isUow, pathUow, templateChildren, typedError } from "./model.js";
import { ancestorsOf, occurrenceIn } from "./navigation.js";
import { marking, reviewStatus, reviewStatusEnabled } from "./review.js";
import { applyScene } from "./scene.js";
import { S } from "./state.js";

function register(id, key, parent, root, level) {
  const reference = !!parent && S.references.has(hierarchy.get(parent)?.id + ">" + id);
  const o = {
    id,
    key,
    parent,
    root,
    level,
    reference,
    children: [],
    p: V(),
    end: V(),
    alpha: 0,
    domMix: 0,
    blur: 1,
    wanted: false,
    el: null,
  };
  hierarchy.set(key, o);
  S.sceneNodes.set(key, o);
  // References are leaf occurrences that navigate to the original component.
  // In particular a UoW may be referenced from Outbox without copying its tree.
  if (!reference) {
    for (const child of templateChildren(id)) {
      if (isUow(child) && !S.references.has(id + ">" + child)) {
        continue;
      }
      const childKey = key + "/" + child;
      o.children.push(childKey);
      register(child, childKey, key, root, level + 1);
    }
  }
  return o;
}

export const edgeMap = new Map();

function ensureEdge(a, b, kind = "tree") {
  const key = a + ">" + b;
  if (!edgeMap.has(key)) {
    edgeMap.set(key, { a, b, kind, strength: 0, active: 0 });
  }
  return edgeMap.get(key);
}

// Guarded exposures execute their guard before invoking the next unit.
// The guard and Flow (or Action) remain sibling nodes in the hierarchy.
export function roleExposure(o) {
  return !!o && S.N[o.id].type === cardType.expose && o.children.length > 0 && o.children.length <= 3;
}

function guardedExposure(o) {
  return (
    S.N[o.id].type === cardType.expose &&
    o.children.length >= 2 &&
    S.N[hierarchy.get(o.children[0]).id].type === cardType.guard
  );
}

function childEdges(o) {
  if ([cardType.listener, cardType.scheduler].includes(S.N[o.id].type) && o.children.length === 2) {
    return [
      [o.key, o.children[0], "tree"],
      [o.children[0], o.children[1], "sequence"],
    ];
  }
  if (guardedExposure(o)) {
    return [[o.key, o.children[0], "sequence"], ...o.children.slice(1).map((k, i) => [o.children[i], k, "sequence"])];
  }
  return o.children.map((k) => [o.key, k, "tree"]);
}

// Each binding references an existing architecture occurrence, not a new execution step.
export const bindingKeys = new Map();

export function build() {
  for (const map of [hierarchy, S.sceneNodes, edgeMap, bindingKeys, S.contextSprites]) {
    map.clear();
  }
  for (const r of S.rootLayout.nodes) {
    register(r.id, r.id, null, r.id, 0);
  }
  S.lensRoots = {};
  for (const [mode, lens] of Object.entries(S.graphLayouts)) {
    S.lensRoots[mode] = groupedRoots(mode, lens);
    for (const r of S.lensRoots[mode]) {
      registerLens(mode, r, null, r.id, 0, r.p);
    }
  }
  S.groupsSignature = groupsOf(S.lensRoots);
  for (const o of hierarchy.values()) {
    if (!o.alternate) {
      for (const [a, b, kind] of childEdges(o)) {
        ensureEdge(a, b, kind);
      }
    }
  }
  for (const [a, b] of S.rootLayout.edges) {
    ensureEdge(a, b, "scope");
  }
  for (const o of hierarchy.values()) {
    if (o.alternate && o.parent) {
      const e = ensureEdge(o.parent, o.key, "lens-binding");
      e.label = o.lensMeta.relation || texts.engine.contains;
      e.lens = o.alternate;
    }
  }
  for (const [id, b] of Object.entries(S.bindingByUnit)) {
    const unitKey = b.root + "/" + id;
    const ports = [...hierarchy.values()]
      .filter((o) => o.id === b.port && !o.alternate && !o.reference)
      .map((o) => o.key);
    bindingKeys.set(id, ports);
    for (const key of ports) {
      ensureEdge(unitKey, key, "implementation");
      ensureEdge(b.root, key, "plug-reference");
    }
  }
}

// Positions are relative to the parent in 3D, never calculated from screen
// bounds. A collapsed child is inside/behind its parent's silhouette.
function childOffset(parent, i, expanded) {
  const n = parent.children.length;
  if (expanded) {
    // A dedicated exposure pipeline, all stages on one plane. Its nodes
    // still originate from their persistent collapsed world positions.
    if (roleExposure(parent)) {
      return V(0, [-3.55, -6.95, -10.35][i], 0);
    }
    let x, y;
    if (n > 3) {
      const leftCount = Math.ceil(n / 2),
        left = i < leftCount,
        count = left ? leftCount : n - leftCount,
        j = left ? i : i - leftCount;
      x = left ? -7.4 : 7.4;
      y = ((count - 1) / 2 - j) * 2.8;
    } else {
      x = (i - (n - 1) / 2) * 6.7;
      y = isUow(parent.id) ? -4.3 : -3.9;
    }
    return V(x, y, S.N[parent.id].type === cardType.expose ? 0 : -9.0 - (i % 2) * 0.85);
  }
  // A small stagger provides parallax, not a separate row of cards.
  const centered = i - (n - 1) / 2;
  return V(
    n === 1 ? 0.28 : centered * Math.min(1.85, 4.2 / Math.max(1, n - 1)),
    -0.72 + (i % 2 ? -0.3 : 0.15),
    guardedExposure(parent) ? -11.5 : -11.5 - i * 1.15,
  );
}

// Keep the persistent scope inside the camera's composition at every depth.
export function scopeOffset(focus) {
  return V(7.15, roleExposure(focus) ? 0.45 : focus.children.length > 3 ? 3.55 : 2.05, -3.1);
}

export function pathKeys(key) {
  const set = new Set();
  for (let o = hierarchy.get(key); o; o = o.parent ? hierarchy.get(o.parent) : null) {
    set.add(o.key);
  }
  return set;
}

export function worldLayout() {
  if (S.graphMode !== "architecture") {
    return lensWorldLayout();
  }
  const expanded = S.current.key ? pathKeys(S.current.key) : new Set();
  const focus = S.current.key ? hierarchy.get(S.current.key) : null;
  const side = implementationFocus(focus),
    sideUnits = side ? sideBindings(focus) : [];
  const paired = pairedExposure(focus);
  if (paired) {
    expanded.add(paired.key);
  }
  const hideScope =
    behaviorView(focus) ||
    !!side ||
    (!!focus && [cardType.topic, cardType.broadcast, cardType.application].includes(S.N[focus.id].type));
  const active = new Set(
    focus
      ? side
        ? [focus.root, ...sideUnits.flatMap((b) => [b.unitKey, b.portKey]), ...(paired?.children || [])]
        : [focus.key, ...focus.children]
      : S.rootLayout.nodes.filter((n) => !S.infrastructure[n.id]).map((n) => n.id),
  );
  const positions = new Map();
  function place(key, p) {
    const o = hierarchy.get(key);
    positions.set(key, p);
    o.children.forEach((c, i) => place(c, add(p, childOffset(o, i, expanded.has(key)))));
  }
  for (const r of S.rootLayout.nodes) {
    // Clicking an already relocated UoW focuses it where it actually was.
    const p = focus?.key === r.id && isUow(r.id) ? S.current.anchor : r.p;
    place(r.id, p);
  }
  let scope = null;
  if (side && paired) {
    // Keep the exposure as a complete, expanded stack. The router approaches
    // from its side bay; both families travel continuously to a shared plane.
    const original = positions.get(paired.key);
    const port = add(original, V(2.4, 0, 0));
    const center = add(port, V(-9.5, -1.55, 0));
    S.current.anchor = { ...center };
    place(paired.key, port);
    place(focus.root, center);
    for (const b of sideUnits) {
      place(b.unitKey, add(center, V(0, -3.85, 0)));
    }
    for (const r of S.rootLayout.nodes) {
      if (r.id === paired.root || r.id === focus.root) {
        continue;
      }
      const p = positions.get(r.id);
      place(r.id, V(p.x, p.y, Math.min(p.z, port.z - 24)));
    }
  } else if (side) {
    const center = positions.get(focus.root);
    // The camera travels sideways to the existing plug. The selected port
    // and its procedure then unfold inside a shared implementation frame.
    // All objects reuse their previous world positions during the animation.
    S.current.anchor = { ...center };
    place(focus.root, center);
    sideUnits.forEach((b, i) => {
      const x = (i - (sideUnits.length - 1) / 2) * 6.65;
      const p = add(center, V(x, -3.35, 0));
      place(b.unitKey, p);
      place(b.portKey, add(p, V(0, -3.45, 0)));
    });
    const keep = new Set([focus.root, ...sideUnits.map((b) => hierarchy.get(b.portKey).root)]);
    for (const r of S.rootLayout.nodes) {
      if (keep.has(r.id)) {
        continue;
      }
      const p = positions.get(r.id);
      place(r.id, V(p.x, p.y, Math.min(p.z, center.z - 24)));
    }
  } else if (focus) {
    S.current.anchor = { ...positions.get(focus.key) };
    scope = hideScope ? null : pathUow(focus.root) || pathUow(focus.id);
    if (scope && !isUow(focus.root)) {
      active.add(scope);
      place(scope, add(S.current.anchor, scopeOffset(focus)));
      ensureEdge(focus.key, scope, "scope");
    }
    // Move entire unrelated root families back as a group. Their local
    // parent-child transforms remain unchanged and interpolate continuously.
    for (const r of S.rootLayout.nodes) {
      if (r.id === focus.root || r.id === scope) {
        continue;
      }
      const p = positions.get(r.id);
      place(r.id, V(p.x, p.y, Math.min(p.z, S.current.anchor.z - 24)));
    }
    // In an expanded exposure, keep both side bays in the camera's field of
    // view, but on a recessed plane. Their cards are cached ghost sprites.
    if (S.N[focus.id].type === cardType.expose) {
      for (const bay of ["input", "output"]) {
        const roots = Object.keys(S.infrastructure).filter((id) => S.infrastructure[id].side === bay);
        roots.forEach((id, i) =>
          place(id, add(S.current.anchor, V((bay === "input" ? -1 : 1) * 11.3, -2.0 - i * 3.45, -14))),
        );
      }
    }
  }
  const preview = new Set();
  for (const key of active) {
    for (const c of hierarchy.get(key).children) {
      if (!active.has(c)) {
        preview.add(c);
      }
    }
  }
  const desired = new Map();
  for (const [key, o] of hierarchy) {
    if (o.alternate) {
      desired.set(key, { p: o.home, alpha: 0, blur: 1, front: false });
      continue;
    }
    const front = active.has(key),
      next = preview.has(key),
      ancestor = expanded.has(key) && !front;
    let alpha, blur;
    if (front) {
      alpha = !focus && S.infrastructure[o.id] ? 0.79 : 1;
      blur = 0;
    } else if (next) {
      alpha = focus ? 0.46 : 0.65;
      blur = focus ? 0.6 : 0.15;
    } else if (!focus) {
      alpha = o.level === 2 ? 0.24 : 0.12;
      blur = 0.95;
    } else if (ancestor) {
      alpha = 0.18;
      blur = 1;
    } else {
      alpha = o.level === 0 ? 0.22 : o.level === 1 ? 0.13 : 0.07;
      blur = 1;
    }
    // Infrastructure is visible as a subdued, out-of-focus layer until its
    // own implementation is opened. Never make a background plug a DOM card.
    if (S.infrastructure[o.root] && !front) {
      if (o.level === 0) {
        const relevant = focus && S.plugByPort[focus.id]?.root === o.id;
        alpha = !focus ? 0.83 : relevant ? 0.85 : side ? 0.29 : 0.58;
        blur = !focus ? 0.42 : relevant ? 0.46 : 0.77;
      } else if (!focus || S.N[focus.id].type === cardType.expose) {
        alpha = 0.22;
        blur = 0.85;
      }
    }
    if (hideScope && isUow(o.root) && o.root !== focus?.root) {
      alpha = 0;
      blur = 1;
    }
    if (!S.reviewMode && o.reference && !front && !next) {
      alpha = 0;
      blur = 1;
    }
    // A typed error has a real world-space occurrence, but outside its own
    // focus/parent focus it is entirely hidden.
    // Review retains its original assessed-node visibility rules.
    desired.set(key, { p: positions.get(key), alpha, blur, front });
  }
  const activeEdges = new Set();
  if (!focus) {
    for (const [a, b] of S.rootLayout.edges) {
      activeEdges.add(a + ">" + b);
    }
  } else if (side) {
    for (const b of sideUnits) {
      activeEdges.add(b.root + ">" + b.unitKey);
      activeEdges.add(b.unitKey + ">" + b.portKey);
    }
    if (paired) {
      for (const [a, b] of childEdges(paired)) {
        activeEdges.add(a + ">" + b);
      }
    }
  } else {
    for (const [a, b] of childEdges(focus)) {
      activeEdges.add(a + ">" + b);
    }
    if (scope) {
      activeEdges.add(focus.key + ">" + scope);
    }
  }
  for (const [key, e] of edgeMap) {
    const a = desired.get(e.a),
      b = desired.get(e.b),
      on = activeEdges.has(key);
    e.endActive = on ? 1 : 0;
    if (
      !S.reviewMode &&
      ((typedError(hierarchy.get(e.a).id) && !a.alpha) || (typedError(hierarchy.get(e.b).id) && !b.alpha))
    ) {
      e.endStrength = 0;
      e.endActive = 0;
      continue;
    }
    // Scope links created in a focus state are not shown outside that state.
    const baseScope = e.kind === "scope" && S.rootLayout.edges.some(([x, y]) => x === e.a && y === e.b);
    const show = e.kind === "tree" || e.kind === "sequence" || baseScope || on || e.kind === "plug-reference";
    if (e.kind === "plug-reference") {
      // Side-layer wiring is deliberately quieter than execution wiring.
      e.endStrength = side ? 0 : !focus ? (hierarchy.get(e.b).level === 0 ? 0.22 : 0.07) : active.has(e.b) ? 0.26 : 0;
    } else if (e.kind === "implementation") {
      e.endStrength = on ? 0.88 : 0;
    } else {
      e.endStrength = show
        ? on
          ? 0.67
          : active.has(e.a) && preview.has(e.b)
            ? focus
              ? 0.19
              : 0.32
            : Math.min(a.alpha, b.alpha) * 0.2
        : 0;
    }
  }
  // Review-only visibility: never change any world position, parent, depth,
  // or camera framing. Preserve the normal execution-layer navigation.
  if (marking()) {
    for (const [key, t] of desired) {
      if (hierarchy.get(key).alternate) {
        continue;
      }
      const status = reviewStatus(hierarchy.get(key).id),
        assessed = !!status;
      if ((status && !reviewStatusEnabled[status]) || (!assessed && S.reviewVisibility === "hide")) {
        t.alpha = 0;
        t.blur = 1;
        t.front = false;
      } else if (assessed || S.reviewVisibility === "all") {
        // Keep the original foreground membership. Only the hover card is
        // temporarily promoted; the world-space hierarchy never changes.
        if (t.front) {
          t.alpha = 1;
          t.blur = 0;
        } else {
          t.alpha = assessed ? Math.max(0.65, t.alpha) : Math.max(0.28, t.alpha);
          t.blur = 1;
        }
      } else {
        t.alpha = Math.max(0.13, Math.min(0.42, t.alpha * 0.42));
        t.blur = 1;
        t.front = false;
      }
    }
    for (const e of edgeMap.values()) {
      const a = desired.get(e.a),
        b = desired.get(e.b);
      if (!a || !b || !a.alpha || !b.alpha) {
        e.endStrength = 0;
      } else if (
        S.reviewVisibility === "blur" &&
        (!reviewStatus(hierarchy.get(e.a).id) || !reviewStatus(hierarchy.get(e.b).id))
      ) {
        e.endStrength = Math.min(e.endStrength, 0.11);
      }
    }
  }
  return { desired, labels: focus ? [] : S.rootLayout.labels };
}

// The size of the view says which cards are groups, so a view that changes size may need other groups than it has: the
// scene is built again then, and keeps the card that is open when that card is still there.
export function regroup() {
  const roots = Object.fromEntries(
    Object.entries(S.graphLayouts).map(([mode, lens]) => [mode, groupedRoots(mode, lens)]),
  );
  if (groupsOf(roots) === S.groupsSignature) {
    return false;
  }
  build();
  // Each card of the way through the view is found again, by the card that it is of, where the view has it now.
  const mode = S.graphMode;
  const again = (entry) => {
    if (!entry.id) {
      return entry;
    }
    if (mode === "architecture") {
      return hierarchy.has(entry.key) ? entry : null;
    }
    const o = hierarchy.get(entry.key) ?? occurrenceIn(mode, entry.id);
    return o ? { ...entry, id: o.id, key: o.key, anchor: { ...o.home } } : null;
  };
  const path = S.history.flatMap((entry) => again(entry) ?? []);
  // A card that the view has lost leaves the card before it open.
  const current = again(S.current) ?? path.pop() ?? { id: null, key: null, anchor: V() };
  // The cards that hold a card of the way are on the way back from it, whether the view has them as groups or not.
  const known = new Set();
  S.history = [];
  for (const entry of [...path, current]) {
    const open = hierarchy.get(entry.key);
    for (const above of open?.alternate ? ancestorsOf(open) : []) {
      if (!known.has(above.key)) {
        known.add(above.key);
        S.history.push(above);
      }
    }
    known.add(entry.key);
    S.history.push(entry);
  }
  S.current = S.history.pop();
  nodeLayer.replaceChildren();
  S.drawNodes = [];
  S.drawEdges = [];
  S.anim = null;
  applyScene(true);
  return true;
}
