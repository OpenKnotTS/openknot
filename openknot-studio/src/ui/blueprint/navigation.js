import { texts } from "../../texts/index.ts";
import { categories, categoryOf, defaultKind, hasPicker, modeOf } from "../categories.ts";
import { closeFileView } from "./file-view.js";
import { focusLeft } from "./focus-view.js";
import { focusMode } from "./focus.js";
import { clearPages, settlePages } from "./frame-pager.js";
import { openImplementation } from "./lenses.js";
import { closeNodeMenu } from "./menu.js";
import { categoryOfMode, graphTitle, hierarchy, isUow, kindOfType, occurrences, ofView, pickOfMode } from "./model.js";
import { mountPicker, showPicks } from "./picker.js";
import { revealPlanKnot, syncReview } from "./review.js";
import {
  applyFilter,
  applyScene,
  cameraNow,
  clearFrameFocus,
  fitView,
  fitted,
  returnTo,
  unfocusFrame,
} from "./scene/index.js";
import { describeView } from "./scene/layout.js";
import { S } from "./state.js";

export function architectureKey(id) {
  if (hierarchy.has(id) && !hierarchy.get(id).alternate) {
    return id;
  }
  const choices = (occurrences.get(id) ?? []).filter((o) => !o.alternate);
  // Prefer the original architecture occurrence, not a Unit of Work scope copy.
  return choices.find((o) => !isUow(o.root))?.key || choices[0]?.key;
}

/** The picker of the kinds of the category that is shown: only a category that has any to pick shows it. */
export function syncCategory() {
  const category = categoryOfMode(S.graphMode);
  document.getElementById("graph-view").value = category;
  showPicks(S.pickers[category], pickOfMode(S.graphMode) ?? "");
  document.getElementById("kind-picker").hidden = !hasPicker(category);
  const grouping = document.getElementById("operation-grouping");
  grouping.hidden = pickOfMode(S.graphMode) !== "operation";
  if (!grouping.hidden) {
    grouping.querySelector("input").checked = S.graphMode === modeOf("behavior", "operation:grouped");
  }
}

/** Resolve the pages for a navigation target before laying out its scene. */
export function applyNavigation(options = {}) {
  const view = describeView();
  settlePages(view.subject);
  applyScene({ ...options, view });
}

/** Show a category, and one kind of it when it has a picker; a knot of it is opened when there is one. */
export function openCategory(category, pick = null, focusId = null) {
  const grouped = pick === "operation" && document.getElementById("group-by-model").checked;
  switchGraph(modeOf(category, grouped ? "operation:grouped" : pick), focusId);
}

export function mountCategories() {
  const view = document.getElementById("graph-view");
  view.replaceChildren(
    ...categories.map((category) => {
      const option = document.createElement("option");
      option.value = category;
      option.textContent = texts.blueprint.categories[category].title;
      return option;
    }),
  );
  view.setAttribute("aria-label", texts.blueprint.picker.category);
  view.title = texts.blueprint.picker.categoryTitle;
  // A category opens on its default kind when the graph has knots of it: a view of a kind that no knot has is not built.
  view.addEventListener("change", () => {
    const kind = defaultKind[view.value];
    openCategory(view.value, S.pickers[view.value].some((choice) => choice.pick === kind) ? kind : null);
  });
  document.querySelector("#operation-grouping span").textContent = texts.blueprint.groupByModel;
  document.getElementById("group-by-model").addEventListener("change", () => {
    const current = S.N[S.current.id];
    openCategory("behavior", "operation", current?.type === texts.blueprint.kinds.operation ? S.current.id : null);
  });
  mountPicker((pick) => openCategory(categoryOfMode(S.graphMode), pick || null));
  syncCategory();
}

// Keep a requirement in its current view or category before crossing into the Application.
export function linkedKey(fromKey, id) {
  const choices = occurrences.get(id);
  const category = categoryOfMode(S.graphMode);
  const kind = kindOfType(S.N[id]?.type);
  return (
    hierarchy.get(fromKey)?.children.find((key) => hierarchy.get(key).id === id) ??
    choices?.find(ofView)?.key ??
    (categoryOf(kind) === category ? occurrenceIn(modeOf(category, kind), id)?.key : undefined) ??
    architectureKey(id) ??
    choices?.find((o) => o.alternate && !o.reference)?.key
  );
}

