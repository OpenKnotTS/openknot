import { texts } from "../../texts/index.ts";
import { besideOf, knotType, hierarchy, typedError } from "./model.js";
import { S } from "./state.js";

// The errors that a knot may return which are not knots below it: an operation's known errors propagate through its command.
function inheritedErrors(key) {
  const o = hierarchy.get(key);
  const own = o.children.filter((k) => typedError(hierarchy.get(k)?.id));
  const via =
    S.N[o.id].type === knotType.command
      ? o.children.flatMap((k) => {
          const c = hierarchy.get(k);
          return S.N[c.id].type === knotType.operation
            ? c.children.filter((e) => typedError(hierarchy.get(e)?.id))
            : [];
        })
      : [];
  const seen = new Set();
  return [...own, ...via].filter((k) => {
    const id = hierarchy.get(k).id;
    if (seen.has(id)) {
      return false;
    }
    seen.add(id);
    return !o.children.includes(k);
  });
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
    const errors = inheritedErrors(key).map((k) => ({ text: S.N[hierarchy.get(k).id].name, error: k }));
    if (errors.length) {
      section("raises", texts.blueprint.sections.raises).groups.push({ label: texts.engine.mayReturn, rows: errors });
    }
  }
  return sections.sort((a, b) => order.indexOf(a.key) - order.indexOf(b.key));
}
