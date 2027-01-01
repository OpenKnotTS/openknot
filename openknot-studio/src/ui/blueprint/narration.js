import { texts } from "../../texts/index.ts";
import { closedByEscape, hasOwnArrows, isShortcut } from "../keys.ts";
import { markdown, markdownLinks } from "../markdown.ts";
import { hud, stage } from "./dom.js";
import { closeFileView } from "./file-view.js";
import { syncFocus } from "./focus-view.js";
import { focusMode } from "./focus.js";
import { clamp } from "./math.js";
import { enterStep, here, occurrenceIn } from "./navigation.js";
import { drawnKnot } from "./scene/index.js";
import { S } from "./state.js";
import { measureViewTop } from "./view-margin.js";

// Narrate: the chat tells a flow on the graph, step by step. Its knots alone are shown, in the Focused view: all of them until it
// starts, and then those that it has come to, each with its number, over the rest, which are blurred. The knot of the step is open and
// the link that leads to it marked, and a panel beside the knot says what happens there.

const panel = document.getElementById("narration"),
  titleLabel = document.getElementById("narration-title"),
  closeButton = document.getElementById("narration-close"),
  body = document.getElementById("narration-body"),
  controls = document.getElementById("narration-steps"),
  previous = document.getElementById("narration-previous"),
  count = document.getElementById("narration-step"),
  next = document.getElementById("narration-next");

markdownLinks(body, (uri) => S.host.openLink(uri));

/** The space, in pixels, between the panel and its knot, and between the panel and the edges of the stage. */
const GAP = 10,
  EDGE = 8;
/** The element of the knot that the panel is beside, and what the panel was placed by last, so that it is not written again. */
let anchor = null,
  placed = "";

/**
 * Put the panel beside its knot, on the side that has room for it, right, left, below or above, and inside the stage, below the HUD
 * (which keeps its status line, wherever it ends). When no side has room, it is where it overlaps the knot the least.
 */
export function placeNarration() {
  // An element that is not painted (not yet, or not any more) has client rects, and is no place to be beside.
  if (panel.hidden || !anchor?.isConnected || !anchor.checkVisibility({ visibilityProperty: true })) {
    return;
  }
  measureViewTop();
  const field = stage.getBoundingClientRect();
  const knot = anchor.getBoundingClientRect();
  panel.style.setProperty("--narration-space", `${Math.max(0, field.height - S.viewTop - EDGE)}px`);
  const width = panel.offsetWidth;
  const height = panel.offsetHeight;
  const key = [field.left, field.top, field.width, field.height, S.viewTop]
    .concat(knot.left, knot.top, knot.width, knot.height, width, height)
    .join(",");
  if (key === placed) {
    return;
  }
  placed = key;
  const bounds = {
    left: field.left + EDGE,
    top: field.top + S.viewTop,
    right: field.right - EDGE,
    bottom: field.bottom - EDGE,
  };
  const beside = knot.top + knot.height / 2 - height / 2;
  const under = knot.left + knot.width / 2 - width / 2;
  const sides = [
    { left: knot.right + GAP, top: beside },
    { left: knot.left - GAP - width, top: beside },
    { left: under, top: knot.bottom + GAP },
    { left: under, top: knot.top - GAP - height },
  ].map((side) => {
    const left = clamp(side.left, bounds.left, Math.max(bounds.left, bounds.right - width));
    const top = clamp(side.top, bounds.top, Math.max(bounds.top, bounds.bottom - height));
    const across = Math.min(left + width, knot.right) - Math.max(left, knot.left);
    const down = Math.min(top + height, knot.bottom) - Math.max(top, knot.top);
    return { left, top, overlap: across > 0 && down > 0 ? across * down : 0 };
  });
  // The first side that does not cover the knot, in the order above; else the side that covers the least.
  const best = sides.reduce((a, b) => (b.overlap < a.overlap ? b : a));
  const origin = panel.offsetParent.getBoundingClientRect();
  panel.style.left = `${Math.round(best.left - origin.left)}px`;
  panel.style.top = `${Math.round(best.top - origin.top)}px`;
}

