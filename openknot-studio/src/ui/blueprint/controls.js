import { texts } from "../../texts/index.ts";
import { closedByEscape, hasOwnKeys, isShortcut } from "../keys.ts";
import { hud, lists, onStage, overflows, stage } from "./dom.js";
import { mountFileView } from "./file-view.js";
import { chooseView } from "./focus-view.js";
import { framePagedAt, turnFrame } from "./frame-pager.js";
import { clamp } from "./math.js";
import { goBack, mountCategories, resetOverview, select } from "./navigation.js";
import { mountPlanDock } from "./plan-dock.js";
import {
  cameraTurn,
  fitView,
  focusFrame,
  focusedBlock,
  knotBehind,
  panBy,
  resize,
  turnCamera,
  zoomAt,
} from "./scene/index.js";
import { mountGraphSearch } from "./search.js";
import { S } from "./state.js";
import { readColors } from "./theme.js";

/** How far a press may move, in pixels, and still be a click: a finger is less steady than a mouse. */
const clickRadius = (pointerType) => (pointerType === "touch" ? 10 : 4);

/** The pointers that are down on the stage, by their ID, and where each is on it: one drags the view, and two also pinch it. */
const pointers = new Map();

/** Whether an element is in a list of a knot that has more than it shows, which the wheel and a finger scroll. */
function inScrolledList(element) {
  const list = element.closest(lists);
  return !!list && overflows(list);
}

/** What holds the view: the middle of the first two pointers that are down, or the only one, and how far apart they are. */
function gripOf() {
  const [a, b = a] = pointers.values();
  return { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2, spread: Math.max(1, Math.hypot(a.x - b.x, a.y - b.y)) };
}

/** The press is a drag from here on: the stage has its pointers wherever they go, and a knot that is under one is not clicked. */
function startMoving() {
  S.drag.moving = true;
  for (const id of pointers.keys()) {
    stage.setPointerCapture(id);
  }
}

function stopDrag() {
  pointers.clear();
  S.drag = null;
  stage.classList.remove("dragging");
}

/**
 * A pointer that is pressed on the stage holds the view. A mouse on a knot or a pager does not, as it clicks it or selects its text; a
 * finger does, as the knots may fill the stage, and it is still a tap on the knot until it moves.
 */
function press(e) {
  const free = !e.target.closest(".node, .frame-pager");
  const touch = e.pointerType === "touch";
  if (e.button !== 0 || !(free || touch) || (touch && inScrolledList(e.target))) {
    return;
  }
  if (!S.drag || e.isPrimary) {
    pointers.clear();
    S.drag = { free, orbit: e.shiftKey, moving: false };
  }
  pointers.set(e.pointerId, onStage(e));
  S.drag.grip = gripOf();
  if (free) {
    stage.setPointerCapture(e.pointerId);
  }
  if (pointers.size > 1) {
    startMoving();
  }
  stage.classList.add("dragging");
}

/**
 * A drag moves the camera across the view, so that what is shown follows the pointers, and a pinch brings it nearer by as much as the
 * fingers part, about the middle of them. With Shift a drag turns the camera round what it looks at.
 */
function drag(e) {
  if (!pointers.has(e.pointerId)) {
    return;
  }
  pointers.set(e.pointerId, onStage(e));
  const { grip: last, orbit, moving } = S.drag,
    grip = gripOf();
  const dx = grip.x - last.x,
    dy = grip.y - last.y;
  if (!moving) {
    if (Math.hypot(dx, dy) < clickRadius(e.pointerType)) {
      return;
    }
    startMoving();
  }
  S.drag.grip = grip;
  if (orbit) {
    const { yaw, pitch } = cameraTurn();
    turnCamera({ yaw: clamp(yaw - dx * 0.0032, -0.55, 0.55), pitch: clamp(pitch + dy * 0.0026, -0.32, 0.32) });
    return;
  }
  panBy(dx, dy);
  if (pointers.size > 1) {
    zoomAt(last.spread / grip.spread, grip);
  }
}

/** A pointer is lifted: those that are still down go on from where they are. Whether it was one that held the view. */
function release({ pointerId }) {
  if (!pointers.delete(pointerId)) {
    return false;
  }
  if (pointers.size) {
    S.drag.grip = gripOf();
  } else {
    stopDrag();
  }
  return true;
}

/** A press that did not move opens the knot of the background that it is on, or else takes the camera to the frame in pages. */
function tap(point) {
  const knot = knotBehind(point);
  if (knot) {
    select(knot);
    return;
  }
  const frame = framePagedAt(point);
  if (frame && frame.key !== focusedBlock()?.key) {
    focusFrame(frame.key);
  }
}

// The host says whether it has a full screen, and the button is there only then.
export const full = document.getElementById("fullscreen");

// The switch between the two views of a plan, which is there only while a plan is marked on the graph.
const viewSwitch = document.createElement("div");

