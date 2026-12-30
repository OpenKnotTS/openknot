import { linksOf } from "./focus.js";
import { kindOfType } from "./model.js";

// The flows that can be narrated, as the steps that they go through. A step is a knot, and the knot before it that it is reached
// `from`, when the graph links the two. Nothing here touches the page.

const kindOf = (N, id) => kindOfType(N[id].type);

/**
 * The steps from a knot on, each knot once, in depth: what a knot runs, in the order that it runs it, and then who is told of what it
 * publishes. An event is of the knot that says that it publishes it, and not of the publisher that carries it, which carries those of
 * others too. The errors are how a flow ends otherwise, and no step of it.
 */
export function flowFrom(N, layouts, start) {
  const next = Map.groupBy(
    linksOf(N, layouts).filter(
      ({ from, to, flow, removed }) =>
        flow &&
        !removed &&
        kindOf(N, to) !== "error" &&
        !(kindOf(N, from) === "publisher" && kindOf(N, to) === "event"),
    ),
    ({ from }) => from,
  );
  const steps = new Map();
  const visit = (id, from) => {
    if (!steps.has(id)) {
      steps.set(id, from === undefined ? { id } : { id, from });
      next.get(id)?.forEach(({ to }) => visit(to, id));
    }
  };
  visit(start);
  return [...steps.values()];
}

/** Whether a flow goes on from a knot, whichever kind it is of: there is a step after it. */
export const goesOn = (N, layouts, id) => flowFrom(N, layouts, id).length > 1;

/** The steps of a flow that is told, each with the last knot before it that the graph links it to, whichever way the link goes. */
export function reached(N, layouts, steps) {
  const linked = new Set(linksOf(N, layouts).flatMap(({ from, to }) => [`${from}>${to}`, `${to}>${from}`]));
  return steps.map((step, at) => {
    const from = steps.slice(0, at).findLast(({ id }) => linked.has(`${id}>${step.id}`))?.id;
    return from === undefined ? step : { ...step, from };
  });
}

/** The numbers of the steps that a narration has told at a knot, in order: more than one when the flow comes back to it. */
export const toldAt = ({ steps, at }, id) => steps.flatMap((step, i) => (i <= at && step.id === id ? [i + 1] : []));
