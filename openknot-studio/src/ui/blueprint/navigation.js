import { texts } from "../../texts/index.ts";
import { categories, hasPicker, modeOf } from "../categories.ts";
import { fitDistance, fitTarget } from "./details.js";
import { openImplementation } from "./lenses.js";
import { V, clamp } from "./math.js";
import { closeNodeMenu } from "./menu.js";
import { categoryOfMode, graphTitle, hierarchy, isUow, kindOfMode } from "./model.js";
import { marking } from "./review.js";
import { applyScene, project, requestDraw } from "./scene.js";
import { S } from "./state.js";

export function architectureKey(id) {
  if (hierarchy.has(id) && !hierarchy.get(id).alternate && !hierarchy.get(id).reference) {
    return id;
  }
  const choices = [...hierarchy.values()].filter((o) => !o.alternate && !o.reference && o.id === id);
  // Prefer the original architecture occurrence, not a Unit of Work scope copy.
  return choices.find((o) => !isUow(o.root))?.key || choices[0]?.key;
}

/** The picker of the kinds of the category that is shown: only a category that has kinds to pick shows it. */
export function syncCategory() {
  const category = categoryOfMode(S.graphMode),
    kind = kindOfMode(S.graphMode),
    picker = document.getElementById("kind-picker"),
    kinds = S.pickers[category] ?? [];
  document.getElementById("graph-view").value = category;
  picker.replaceChildren(
    ...[{ kind: "", label: texts.blueprint.picker.all }, ...kinds].map(({ kind: value, label }) => {
      const option = document.createElement("option");
      option.value = value;
      option.textContent = label;
      return option;
    }),
  );
  picker.value = kind ?? "";
  picker.hidden = !hasPicker(category);
}

/** Show a category, and one kind of it when it has a picker; a card of it is opened when there is one. */
export function openCategory(category, kind = null, focusId = null) {
  switchGraph(modeOf(category, kind), focusId);
}

export function mountCategories() {
  const view = document.getElementById("graph-view"),
    picker = document.getElementById("kind-picker");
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
  picker.setAttribute("aria-label", texts.blueprint.picker.label);
  picker.title = texts.blueprint.picker.title;
  view.addEventListener("change", () => openCategory(view.value));
  picker.addEventListener("change", () => openCategory(categoryOfMode(S.graphMode), picker.value || null));
  syncCategory();
}

// The occurrence of a card that a row of another leads to: below it when it has one there, else anywhere in the view that is
// shown, else in the architecture, else in the first of the other views that has the card, in the order that they are built
// in. Nothing when no view has it: a row that leads nowhere is not a link.
export function linkedKey(fromKey, id) {
  const here = [...hierarchy.values()].filter((o) => o.id === id && (o.alternate ?? "architecture") === S.graphMode);
  return (
    here.find((o) => o.parent === fromKey)?.key ??
    here[0]?.key ??
    architectureKey(id) ??
    [...hierarchy.values()].find((o) => o.id === id && o.alternate)?.key
  );
}

export function openLinked(fromKey, id) {
  const key = linkedKey(fromKey, id);
  if (key) {
    select(key);
  }
}

// The first occurrence of a card in a view: the root that shows it, or the card that holds it.
export const occurrenceIn = (mode, id) => [...hierarchy.values()].find((o) => o.alternate === mode && o.id === id);

// The cards above an occurrence of a view, from its root, which are the way back from it.
export const ancestorsOf = (o) => {
  const chain = [];
  for (let a = o.parent ? hierarchy.get(o.parent) : null; a; a = a.parent ? hierarchy.get(a.parent) : null) {
    chain.unshift({ id: a.id, key: a.key, anchor: { ...a.home } });
  }
  return chain;
};

// Open an occurrence of a view, which is the card that the view has now, with the way back to what it was.
export function openOccurrence(o) {
  S.history.push({ ...S.current }, ...ancestorsOf(o));
  S.current = { id: o.id, key: o.key, anchor: { ...o.home } };
}

export function switchGraph(mode, focusId = null) {
  if (S.reviewMode && mode !== "architecture") {
    return;
  }
  if (!graphTitle(mode)) {
    return;
  }
  if (S.graphMode === mode && !focusId) {
    resetOverview();
    return;
  }
  closeNodeMenu();
  if (S.graphMode === "architecture" && mode !== "architecture") {
    S.savedArchitecture = {
      current: { ...S.current, anchor: { ...S.current.anchor } },
      history: S.history.map((h) => ({ ...h, anchor: { ...h.anchor } })),
      goal: { ...S.goal, target: { ...S.goal.target } },
    };
  }
  S.graphMode = mode;
  document.body.classList.toggle("alternate-graph", mode !== "architecture");
  syncCategory();
  let restoreCamera = false;
  if (mode === "architecture" && S.savedArchitecture) {
    S.current = S.savedArchitecture.current;
    S.history = S.savedArchitecture.history;
    S.goal = S.savedArchitecture.goal;
    restoreCamera = true;
    S.savedArchitecture = null;
  } else {
    S.current = { id: null, key: null, anchor: V() };
    S.history = [];
  }
  if (focusId && mode !== "architecture") {
    const o = occurrenceIn(mode, focusId);
    if (o) {
      openOccurrence(o);
    }
  }
  applyScene(false, restoreCamera);
}

