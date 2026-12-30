import { texts } from "../../texts/index.ts";
import { syncViewSwitch } from "./controls.js";
import { focusLens, focusMode, focusOf, viewChange } from "./focus.js";
import { graphTitle } from "./model.js";
import { closeNarration } from "./narration.js";
import { syncCategory } from "./navigation.js";
import { rebuild, regroup } from "./regroup.js";
import { planning } from "./review-status.js";
import { S } from "./state.js";

// Which of the two views of what is shown is shown, and the switch between them. What is shown is the plan that the panel has open,
// which is marked on the graph of the application, or a flow that is narrated, over the plan. The Focused view is a view of its own
// that it enters and leaves, and it gives back the view that was shown before it; the Normal view is the graph as it is.

// Whether the view that is shown is being changed by what is shown, and not by the user going to another view.
let syncing = false;
// Whether the user left a narration for another view of the graph: the plan that is open is shown in the Normal view until it is
// closed or a view is chosen, and the view that the user chose, which every plan is shown in, is as it was.
let declined = false;

/** The view that the plan that is open is shown in: the one that the user chose, unless a narration that they left took them out of it. */
const viewOfPlan = () => (declined ? "normal" : S.planView);

/** What there is to show: the knots that the Focused view is of, when it is to be shown, and whether there is something to choose. */
function wanted() {
  if (S.narration) {
    // A narration has one view, and is left by its own panel.
    return { set: focusOf(S.N, S.graphLayouts, S.narration.knots), title: S.narration.title, offered: false };
  }
  const plan = planning() ? focusOf(S.N, S.graphLayouts, Object.keys(S.plan)) : null;
  return { set: viewOfPlan() === "focused" ? plan : null, title: texts.blueprint.focus.proposal, offered: !!plan };
}

/**
 * The view that is shown is the one that what is shown wants: the Focused view is entered or left, or its knots are the ones of
 * what is shown now. The switch says which view is shown, and is there only when there is something to look at in two.
 */
export function syncFocus(previous) {
  if (!S.plan) {
    declined = false;
  }
  const { set, title, offered } = wanted();
  const hadFocus = !!S.graphLayouts[focusMode];
  if (set) {
    S.graphLayouts[focusMode] = focusLens(set, title);
  } else {
    delete S.graphLayouts[focusMode];
  }
  const change = viewChange({ mode: S.graphMode, back: S.focusReturn, wanted: !!set });
  let drawn = false;
  syncing = true;
  try {
    if (change || !graphTitle(S.graphMode)) {
      S.focusReturn = change?.enter ? change.back : null;
      const to = change?.enter ? focusMode : change?.to;
      drawn = rebuild({ previous, to: S.graphLayouts[to] ? to : "architecture" });
    } else if (previous) {
      syncCategory();
      drawn = rebuild({ previous });
    } else if (set || hadFocus) {
      drawn = regroup(true);
    }
  } finally {
    syncing = false;
  }
  syncViewSwitch({ offered, view: viewOfPlan() });
  return drawn;
}

/** The user chooses a view of the plan, which is then the view of every plan that comes after it. A narration has no other view. */
export function chooseView(view) {
  if (S.narration || view === viewOfPlan()) {
    return;
  }
  declined = false;
  S.planView = view;
  syncFocus();
}

/**
 * The user went from the Focused view to another view of the graph. From the view of a plan that is a choice of the Normal view,
 * which is the view of every plan after it; from a narration it is the end of the narration, which is no choice of a view of a plan,
 * and the one that the user chose is kept. It is what a knot that is not in the view leads to, and the categories lead to.
 */
export function focusLeft() {
  if (syncing) {
    return;
  }
  if (S.narration) {
    declined = true;
    closeNarration({ returning: false });
  } else {
    S.planView = "normal";
  }
  S.focusReturn = null;
  syncFocus();
}

/** The graph is drawn again: what was shown is of the graph that is replaced, and its view is gone with it. */
export function resetFocus() {
  declined = false;
  S.focusReturn = null;
  syncViewSwitch({ offered: false, view: viewOfPlan() });
}