/** Show the switch when there is a plan to look at, with the view that is shown pressed. */
export function syncViewSwitch({ offered, view }) {
  viewSwitch.hidden = !offered;
  for (const button of viewSwitch.querySelectorAll("button")) {
    button.setAttribute("aria-pressed", String(button.dataset.view === view));
  }
}

function mountViewSwitch() {
  const { focus } = texts.blueprint;
  viewSwitch.id = "focus-view";
  viewSwitch.className = "view-switch";
  viewSwitch.setAttribute("role", "group");
  viewSwitch.setAttribute("aria-label", focus.switchLabel);
  for (const [view, label, hint] of [
    ["normal", focus.normal, focus.normalTitle],
    ["focused", focus.focused, focus.focusedTitle],
  ]) {
    const button = document.createElement("button");
    button.type = "button";
    button.dataset.view = view;
    button.title = hint;
    button.textContent = label;
    button.addEventListener("click", () => chooseView(view));
    viewSwitch.append(button);
  }
  // It is where the filters of the review are, which the Focused view has none of.
  document.getElementById("review-options-toggle").before(viewSwitch);
  syncViewSwitch({ offered: false, view: S.planView });
}

/** Below this height, in pixels, a stage is low: the HUD is laid out in less, and the filters of a review are under a button. */
const lowStage = 400;

/** Lay the page out for the size that the stage has now. */
function fitStage() {
  const low = stage.clientHeight < lowStage;
  stage.parentElement.classList.toggle("low", low);
  document.getElementById("review-options").toggleAttribute("popover", low);
  resize();
}

/** Draw for the screen that the page is on, which may be of another resolution at the same size: a query is of one resolution alone. */
function followResolution() {
  matchMedia(`(resolution: ${devicePixelRatio}dppx)`).addEventListener(
    "change",
    () => {
      fitStage();
      followResolution();
    },
    { once: true },
  );
}

export function mountControls() {
  stage.addEventListener("pointerdown", press);
  stage.addEventListener("pointermove", drag);
  stage.addEventListener("pointerup", (e) => {
    const { moving, free } = S.drag ?? {};
    if (release(e) && free && !moving) {
      tap(onStage(e));
    }
  });
  stage.addEventListener("pointercancel", release);
  // A long press of a finger asks for the menu, as the right button does: what the finger does after is not a drag or a tap.
  stage.addEventListener("contextmenu", stopDrag);
  stage.addEventListener(
    "wheel",
    (e) => {
      if (inScrolledList(e.target)) {
        return;
      }
      e.preventDefault();
      // The pinch of a trackpad comes as a wheel with Ctrl, whose delta is a hundred times the logarithm of its scale.
      zoomAt(Math.exp(e.deltaY * (e.ctrlKey ? 0.01 : 0.0008)), onStage(e));
    },
    { passive: false },
  );
  document.getElementById("back").onclick = goBack;
  document.getElementById("overview").onclick = resetOverview;
  document.getElementById("fit").onclick = fitView;
  document.getElementById("plus").onclick = () => zoomAt(0.88);
  document.getElementById("minus").onclick = () => zoomAt(1.14);
  full.hidden = true;
  full.onclick = () => S.host.toggleFullscreen();
  // Where the pointer is on the stage, which says the frame that the arrows turn the pages of.
  let pointer = null;
  stage.addEventListener("pointermove", (e) => {
    pointer = onStage(e);
  });
  stage.addEventListener("pointerleave", () => {
    pointer = null;
  });
  closedByEscape("back", { isOpen: () => !hasOwnKeys(document.activeElement), close: goBack });
  document.addEventListener("keydown", (e) => {
    if (isShortcut(e) || document.querySelector(":popover-open") || hasOwnKeys(e.target)) {
      return;
    }
    // The arrows turn the pages of the frame that the pointer is over, when the user is looking at the stage: the code, the menu
    // and the rest of the page have them.
    if (
      (e.key === "ArrowLeft" || e.key === "ArrowRight") &&
      (e.target === document.body || stage.contains(e.target)) &&
      pointer &&
      turnFrame(framePagedAt(pointer)?.key, e.key === "ArrowLeft" ? -1 : 1)
    ) {
      e.preventDefault();
    }
    if (e.key === "+" || e.key === "=") {
      zoomAt(0.88);
    }
    if (e.key === "-") {
      zoomAt(1.14);
    }
    if (e.key === "f" || e.key === "F") {
      fitView();
    }
  });
  // The knots are framed below the HUD, which is as high as what it says: the stage and the HUD are laid out again alike.
  const observer = new ResizeObserver(fitStage);
  observer.observe(stage);
  observer.observe(hud);
  followResolution();
  readColors();
  fitStage();
  mountViewSwitch();
  mountPlanDock();
  mountGraphSearch();
  mountCategories();
  mountFileView();
}