export function openInArchitecture(id, implementation = false) {
  const key = architectureKey(id);
  if (!key) {
    return;
  }
  if (S.graphMode !== "architecture") {
    switchGraph("architecture");
  }
  if (implementation && S.plugByPort[id]) {
    openImplementation(key);
  } else {
    select(key);
  }
}

export function select(key, bindingKey = null) {
  const o = S.sceneNodes.get(key) || S.sceneNodes.get(architectureKey(key));
  if (!o) {
    return;
  }
  key = o.key;
  if (o.reference) {
    const target = architectureKey(o.id);
    if (target && target !== key) {
      select(target, bindingKey);
      return;
    }
    const alt = [...hierarchy.values()].find((x) => x.id === o.id && x.alternate);
    if (alt && !S.reviewMode) {
      select(alt.key);
      return;
    }
    // A reference to an unexpanded contract can still be inspected in place.
  }
  if (o.alternate && S.graphMode !== o.alternate) {
    switchGraph(o.alternate, o.id);
    return;
  }
  if (!o.alternate && S.graphMode !== "architecture") {
    openInArchitecture(o.id);
    return;
  }
  if (
    S.bindingByUnit[o.id] &&
    !bindingKey &&
    S.current.bindingKey &&
    S.bindingByUnit[o.id].port === hierarchy.get(S.current.bindingKey)?.id
  ) {
    bindingKey = S.current.bindingKey;
  }
  if (S.current.key === key && (S.current.bindingKey || null) === (bindingKey || null)) {
    return;
  }
  S.reviewPicked = null;
  S.history.push({ ...S.current, anchor: { ...S.current.anchor } });
  S.current = { id: o.id, key, anchor: { ...o.end }, bindingKey };
  applyScene();
}

export function resetOverview() {
  if (!S.current.id) {
    fit();
    return;
  }
  S.history = [];
  S.current = { id: null, key: null, anchor: V() };
  applyScene();
}

export function goBack() {
  if (!S.current.id) {
    return;
  }
  S.current = S.history.pop() || { id: null, key: null, anchor: V() };
  applyScene();
}

export function goHistory(i) {
  const chain = S.history.filter((x) => x.id);
  const target = chain[i];
  if (!target) {
    return;
  }
  const at = S.history.indexOf(target);
  S.history = S.history.slice(0, at);
  S.current = target;
  applyScene();
}

export function fit() {
  S.goal = { target: fitTarget(), distance: fitDistance(), yaw: 0, pitch: 0 };
  requestDraw();
}

export function zoomBy(f) {
  S.goal.distance = clamp(S.goal.distance * f, fitDistance() * 0.58, fitDistance() * 1.85);
  requestDraw();
}

export function setPosition(o) {
  const p = project(o.p);
  if (!p || o.alpha < 0.008) {
    if (o.el) {
      o.el.style.opacity = 0;
    }
    o.rect = null;
    return;
  }
  const u = isUow(o.id) && !o.reference,
    width = u ? 238 : 224,
    height = o.el ? o.height : u ? 135 : 91,
    worldWidth = u ? 5.7 : 5.2;
  const scale = clamp(((S.focal / p.z) * worldWidth) / width, 0.13, 2.1),
    w = width * scale,
    h = height * scale,
    x = p.x - w / 2,
    y = p.y - h / 2;
  o.rect = { x, y, w, h, cx: p.x, cy: p.y, z: p.z, scale };
  if (o.el) {
    const transform = `translate3d(${x.toFixed(2)}px,${y.toFixed(2)}px,0) scale(${scale.toFixed(4)})`,
      opacity = (S.reviewHoverKey === o.key && marking() ? 1 : o.alpha * o.domMix).toFixed(3),
      z = String(Math.round(500 - p.z * 5) + (o.key === S.current.key ? 150 : 0));
    if (o.el.style.transform !== transform) {
      o.el.style.transform = transform;
    }
    if (o.el.style.opacity !== opacity) {
      o.el.style.opacity = opacity;
    }
    if (o.el.style.zIndex !== z) {
      o.el.style.zIndex = z;
    }
  }
}
