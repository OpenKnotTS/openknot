import { texts } from "../../texts/index.ts";
import { categories, categoryKinds } from "../categories.ts";
import { kindOfType, sectionSides } from "./model.js";

// What a plan or a flow is looked at as, besides the graph of the application: its knots alone, which are the knots that the plan
// marks or that the flow goes through, with the links that the graph has between them, in one level, the knots of a kind together in
// a frame of their own as in any view. This module says which knots they are, how they link, which the sections of the
// knots and the views of the graph say, and in what order, and what the view is to be; the scene draws them as it draws any view
// (see lenses.js), and nothing here touches the page.

/** The mode of the Focused view: it is the one view of the graph that is made for what is shown, and is not of the data. */
export const focusMode = "focus";

/** What a relation that a Plan takes away is drawn as: a link from the knot that had it. */
const removedLink = { side: "right", flow: "out" };

// The kinds of node in the order that the categories list them, which is the order that the knots of a view lie by kind, from the
// top down.
const kindOrder = categories.flatMap((category) => categoryKinds(category));
const kindRank = (N, id) => kindOrder.indexOf(kindOfType(N[id].type));

/**
 * Whether `id` is a knot of the graph `N` of a kind that the categories list: the knots that the Focused view shows and links. A knot
 * of another kind, as a mutation or a query of a model is, says a part of what its owner says, and is shown inside its owner.
 */
export const listed = (N, id) => !!N[id] && kindOrder.includes(kindOfType(N[id].type));

/**
 * The links that the knots of a graph have, as the graph says them in two places: the sections of a knot, and the knots that the
 * views of the graph (`layouts`) put around a knot as what the knot says of itself, which are the handler of an exposure, what a
 * command runs, and the rest that no section says. Both say a relation by the section that it is of, and the section is what
 * makes the link: from the knot that is first in the flow to the knot that is after it, and a link that no flow says, which is
 * a dependency, from the knot that says it. A section that is on the left of a knot, or that is what the knot consumes, is the
 * other way round: the knot that it names is the one that says it. A link that is said twice, by two sections or by a section and
 * a view, as the publisher and the event say it, is one. A relation that a Plan takes away is a link that is `removed`, from the
 * knot that had it, with the name of the relation: it is drawn as the link that it was, and a pair that is still linked is not. A
 * link is between two knots that are `listed`: a knot that is part of another, as the members of a model are, is linked to nothing.
 */
export function linksOf(N, layouts) {
  const links = new Map();
  function say(id, section, other, label, removed = false) {
    if (!section || other === id || !listed(N, id) || !listed(N, other)) {
      return;
    }
    const inbound = section.side === "left" || section.flow === "in",
      link = {
        from: inbound ? other : id,
        to: inbound ? id : other,
        label,
        flow: section.flow ? "out" : null,
        removed,
      },
      at = `${link.from}>${link.to}`;
    // Of the two ways that a pair is linked, the one that is a flow is the one that is drawn, and one that is gone gives way.
    const same = links.get(at) ?? links.get(`${link.to}>${link.from}`);
    if (!same || (same.removed !== link.removed ? same.removed : !same.flow && link.flow)) {
      if (same) {
        links.delete(`${same.from}>${same.to}`);
      }
      links.set(at, link);
    }
  }
  const saySection = (id, key, other) => say(id, sectionSides[key], other, texts.blueprint.sections[key]);
  for (const [id, knot] of Object.entries(N)) {
    for (const { key, groups } of knot.sections ?? []) {
      for (const { rows } of groups) {
        for (const { id: other } of rows) {
          saySection(id, key, other);
        }
      }
    }
    for (const { id: other, detail } of knot.removed ?? []) {
      say(id, removedLink, other, detail, true);
    }
  }
  // A knot of a view below another, with the section of the knot above that says it, is what that knot says of itself.
  const around = ({ id, children, members = [] }) => {
    for (const below of [...children, ...members]) {
      saySection(id, below.section, below.id);
      around(below);
    }
  };
  for (const { roots } of Object.values(layouts)) {
    roots.forEach(around);
  }
  return [...links.values()];
}

/**
 * The knots `wanted` that a view is of, in the order of their kinds and, among those of a kind, of the flow, and the links among
 * them, as `linksOf` says them of the knots `N` and the views `layouts` of the graph: no other knot is shown. Only knots that are
 * `listed` are shown, and a knot that is part of another is shown inside it. Nothing when no knot is there.
 */
export function focusOf(N, layouts, wanted) {
  const shown = new Set(wanted.filter((id) => listed(N, id)));
  const ids = Object.keys(N).filter((id) => shown.has(id));
  if (!ids.length) {
    return null;
  }
  const links = linksOf(N, layouts).filter(({ from, to }) => shown.has(from) && shown.has(to));
  return { ids: inOrder(ids, links).sort((a, b) => kindRank(N, a) - kindRank(N, b)), links };
}

/** The knots in the order that the flow goes: those that nothing leads to first, in the order that they were, and a cycle is cut where it is first met. */
function inOrder(ids, links) {
  const into = new Map(ids.map((id) => [id, 0])),
    after = new Map(ids.map((id) => [id, []]));
  for (const { from, to } of links) {
    if (into.has(from) && into.has(to)) {
      into.set(to, into.get(to) + 1);
      after.get(from).push(to);
    }
  }
  const ordered = [],
    done = new Set(),
    ready = ids.filter((id) => !into.get(id));
  let head = 0,
    first = 0;
  while (ordered.length < ids.length) {
    while (done.has(ids[first])) {
      first++;
    }
    const id = head < ready.length ? ready[head++] : ids[first];
    if (done.has(id)) {
      continue;
    }
    done.add(id);
    ordered.push(id);
    for (const next of after.get(id)) {
      into.set(next, into.get(next) - 1);
      if (!into.get(next)) {
        ready.push(next);
      }
    }
  }
  return ordered;
}

/**
 * The view of what `focusOf` says, as the views of the data are: its roots are the knots, none of which has knots below it, so it
 * is `childless`: every knot stays in front when one is open, and its relations are the links from knot to knot.
 */
export const focusLens = ({ ids, links }, title) => ({
  category: "application",
  childless: true,
  title,
  summary: texts.blueprint.focus.summary(ids.length),
  roots: ids.map((id) => ({ id, children: [] })),
  links,
});

/**
 * What the view is to do for what is wanted, from the view that is shown and the one that is to be given back: enter Focused,
 * remembering the view that was shown, or leave it for that view, which is the Application when none was. Nothing otherwise.
 */
export function viewChange({ mode, back, wanted }) {
  if (wanted && mode !== focusMode) {
    return { enter: true, back: mode };
  }
  return !wanted && mode === focusMode ? { enter: false, to: back ?? "architecture" } : null;
}
