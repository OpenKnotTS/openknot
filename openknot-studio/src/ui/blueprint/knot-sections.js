import { texts } from "../../texts/index.ts";
import { categoryOfNode } from "../categories.ts";
import { besideOf, hierarchy, typedError } from "./model.js";
import { S } from "./state.js";

/**
 * The errors that a knot of Flow may return because an operation that it runs raises them, once each. No other knot runs what is below
 * it, and an error that is itself a knot below the knot is said there.
 */
function inheritedErrors(o) {
  if (categoryOfNode(S.N[o.id]) !== "flow") {
    return [];
  }
  const childrenOf = ({ children }) => children.map((key) => hierarchy.get(key));
  const below = childrenOf(o);
  const said = new Set(below.map(({ id }) => id));
  return below
    .filter(({ id }) => S.N[id].kind === "operation")
    .flatMap(childrenOf)
    .filter(({ id }) => typedError(id) && !said.has(id) && said.add(id));
}

const order = ["usedBy", "publishes", "raises", "model", "returns", "publishedBy", "listenedBy"];

/**
 * What a knot says besides what it is: the sections that its data has, and what only the knot of the architecture knows,
 * which is what it publishes through its publishers and the errors that it may return. A section has rows, which are a
 * link to a knot (`id`), to the knot that is opened in Flow (`event`: the publisher of a message, or a listener of an event)
 * or to the error that is selected (`error`).
 * A knot that is only referred to says nothing, and what is a knot beside the open knot is no row of it.
 */
export function knotSections(id, key) {
  const o = hierarchy.get(key);
  if (o?.reference) {
    return [];
  }
  const beside = o ? besideOf(o) : new Set();
  const sections = (S.N[id].sections ?? []).flatMap((section) => {
    const groups = section.groups
      .map((group) => ({ ...group, rows: group.rows.filter((row) => !beside.has(row.id)) }))
      .filter(({ rows }) => rows.length);
    return groups.length ? [{ ...section, groups }] : [];
  });
  const section = (kind, title) => {
    let found = sections.find((candidate) => candidate.key === kind);
    if (!found) {
      found = { key: kind, title, groups: [] };
      sections.push(found);
    }
    return found;
  };
  if (o) {
    const published = (S.publications[id] ?? []).map((p) => ({
      text: p.message,
      detail: S.N[p.publisher].name,
      event: p.publisher,
    }));
    if (published.length) {
      const { groups } = section("publishes", texts.blueprint.sections.publishes);
      (groups[0] ?? groups[groups.push({ rows: [] }) - 1]).rows.push(...published);
    }
    const errors = inheritedErrors(o).map(({ id, key: error }) => ({ text: S.N[id].name, error }));
    if (errors.length) {
      section("raises", texts.blueprint.sections.raises).groups.push({ label: texts.engine.mayReturn, rows: errors });
    }
  }
  return sections.sort((a, b) => order.indexOf(a.key) - order.indexOf(b.key));
}
