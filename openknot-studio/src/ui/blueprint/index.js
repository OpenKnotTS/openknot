// The Blueprint prototype's scene, navigation, knots, source preview and review overlay; the graph it draws is the one of
// the selected target (see blueprint-data.ts).
import { setKnotSizes } from "../knot-size.ts";
import { build } from "./build.js";
import { full, mountControls } from "./controls.js";
import { stage } from "./dom.js";
import { closeFileView } from "./file-view.js";
import { reached } from "./flow.js";
import { chooseView, resetFocus, syncFocus } from "./focus-view.js";
import { listed } from "./focus.js";
import { clearPages } from "./frame-pager.js";
import { closeNodeMenu, mountMenu } from "./menu.js";
import { closeNarration, mountNarration, narrate } from "./narration.js";
import {
  applyNavigation,
  architectureKey,
  focusKnot,
  occurrenceIn,
  openOccurrence,
  select,
  syncCategory,
} from "./navigation.js";
import { mountReview, openPlan, syncReview } from "./review.js";
import { applyScene, clearFrameFocus, fitted, mountScene, requestDraw, resetScene } from "./scene/index.js";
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
  // After the file view, which Escape closes first when both are open.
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
  function setPlan(items) {
    S.plan = items;
    S.sourceRenderKey = null;
    S.sprites.clear();
  }
  function load(data, keep) {
    setGraph(data);
    S.history = [];
    S.savedArchitecture = null;
    S.view = fitted();
    // The category that is shown, and its kind, stay while the graph is read again, unless the new graph has no such view.
    S.graphMode = S.graphLayouts[S.graphMode] ? S.graphMode : "architecture";
    S.current = { id: null, key: null };
    document.body.classList.toggle("alternate-graph", S.graphMode !== "architecture");
    syncCategory();
    // The plan is of the knots of the graph that is replaced, and so is the view that the Focused view was given back to.
    setPlan(null);
    resetFocus();
    build();
    // The knot that was open is open again in the view that is shown, when the view still has it: another view is not
    // where the user was.
    const kept = keep && (S.graphMode === "architecture" ? null : occurrenceIn(S.graphMode, keep));
    if (kept) {
      openOccurrence(kept);
    }
    syncReview();
    applyNavigation();
    const key = keep && S.graphMode === "architecture" && architectureKey(keep);
    if (key) {
      select(key);
    }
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
    setPlan(items);
    syncReview();
    if (!syncFocus(data && previous)) {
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
    select: focusKnot,
    selected: () => S.current.id,
    closeMenu: closeNodeMenu,
    view: chooseView,
    offerFullscreen: (offered) => {
      full.hidden = !offered;
    },
    redraw: () => {
      readColors();
      requestDraw();
    },
  };
}