/** What the scene draws has changed: the panel stays beside the knot of its step, and the narration ends when that is not drawn. */
export function keepNarration() {
  if (!S.narration) {
    return;
  }
  // Until the flow starts the panel is beside the knot that it starts from.
  const { steps, at } = S.narration;
  const drawn = drawnKnot([steps[Math.max(at, 0)].id], anchor?.dataset.key);
  if (!drawn) {
    closeNarration();
    return;
  }
  anchor = drawn.el;
  placed = "";
  placeNarration();
}

/**
 * Go to a step, and open its knot, or to before the first (-1), where the flow is shown whole and no knot is open. The way back of the
 * view is the flow as a whole, and not the steps that were gone through.
 */
function goTo(at) {
  const { steps } = S.narration;
  if (at < -1 || at >= steps.length) {
    return;
  }
  const { id = null, text = "" } = steps[at] ?? {};
  S.narration.at = at;
  enterStep({ id, key: id && occurrenceIn(focusMode, id).key, view: focusMode }, () => {
    S.history = [];
  });
  body.innerHTML = markdown(text);
  body.scrollTop = 0;
  body.hidden = !text;
  count.textContent = texts.narration.step(at + 1, steps.length);
  previous.disabled = at < 0;
  next.disabled = at === steps.length - 1;
  next.textContent = at < 0 ? texts.narration.start : texts.narration.next;
  keepNarration();
}

/** Narrate a flow: its title, and its steps, each with its knot, the knot of an earlier step that leads to it, and what is said there. */
export function narrate(title, steps) {
  // The flow is seen on the graph, which a file that is open lies over.
  closeFileView();
  // A flow that is narrated from another one is left for where the first was begun.
  const { back = here(), history = S.history, opener = document.activeElement } = S.narration ?? {};
  S.narration = { title, steps, knots: steps.map(({ id }) => id), at: -1, back, history, opener };
  titleLabel.textContent = titleLabel.title = title;
  panel.hidden = false;
  S.host.narrating(true);
  syncFocus();
  goTo(-1);
}

/** The panel is closed, and the view is as it was before the narration, unless the user went to another view, which is what ended it. */
export function closeNarration({ returning = true } = {}) {
  if (!S.narration) {
    return;
  }
  const { back, history, opener } = S.narration;
  const focused = panel.contains(document.activeElement);
  S.narration = anchor = null;
  panel.hidden = true;
  S.host.narrating(false);
  body.replaceChildren();
  if (returning) {
    syncFocus();
    enterStep(back, () => {
      S.history = history;
    });
  }
  if (focused && opener?.isConnected) {
    opener.focus({ preventScroll: true });
  }
}

export function mountNarration() {
  closeButton.title = texts.narration.close;
  closeButton.setAttribute("aria-label", texts.narration.close);
  closeButton.addEventListener("click", () => closeNarration());
  controls.setAttribute("aria-label", texts.narration.controls);
  previous.textContent = texts.narration.previous;
  previous.addEventListener("click", () => goTo(S.narration.at - 1));
  next.addEventListener("click", () => goTo(S.narration.at + 1));
  closedByEscape("narration", { isOpen: () => !!S.narration, close: closeNarration });
  document.addEventListener(
    "keydown",
    (e) => {
      if (!S.narration || isShortcut(e)) {
        return;
      }
      // The arrows go through the steps, but for what has them itself; the pages of a frame have them otherwise.
      const by = { ArrowLeft: -1, ArrowRight: 1 }[e.key];
      if (by && !hasOwnArrows(e.target)) {
        e.preventDefault();
        e.stopPropagation();
        goTo(S.narration.at + by);
      }
    },
    true,
  );
  const placement = new ResizeObserver(placeNarration);
  for (const element of [panel, stage, hud]) {
    placement.observe(element);
  }
}