export function openLinked(fromKey, id) {
  const key = linkedKey(fromKey, id);
  if (key) {
    select(key);
  }
}

// The first occurrence of a knot in a view: the root that shows it, or the knot that holds it. A knot that is only referred to
// is not an occurrence of the knot.
export const occurrenceIn = (mode, id) => occurrences.get(id)?.find((o) => o.alternate === mode && !o.reference);

// The knots above an occurrence of a view, from its root, which are the way back from it.
export const ancestorsOf = (o) => {
  const chain = [];
  for (let a = o.parent ? hierarchy.get(o.parent) : null; a; a = a.parent ? hierarchy.get(a.parent) : null) {
    chain.unshift({ id: a.id, key: a.key, view: a.alternate || "architecture" });
  }
  return chain;
};

/** The step of the way back to where the view is now: the knot that is open, and the camera that it has there. */
export const here = () => ({ ...S.current, view: S.graphMode, camera: cameraNow() });

// Open an occurrence of a view, which is the knot that the view has now, with the way back to what it was.
export function openOccurrence(o) {
  S.history.push(here(), ...ancestorsOf(o));
  clearFrameFocus();
  S.current = { id: o.id, key: o.key };
}

// A step is usable only while its view and its occurrence are still in the graph.
export const liveStep = (step) => !!graphTitle(step.view) && (!step.key || hierarchy.has(step.key));

export function switchGraph(mode, focusId = null, { preserveHistory = false, draw = true, restore = true } = {}) {
  if (!graphTitle(mode)) {
    return false;
  }
  if (S.graphMode === mode && !focusId) {
    resetOverview();
    return true;
  }
  closeNodeMenu();
  closeFileView();
  clearFrameFocus();
  const leftFocus = S.graphMode === focusMode;
  if (S.graphMode === "architecture" && mode !== "architecture") {
    S.savedArchitecture = { current: { ...S.current }, history: [...S.history], camera: cameraNow() };
  }
  S.graphMode = mode;
  clearPages();
  document.body.classList.toggle("alternate-graph", mode !== "architecture");
  syncCategory();
  const saved = mode === "architecture" ? S.savedArchitecture : null;
  if (saved && restore) {
    S.current = saved.current;
    S.history = saved.history.filter(liveStep);
    S.view = saved.camera.view;
  } else {
    S.current = { id: null, key: null };
    if (!preserveHistory) {
      S.history = [];
    }
    S.view = fitted();
  }
  if (mode === "architecture") {
    S.savedArchitecture = null;
  }
  if (focusId && mode !== "architecture") {
    const o = occurrenceIn(mode, focusId);
    if (o) {
      openOccurrence(o);
    }
  }
  syncReview();
  if (leftFocus) {
    focusLeft();
  }
  if (draw) {
    applyNavigation(saved && restore ? returnTo(saved.camera) : {});
  }
  return true;
}

/** Enter a step only after its view accepts the switch; history changes only after that succeeds. */
export function enterStep(step, updateHistory = () => {}, { restore = false, preserveCamera = false } = {}) {
  if (!liveStep(step)) {
    return false;
  }
  if (step.view !== S.graphMode && !switchGraph(step.view, null, { preserveHistory: true, draw: false, restore })) {
    return false;
  }
  updateHistory();
  S.history = S.history.filter(liveStep);
  const { view: _view, camera, ...current } = step;
  S.current = current;
  applyNavigation(camera ? returnTo(camera) : { preserveCamera });
  return true;
}

export function openInArchitecture(id, implementation = false) {
  const key = architectureKey(id);
  if (!key) {
    return;
  }
  if (implementation && S.plugByPort[id]) {
    openImplementation(key);
  } else {
    select(key);
  }
}

