import { texts } from "../../texts/index.ts";
import { bindingKeys, edgeMap, pathKeys } from "./layout.js";
import { V, add } from "./math.js";
import { cardType, graphKey, hierarchy, isHandler } from "./model.js";
import { architectureKey, select } from "./navigation.js";
import { S } from "./state.js";

function lensCollapsedOffset(i, n) {
  return V((i - (n - 1) / 2) * Math.min(1.7, 4.5 / Math.max(1, n - 1)) + 0.18, -0.85 - (i % 2) * 0.3, -12 - i * 0.75);
}

// Register a second set of scene occurrences, with their own real parent/depth
// hierarchy. Canonical architecture occurrences and N.children stay untouched.
export function registerLens(mode, r, parent, root, level, p) {
  // A root is where the view puts it; a card below another is that card's occurrence of it, however often it is shown.
  const key = parent === null ? graphKey(mode, r.id) : parent + "/" + r.id;
  if (hierarchy.has(key)) {
    throw Error("Duplicate lens occurrence: " + key);
  }
  const o = {
    id: r.id,
    key,
    parent,
    root,
    level,
    children: [],
    p: { ...p },
    end: { ...p },
    alpha: 0,
    domMix: 0,
    blur: 1,
    wanted: false,
    el: null,
    alternate: mode,
    home: { ...p },
    lensMeta: r,
  };
  hierarchy.set(key, o);
  S.sceneNodes.set(key, o);
  for (const [i, c] of r.children.entries()) {
    const child = registerLens(mode, c, key, root, level + 1, add(p, lensCollapsedOffset(i, r.children.length)));
    o.children.push(child.key);
  }
  // The members of a group are not drawn below it: they are listed by the group, and are cards once one is chosen.
  o.members = (r.members ?? []).map(
    (m, i) => registerLens(mode, m, key, root, level + 1, add(p, lensCollapsedOffset(i, r.members.length))).key,
  );
  return o;
}

export function behaviorView(focus) {
  for (let o = focus; o; o = o.parent ? hierarchy.get(o.parent) : null) {
    const d = S.N[o.id];
    if (d.type === cardType.operation || (isHandler(d) && d.children.some((c) => S.N[c].type === cardType.operation))) {
      return true;
    }
  }
  return false;
}

export function implementationFocus(focus) {
  return focus && !focus.alternate && S.infrastructure[focus.root] ? S.infrastructure[focus.root] : null;
}

export function sideBindings(focus) {
  const config = implementationFocus(focus);
  if (!config) {
    return [];
  }
  const exact = hierarchy.get(S.current.bindingKey);
  return config.bindings
    .filter((id) => (S.bindingByUnit[focus.id] ? id === focus.id : !exact || S.bindingByUnit[id].port === exact.id))
    .map((id) => {
      const root = focus.root,
        unitKey = root + "/" + id,
        keys = bindingKeys.get(id);
      const portKey = exact && keys.includes(exact.key) ? exact.key : keys[0];
      return { id, root, unitKey, portKey };
    })
    .filter((b) => b.portKey);
}

// An input plug opened from an exposure keeps that very same pipeline in view.
export function pairedExposure(focus) {
  if (!focus || implementationFocus(focus)?.side !== "input") {
    return null;
  }
  const bindings = sideBindings(focus);
  if (bindings.length !== 1) {
    return null;
  }
  const port = hierarchy.get(bindings[0].portKey);
  return port && S.N[port.id].type === cardType.expose ? port : null;
}

export function openImplementation(key) {
  const o = hierarchy.get(key),
    b = o && S.plugByPort[o.id];
  if (!b) {
    return;
  }
  select(b.root, o.reference ? architectureKey(o.id) || key : key);
}

export function lensVisibleKeys() {
  const lens = S.graphLayouts[S.graphMode];
  if (!lens) {
    return new Set();
  }
  const focus = hierarchy.get(S.current.key);
  if (!focus || focus.alternate !== S.graphMode) {
    return new Set(S.lensRoots[S.graphMode].map((r) => graphKey(S.graphMode, r.id)));
  }
  const active = new Set([focus.key, ...focus.children]);
  return active;
}

// Where the `i`th of `n` cards lies below the card that they are of, when that card is open.
export function lensExpandedOffset(i, n) {
  if (n > 3) {
    const cols = 3;
    return V(((i % cols) - 1) * 6.8, -3.5 - Math.floor(i / cols) * 3.2, -9.5);
  }
  return V((i - (n - 1) / 2) * 7.1, -3.7, -9.5);
}

export function lensWorldLayout() {
  const lens = S.graphLayouts[S.graphMode],
    roots = S.lensRoots[S.graphMode],
    focus = hierarchy.get(S.current.key),
    active = lensVisibleKeys(),
    expanded = focus ? pathKeys(focus.key) : new Set(),
    positions = new Map(),
    preview = new Set(),
    labels = [];
  function place(key, p) {
    const o = hierarchy.get(key);
    positions.set(key, p);
    const placed = [...o.children, ...o.members];
    placed.forEach((c, i) => {
      const offset = expanded.has(key) ? lensExpandedOffset(i, placed.length) : lensCollapsedOffset(i, placed.length);
      place(c, add(p, offset));
    });
  }
  roots.forEach((r) => place(graphKey(S.graphMode, r.id), r.p));
  for (const key of active) {
    for (const c of hierarchy.get(key).children) {
      if (!active.has(c)) {
        preview.add(c);
      }
    }
  }
  const desired = new Map();
  for (const [key, o] of hierarchy) {
    const own = o.alternate === S.graphMode,
      on = active.has(key),
      next = preview.has(key),
      ancestor = expanded.has(key) && !on;
    // The members of a group are listed by it, and show as cards only when one of them is chosen.
    const listed = !!o.parent && !!hierarchy.get(o.parent)?.members?.includes(key) && !on;
    const alpha =
      !own || listed ? 0 : on ? 1 : next ? (focus ? 0.61 : 0.72) : ancestor ? 0.16 : o.level === 0 ? 0.22 : 0.09;
    desired.set(key, {
      p: own ? positions.get(key) : o.alternate ? o.home : o.end,
      alpha,
      blur: !own || !on ? (next ? 0.38 : 1) : 0,
      front: own && on,
    });
  }
  for (const e of edgeMap.values()) {
    const own = e.lens === S.graphMode,
      on = own && active.has(e.a) && active.has(e.b),
      a = desired.get(e.a),
      b = desired.get(e.b);
    e.endActive = on && a.alpha && b.alpha ? 1 : 0;
    e.endStrength =
      own && a.alpha && b.alpha
        ? on
          ? 0.85
          : Math.min(a.alpha, b.alpha) * (preview.has(e.a) || preview.has(e.b) ? 0.32 : 0.12)
        : 0;
  }
  if (!focus) {
    const top = Math.max(...roots.map((r) => r.p.y));
    labels.push({
      text: lens.rootLabel,
      count: String(roots.length).padStart(2, "0"),
      p: V(0, top + 1.8, lens.z),
    });
  } else if (focus.children.length) {
    const children = focus.children.map((k) => positions.get(k));
    labels.push({
      text: texts.engine.connectedUnitsLabel,
      count: String(children.length).padStart(2, "0"),
      p: V(
        (Math.min(...children.map((p) => p.x)) + Math.max(...children.map((p) => p.x))) / 2,
        Math.max(...children.map((p) => p.y)) + 1.65,
        children[0].z,
      ),
    });
  }
  return { desired, labels };
}
