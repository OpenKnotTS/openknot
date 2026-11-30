import { fitDistance, fitTarget } from "./details.js";
import { openImplementation } from "./lenses.js";
import { V, clamp } from "./math.js";
import { closeNodeMenu } from "./menu.js";
import { graphKey, graphTitles, hierarchy, isUow } from "./model.js";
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

export function switchGraph(mode, focusId = null) {
  if (S.reviewMode && mode !== "architecture") {
    return;
  }
  if (!graphTitles[mode]) {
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
  document.getElementById("graph-view").value = mode;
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
    const key = graphKey(mode, focusId),
      o = hierarchy.get(key);
    if (o) {
      S.history.push({ ...S.current });
      const chain = [];
      for (let a = o.parent ? hierarchy.get(o.parent) : null; a; a = a.parent ? hierarchy.get(a.parent) : null) {
        chain.unshift(a);
      }
      for (const a of chain) {
        S.history.push({ id: a.id, key: a.key, anchor: { ...a.home } });
      }
      S.current = { id: o.id, key, anchor: { ...o.home } };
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