/**
 * Select a knot by its ID, or one of the knots that are the same subject, where the user is: the one that the view that is shown
 * has, and else the first that the architecture has, or that the first of the other views that has it has, which is then shown.
 * A knot that is a reference to another is not the knot. Nothing when no view has any of them.
 */
export function focusKnot(ids) {
  const here =
    S.graphMode === "architecture" ? undefined : ids.map((id) => occurrenceIn(S.graphMode, id)?.key).find(Boolean);
  const key =
    here ??
    ids.map(architectureKey).find(Boolean) ??
    ids.map((id) => occurrences.get(id)?.find((o) => o.alternate && !o.reference)?.key).find(Boolean);
  if (key) {
    if (revealPlanKnot(hierarchy.get(key).id) && S.current.key === key) {
      applyFilter();
    } else {
      select(key);
    }
  }
}

/** The occurrence in the scene that a key names, which a knot or a result of the search has: its own key, or its knot's. */
const occurrenceOf = (key) => hierarchy.get(key) || hierarchy.get(architectureKey(key));

export function select(key, bindingKey = null) {
  const o = occurrenceOf(key);
  if (!o) {
    return;
  }
  key = o.key;
  if (o.reference) {
    // A knot of a view that is only referred to is opened where the view has it, or else in the view of its kind.
    const kind = kindOfType(S.N[o.id].type),
      category = categoryOf(kind);
    const home =
      o.alternate && (occurrenceIn(o.alternate, o.id) ?? (category && occurrenceIn(modeOf(category, kind), o.id)));
    if (home) {
      select(home.key, bindingKey);
      return;
    }
    const target = architectureKey(o.id);
    if (target && target !== key) {
      select(target, bindingKey);
      return;
    }
    const alt = occurrences.get(o.id)?.find((x) => x.alternate && !x.reference);
    if (alt) {
      select(alt.key);
      return;
    }
    // A reference to an unexpanded contract can still be inspected in place.
  }
  const mode = o.alternate || "architecture";
  if (
    S.bindingByUnit[o.id] &&
    !bindingKey &&
    S.current.bindingKey &&
    S.bindingByUnit[o.id].port === hierarchy.get(S.current.bindingKey)?.id
  ) {
    bindingKey = S.current.bindingKey;
  }
  if (S.graphMode === mode && S.current.key === key && (S.current.bindingKey || null) === (bindingKey || null)) {
    return;
  }
  const previous = here();
  const crossing = S.graphMode !== mode;
  enterStep(
    { id: o.id, key, bindingKey, view: mode },
    () => {
      const known = new Set([S.current.key, ...S.history.map((step) => step.key), previous.key]);
      if (crossing && mode === "architecture" && S.current.key !== previous.key) {
        S.history.push(here());
      }
      if (liveStep(previous)) {
        S.history.push(previous);
      }
      // A knot that the open knot has brought to its side is reached from it, which is the way back: no knot above it is.
      const brought = hierarchy.get(key).joiners?.some((joiner) => joiner.key === previous.key);
      S.history.push(
        ...(brought
          ? []
          : ancestorsOf(hierarchy.get(key)).filter((above) => above.view === previous.view && !known.has(above.key))),
      );
      clearFrameFocus();
    },
    { restore: crossing && mode === "architecture" },
  );
}

export function resetOverview() {
  if (!S.current.id) {
    fitView();
    return;
  }
  clearFrameFocus();
  S.history = [];
  S.current = { id: null, key: null };
  applyNavigation();
}

/** Back first takes the camera off a frame that is focused, to the framing that it had, and then goes back a knot. */
export function goBack() {
  if (unfocusFrame() || !S.current.id) {
    return;
  }
  const target = S.history.at(-1) || { id: null, key: null, view: S.graphMode };
  const history = S.history.slice(0, -1);
  enterStep(target, () => {
    S.history = history;
  });
}

export function goHistory(i) {
  const chain = S.history.filter((x) => x.id);
  const target = chain[i];
  if (!target) {
    return;
  }
  const history = S.history.slice(0, S.history.indexOf(target));
  enterStep(target, () => {
    clearFrameFocus();
    S.history = history;
  });
}
