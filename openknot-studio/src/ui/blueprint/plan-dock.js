import { texts } from "../../texts/index.ts";
import { S } from "./state.js";

// The panel of the plan is a panel of its own, left of the graph: it scrolls by itself and its width is the user's.
const dock = document.createElement("aside");
const panel = document.createElement("section");
const resizer = document.createElement("div");
const MIN_WIDTH = 240;
// What the graph keeps of the width of the body, whatever the panels take.
const GRAPH_MIN_WIDTH = 320;
// The width that the user chose, which a narrow viewport only limits for as long as it is narrow, and the width that is shown.
let chosenWidth = 320;
let shownWidth = chosenWidth;

/** The widest that the panel may be: the graph keeps its room. */
function maxWidth() {
  return Math.max(MIN_WIDTH, document.getElementById("studio-body").clientWidth - GRAPH_MIN_WIDTH);
}

/** Show the width that the user chose, held by the room that there is now. The choice itself is not changed by it. */
function applyWidth() {
  const max = maxWidth();
  shownWidth = Math.round(Math.min(Math.max(chosenWidth, MIN_WIDTH), max));
  dock.style.setProperty("--plan-width", `${shownWidth}px`);
  resizer.setAttribute("aria-valuemin", String(MIN_WIDTH));
  resizer.setAttribute("aria-valuemax", String(max));
  resizer.setAttribute("aria-valuenow", String(shownWidth));
}

/** The user chooses a width: it is kept within what the room allows now, and is what comes back when the room grows. */
function setWidth(width) {
  chosenWidth = Math.min(Math.max(width, MIN_WIDTH), maxWidth());
  applyWidth();
}

export function showPlanDock(on) {
  document.getElementById("plan-toggle").setAttribute("aria-expanded", String(on));
  dock.hidden = !on;
  if (on) {
    applyWidth();
  }
}

export function mountPlanDock() {
  dock.className = "plan-dock";
  dock.id = "plan-dock";
  dock.setAttribute("aria-label", texts.planPanel.title);
  panel.className = "plan-panel";
  panel.id = "plan-panel";
  dock.hidden = !S.planOpen;
  resizer.className = "plan-resizer";
  resizer.setAttribute("role", "separator");
  resizer.setAttribute("aria-orientation", "vertical");
  resizer.setAttribute("aria-label", texts.planPanel.resizeLabel);
  resizer.tabIndex = 0;
  dock.append(panel, resizer);
  document.getElementById("workspace").before(dock);
  S.host.mountPlan(panel);
  applyWidth();
  resizer.addEventListener("pointerdown", (e) => {
    if (e.button !== 0) {
      return;
    }
    e.preventDefault();
    const startX = e.clientX,
      startWidth = dock.offsetWidth;
    resizer.setPointerCapture(e.pointerId);
    dock.classList.add("resizing");
    const move = (m) => setWidth(startWidth + m.clientX - startX);
    const end = () => {
      resizer.removeEventListener("pointermove", move);
      resizer.removeEventListener("pointerup", end);
      resizer.removeEventListener("pointercancel", end);
      dock.classList.remove("resizing");
    };
    resizer.addEventListener("pointermove", move);
    resizer.addEventListener("pointerup", end);
    resizer.addEventListener("pointercancel", end);
  });
  resizer.addEventListener("keydown", (e) => {
    const step = e.shiftKey ? 48 : 16;
    if (e.key === "ArrowLeft" || e.key === "ArrowRight") {
      e.preventDefault();
      setWidth(shownWidth + (e.key === "ArrowRight" ? step : -step));
    }
  });
  // The room of the graph is kept when the window changes, and the width that the user chose comes back when it grows.
  addEventListener("resize", applyWidth);
}
