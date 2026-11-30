import { texts } from "../../texts/index.ts";
import { cardHTML, makeCard } from "./cards.js";
import { stage } from "./dom.js";
import { select, setPosition, switchGraph } from "./navigation.js";
import { applyScene, requestDraw } from "./scene.js";
import { syncSourcePreview } from "./source.js";
import { S } from "./state.js";

// The graph is marked by what the review says of its cards; a patch alone only has files to show.
export const marking = () => S.reviewMode && S.reviewPlan && Object.keys(S.reviewPlan.items).length > 0;

export const reviewStatusEnabled = { ok: true, change: true, new: true };

const reviewFilter = document.getElementById("review-visibility");

const reviewStatusFilters = document.getElementById("review-status-filters");

// Use the existing canvas hit rectangles. Only the hovered background card
// receives a DOM element, so no hundreds of extra compositing layers are needed.
export function clearReviewHover(redraw = true) {
  if (!S.reviewHoverKey) {
    return;
  }
  const o = S.sceneNodes.get(S.reviewHoverKey);
  S.reviewHoverKey = null;
  if (o?.el) {
    o.el.classList.remove("review-peek");
    if (!o.wanted) {
      o.el.remove();
      o.el = null;
    }
  }
  if (redraw) {
    requestDraw();
  }
}

function reviewHit(e) {
  if (!marking() || S.drag) {
    return null;
  }
  const bounds = stage.getBoundingClientRect(),
    x = e.clientX - bounds.left,
    y = e.clientY - bounds.top;
  let hit = null;
  for (const o of S.sceneNodes.values()) {
    const r = o.rect;
    if (
      !r ||
      o.wanted ||
      o.endAlpha < 0.008 ||
      o.alpha < 0.018 ||
      !reviewStatus(o.id) ||
      !reviewStatusEnabled[reviewStatus(o.id)]
    ) {
      continue;
    }
    if (x >= r.x && x <= r.x + r.w && y >= r.y && y <= r.y + r.h && (!hit || r.z < hit.rect.z)) {
      hit = o;
    }
  }
  return hit;
}

function showReviewHover(o) {
  const status = reviewStatus(o.id);
  if (!status || !reviewStatusEnabled[status]) {
    return;
  }
  if (S.reviewHoverKey === o.key) {
    return;
  }
  clearReviewHover(false);
  S.reviewHoverKey = o.key;
  if (!o.el) {
    o.el = makeCard(o.id, o.key);
  }
  o.el.innerHTML = cardHTML(o.id, S.current.key === o.key);
  o.selected = S.current.key === o.key;
  o.renderedChildren = S.N[o.id].children.length;
  o.el.classList.toggle("selected", o.selected);
  o.el.classList.remove("inactive");
  o.el.classList.add("review-peek");
  o.el.removeAttribute("aria-hidden");
  o.el.tabIndex = 0;
  paintReviewCard(o);
  o.width = o.el.offsetWidth;
  o.height = o.el.offsetHeight;
  setPosition(o);
  requestDraw();
}

export const changeButton = document.getElementById("change-toggle");

export const reviewStatus = (id) => (S.reviewMode && S.reviewPlan?.items[id]?.status) || null;

export function paintReviewCard(o) {
  if (!o.el) {
    return;
  }
  const status = reviewStatus(o.id);
  for (const k of ["ok", "change", "new"]) {
    o.el.classList.toggle("review-" + k, status === k);
  }
  let el = o.el.querySelector(".review-state");
  if (!status) {
    el?.remove();
    return;
  }
  if (!el) {
    el = document.createElement("span");
    el.className = "review-state";
    o.el.append(el);
  }
  const picked = S.current.key === o.key;
  el.classList.toggle("review-problem", picked);
  const item = S.reviewPlan.items[o.id];
  el.textContent = picked ? texts.engine.reviewReason(status, item.reason) : texts.engine.reviewState[status];
  el.title = item.reason;
}

export function mountChangePanel(nav) {
  const panel = document.createElement("section");
  panel.className = "nav-section change-panel";
  panel.id = "change-panel";
  panel.hidden = true;
  nav.prepend(panel);
  S.host.mountChanges(panel);
  changeButton.onclick = () => {
    if (!S.reviewMode && S.graphMode !== "architecture") {
      switchGraph("architecture");
    }
    S.reviewMode = !S.reviewMode;
    document.getElementById("graph-view").disabled = S.reviewMode;
    changeButton.setAttribute("aria-pressed", String(S.reviewMode));
    document.body.classList.toggle("dry-run", S.reviewMode);
    panel.hidden = !S.reviewMode;
    reviewFilter.hidden = !S.reviewMode;
    reviewStatusFilters.hidden = !S.reviewMode;
    if (S.reviewMode) {
      S.reviewVisibility = "blur";
      reviewFilter.value = "blur";
      for (const input of reviewStatusFilters.querySelectorAll("input")) {
        input.checked = true;
        reviewStatusEnabled[input.dataset.reviewStatus] = true;
      }
      S.reviewWasSource = S.sourceVisible;
      S.sourceVisible = false;
      syncSourcePreview();
      panel.scrollIntoView({ block: "nearest" });
    } else {
      showReview(null);
      S.sourceVisible = S.reviewWasSource;
      syncSourcePreview();
    }
    applyScene();
    S.host.reviewing(S.reviewMode);
  };
}

// The review belongs to the graph that it was made for: nothing of it outlives that graph.
export function clearReview() {
  S.reviewPicked = null;
  S.reviewPreviewOverride = null;
  S.reviewFileChoice = null;
  S.sourceRenderKey = null;
  S.previewFitCache = null;
  clearReviewHover(false);
  S.reviewPlan = null;
  S.contextSprites.clear();
}

export function showReview(plan) {
  clearReview();
  S.reviewPlan = plan;
  if (S.reviewMode) {
    applyScene(false, true);
  }
}

export function mountReview() {
  reviewStatusFilters.addEventListener("change", (e) => {
    const status = e.target.dataset.reviewStatus;
    if (!status) {
      return;
    }
    reviewStatusEnabled[status] = e.target.checked;
    if (marking()) {
      applyScene(false, true);
    }
  });
  stage.addEventListener("pointermove", (e) => {
    if (!marking() || S.drag || e.pointerType === "touch") {
      return;
    }
    const card = e.target.closest(".node:not(.inactive)");
    if (card) {
      if (card.dataset.key !== S.reviewHoverKey) {
        clearReviewHover();
      }
      return;
    }
    const hit = reviewHit(e);
    if (hit) {
      showReviewHover(hit);
    } else {
      clearReviewHover();
    }
  });
  stage.addEventListener("pointerleave", () => clearReviewHover());
  // Clicking an exposed background sprite without a prior hover (touch,
  // for example) uses the same hit test and ordinary layer navigation.
  stage.addEventListener(
    "pointerdown",
    (e) => {
      if (e.button !== 0 || e.target.closest(".node")) {
        return;
      }
      const hit = reviewHit(e);
      if (!hit) {
        return;
      }
      e.preventDefault();
      e.stopImmediatePropagation();
      showReviewHover(hit);
      select(hit.key);
    },
    true,
  );
  reviewFilter.addEventListener("change", () => {
    S.reviewVisibility = reviewFilter.value;
    if (marking()) {
      applyScene(false, true);
    }
  });
}
