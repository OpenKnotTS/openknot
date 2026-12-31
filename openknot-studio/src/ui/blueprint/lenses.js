import { bindingKeys } from "./edges.js";
import { graphKey, hierarchy, isReference, join, outsideView } from "./model.js";
import { architectureKey, select } from "./navigation.js";
import { S } from "./state.js";

// Register a second set of scene occurrences, with their own real parent/depth
// hierarchy. Canonical architecture occurrences and N.children stay untouched.
//
// A knot is one occurrence of a view, which is a root when the view has it as one, and else below the first knot that has it. Each
// other knot that has it, as what it runs or as its own, or that says it (a use, a model, an event), lists it among its children,
// joined to it (`joiners`): it has a line to it, and the knot is brought to it when it is open. Of a knot that no knot of the view
// has, the first that says it is its occurrence, and a knot of a layer that the view does not draw is a ring below each that says it.
// `homes` are the occurrences by their knots, which the roots have from the start; what says a knot is joined to it once all the
// knots that have one are registered (`later`, see `registerSaid`).
export function registerLens(mode, r, parent, root, level, known, path = new Set()) {
  // A root is where the view puts it; a knot below another is that knot's occurrence of it, however often it is shown.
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
    members: [],
    alternate: mode,
    reference: isReference(r),
    outside: parent !== null && outsideView(r.id, mode),
    lensMeta: r,
  };
  hierarchy.set(key, o);
  if (!o.reference && !known.homes.has(r.id)) {
    known.homes.set(r.id, key);
  }
  // A knot is not below itself: a knot of the way down to it (`path`) that it says again is the knot that is already there, and
  // the line of the two is the line of that knot to it. The knots that a group holds lie below it as the knots of any knot do.
  path.add(r.id);
  const register = (c) => registerLens(mode, c, key, root, level + 1, known, path).key;
  o.children = r.children
    .filter((c) => c.section === "usedBy" || !path.has(c.id))
    .map((c, at) => {
      if (isReference(c)) {
        known.later.push([o, at, c]);
        return null;
      }
      const home = known.homes.get(c.id);
      if (!home) {
        return register(c);
      }
      known.joins.push([home, key, c]);
      return home;
    });
  o.members = (r.members ?? []).filter(({ id }) => !path.has(id)).map(register);
  o.children.push(...o.members);
  path.delete(r.id);
  return o;
}

/**
 * What says a knot without having it below it as its own (what uses it, what it is of, what it publishes) is joined to the knot
 * of the view that is that knot, when there is one: a knot of the layers that the view draws is one knot, and what says it is a
 * line to it. What there is none of is registered where it is said, and a knot of a layer that the view does not draw is a ring
 * below each that says it. It is done after the knots that have knots below them are all registered, so that none is missed.
 * A knot that the view has from the start (a root, or below what it runs) is only said by what joins it. A knot that is registered
 * where it is said (a `reference` that is its occurrence) is below each that says it, as much as below the first: they all have it.
 */
export function registerSaid(mode, known) {
  for (const [o, at, c] of known.later) {
    const home = known.homes.get(c.id);
    if (home && !outsideView(c.id, mode)) {
      join(home, o.key, c, hierarchy.get(home).reference);
      o.children[at] = home;
    } else {
      const said = registerLens(mode, c, o.key, o.root, o.level + 1, known);
      if (!outsideView(c.id, mode)) {
        known.homes.set(c.id, said.key);
      }
      o.children[at] = said.key;
    }
  }
  for (const [home, key, meta] of known.joins) {
    join(home, key, meta);
  }
}

export function behaviorView(focus) {
  for (let o = focus; o; o = o.parent ? hierarchy.get(o.parent) : null) {
    const { kind, children } = S.N[o.id];
    const runs = kind === "command" || kind === "query";
    if (kind === "operation" || (runs && children.some((id) => S.N[id].kind === "operation"))) {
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
  return port && S.N[port.id].kind === "expose" ? port : null;
}

export function openImplementation(key) {
  const o = hierarchy.get(key),
    b = o && S.plugByPort[o.id];
  if (!b) {
    return;
  }
  select(b.root, o.reference ? architectureKey(o.id) || key : key);
}
