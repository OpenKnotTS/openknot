import { texts } from "../../texts/index.ts";
import { syncFocus } from "./focus-view.js";
import { focusMode } from "./focus.js";
import { showPlanDock } from "./plan-dock.js";
import { marking, planning, reviewStatus, reviewStatuses } from "./review-status.js";
import { applyFilter, applyScene } from "./scene/index.js";
import { emphasisOf } from "./scene/look.js";
import { S } from "./state.js";

const reviewStatusEnabled = Object.fromEntries(reviewStatuses.map((status) => [status, true]));
const filterInput = () => ({ visibility: S.reviewVisibility, enabled: reviewStatusEnabled });

export function reviewHidden(status) {
  return S.graphMode !== focusMode && emphasisOf(status, filterInput()) === "hidden";
}

/** The Focused view shows all of its knots. */
export function reviewState() {
  return marking() && S.graphMode !== focusMode ? filterInput() : null;
}

const reviewOptions = document.getElementById("review-options");
const reviewFilter = document.getElementById("review-visibility");
const reviewStatusFilters = document.getElementById("review-status-filters");

/** Show again a knot that the filters hide. Whether they did. */
export function revealPlanKnot(id) {
  const status = reviewStatus(id);
  if (!planning() || !reviewHidden(status)) {
    return false;
  }
  const key = status ?? "ok";
  reviewStatusEnabled[key] = true;
  reviewStatusFilters.querySelector(`[data-review-status="${key}"]`).checked = true;
  if (key === "ok" && S.reviewVisibility === "hide") {
    S.reviewVisibility = "all";
    reviewFilter.value = "all";
  }
  return true;
}

// Whether the filters are set up for the plan that is shown: the first that comes sets them again.
let filtering = false;

/** The filters are there while a plan is marked on the graph, in every view but the Focused one, which shows all of its knots. */
export function syncReview() {
  const on = planning();
  if (on && !filtering) {
    // A plan marks its knots and keeps each sharp, so it opens on Show all, and Blur others blurs only the knots that it does not mark.
    S.reviewVisibility = reviewFilter.value = "all";
    for (const input of reviewStatusFilters.querySelectorAll("input")) {
      input.checked = true;
      reviewStatusEnabled[input.dataset.reviewStatus] = true;
    }
  }
  filtering = on;
  reviewOptions.hidden = !on || S.graphMode === focusMode;
  if (reviewOptions.hidden && reviewOptions.matches(":popover-open")) {
    reviewOptions.hidePopover();
  }
  // The relations that the plan takes away are rows of the knots, which the Removed filter hides as it hides the removed knots.
  document.body.classList.toggle("review-hide-remove", marking() && reviewHidden("remove"));
}

/** Open the panel of the plan, which marks the plan on the graph in whatever view is shown, or close it: then the graph is as it is. */
export function openPlan(on) {
  if (on === S.planOpen) {
    return;
  }
  S.planOpen = on;
  showPlanDock(on);
  syncReview();
  if (!syncFocus()) {
    applyScene();
  }
  S.host.planOpened(on);
}

export function mountReview() {
  for (const [status, text] of Object.entries(texts.engine.reviewFilter)) {
    const label = document.createElement("label");
    label.className = "review-filter-label";
    const caption = document.createElement("span");
    const dot = document.createElement("i");
    dot.className = `filter-dot review-${status}`;
    caption.append(dot, text);
    const input = document.createElement("input");
    input.type = "checkbox";
    input.checked = true;
    input.dataset.reviewStatus = status;
    input.setAttribute("role", "switch");
    input.setAttribute("aria-label", text);
    label.append(caption, input);
    reviewStatusFilters.append(label);
  }
  reviewStatusFilters.addEventListener("change", (e) => {
    const status = e.target.dataset.reviewStatus;
    if (!status) {
      return;
    }
    reviewStatusEnabled[status] = e.target.checked;
    syncReview();
    applyFilter();
  });
  reviewFilter.addEventListener("change", () => {
    S.reviewVisibility = reviewFilter.value;
    syncReview();
    applyFilter();
  });
}
