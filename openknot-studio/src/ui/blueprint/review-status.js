import { planKnotSchema } from "../../plan-knot.ts";
import { texts } from "../../texts/index.ts";
import { S } from "./state.js";

// What the plan says of the knots, which the layout and the knots read: it is of the state of the Blueprint alone, and so is no
// module that has the page (see review.js, which has it).

/** The statuses that the knots are filtered by: those of a plan, and `ok` for a knot that has none, which is unchanged. */
export const reviewStatuses = ["ok", ...planKnotSchema.shape.status.options];

/** The plan is marked on the graph while its panel is open. */
export const planning = () => S.planOpen && !!S.plan;

/** Whether a knot is marked, so that there is something to filter by. */
export const marking = () => planning() && Object.keys(S.plan).length > 0;

/** The knots that the plan names among those that a composition holds, to any depth. */
const changedIn = (id) =>
  (S.rootLayout.members[id] ?? []).flatMap((member) => [...(S.plan[member] ? [member] : []), ...changedIn(member)]);

/** A composition that the plan does not name is modified by what changes inside it, which it stands for while it is closed. */
function heldItem(id) {
  const members = [...new Set(changedIn(id))];
  if (!members.length) {
    return undefined;
  }
  const done = members.every((member) => S.plan[member].done);
  return {
    status: "modify",
    done,
    state: done ? texts.engine.reviewInsideDone : texts.engine.reviewInside,
    reason: texts.engine.reviewInsideReason(members.map((member) => S.N[member].name)),
  };
}

const itemOf = (id) => (planning() ? (S.plan[id] ?? heldItem(id)) : undefined);

export const reviewStatus = (id) => itemOf(id)?.status ?? null;

/** Whether the plan gives a knot another name, which the knot says under its own. */
export const isRenamed = (id) => !!itemOf(id)?.renamed;

/**
 * What a knot says of its status, in the row of its kind: how far it is while the plan is implemented, or else its status, with
 * a tick once the plan is done, and the knot that is picked says why, as the plan says it.
 */
export function reviewLine(id, key) {
  const item = itemOf(id);
  if (!item) {
    return null;
  }
  const { status, renamed, reason, making, done } = item;
  const { state = texts.engine[done ? "reviewDone" : "reviewState"][status] } = item;
  return {
    text: making
      ? texts.planPanel.making[making]
      : S.current.key === key
        ? texts.engine.reviewReason(done ? "done" : status, reason)
        : state,
    title: reason,
    renamed,
    making,
  };
}
