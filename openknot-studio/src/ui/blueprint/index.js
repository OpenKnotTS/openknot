// The Blueprint prototype's scene, navigation, knots, source preview and review overlay; the graph it draws is the one of
// the selected target (see blueprint-data.ts).
import { setKnotSizes } from "../knot-size.ts";
import { build } from "./build.js";
import { full, mountControls } from "./controls.js";
import { stage } from "./dom.js";
import { closeFileView, openFileView } from "./file-view.js";
import { reached } from "./flow.js";
import { syncFocus } from "./focus-view.js";
import { focusMode, listed } from "./focus.js";
import { clearPages } from "./frame-pager.js";
import { closeNodeMenu, mountMenu } from "./menu.js";
import { closeNarration, mountNarration, narrate } from "./narration.js";
import { applyNavigation, focusKnot, occurrenceIn, openOccurrence, syncCategory } from "./navigation.js";
import { mountReview, openPlan, syncReview } from "./review.js";
import { applyScene, clearFrameFocus, fitted, mountScene, reframe, requestDraw, resetScene } from "./scene/index.js";
import { mountSource } from "./source.js";
import { S } from "./state.js";
import { readColors } from "./theme.js";
import { renderViolations } from "./violations.js";

export function mountBlueprint(host) {
  S.host = host;
  setKnotSizes(stage);
  mountScene();
  mountSource();
  mountMenu();
  mountReview();
  mountControls();
  mountNarration();
  function setGraph(data) {
    // The steps of a narration are knots of the graph that is replaced.
    closeNarration();
    // What the menu was opened on is of the graph that is replaced.
    closeNodeMenu();
    // The file that is shown is of a knot of the graph that is replaced.
    closeFileView();
    // A frame that is focused is of the graph that is replaced: the new one is framed as Fit frames it.
    clearFrameFocus(false);
    ({
      N: S.N,
      infrastructure: S.infrastructure,
      plugByPort: S.plugByPort,
      bindingByUnit: S.bindingByUnit,
      publications: S.publications,
      rootLayout: S.rootLayout,
      graphLayouts: S.graphLayouts,
      pickers: S.pickers,
      uowByPath: S.uowByPath,
      violations: S.violations,
      target: S.target,
    } = data);
    clearPages();
    resetScene();
    renderViolations();
  }
  function load(data, items, keep) {
    // The view that is shown, a category or a kind of it, stays while the graph is read again, unless the new graph has no such view.
    // The Focused view is made of the plan, so that the one behind it stays, which it gives back.
    const shown = S.graphMode === focusMode ? S.focusReturn : S.graphMode;
    setGraph(data);
    S.history = [];
    S.savedArchitecture = null;
    S.focusReturn = null;
    S.view = fitted();
    S.graphMode = S.graphLayouts[shown] ? shown : "architecture";
    S.current = { id: null, key: null };
    S.plan = items;
    if (!syncFocus({ draw: false })) {
      build();
      syncCategory();
    }
    // The knot that was open is open again in the view that is shown, when the view still has it: another view is not
    // where the user was.
    const kept = keep && occurrenceIn(S.graphMode, keep);
    if (kept) {
      openOccurrence(kept);
    }
    syncReview();
    applyNavigation();
  }
  /** A plan changes the graph and its marks together. Resolve navigation against the final view only. */
  function plan(items, data) {
    if (!data && !S.plan && !items) {
      return;
    }
    const previous = S.N;
    if (data) {
      setGraph(data);
    }
    S.plan = items;
    syncReview();
    if (!syncFocus(data && { previous })) {
      applyScene({ preserveCamera: true });
    }
  }
  return {
    load,
    plan,
    openPlan,
    narrate: (title, told) => {
      const steps = told.filter(({ id }) => listed(S.N, id));
      if (steps.length) {
        narrate(title, reached(S.N, S.graphLayouts, steps));
      }
      return !!steps.length;
    },
    endNarration: () => closeNarration(),
    select: (ids, code = false) => {
      // The knot is seen: a file that is open over the graph is closed.
      closeFileView();
      const found = focusKnot(ids);
      // The code is shown for this knot alone, and is as the user had it when they leave the knot.
      if (found && code && !S.sourceVisible) {
        S.sourceVisible = true;
        S.sourceFor = S.N[S.current.id].identity;
        reframe();
      }
      return found;
    },
    openFile: (path, line) => void openFileView(path, line, line, document.activeElement),
    selected: () => (S.narration?.back ?? S.current).id,
    closeMenu: closeNodeMenu,
    offerFullscreen: (offered) => {
      full.hidden = !offered;
    },
    redraw: () => {
      readColors();
      requestDraw();
    },
  };
}
