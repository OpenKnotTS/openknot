import { stage } from "./dom.js";
import { clamp } from "./math.js";
import { fit, goBack, resetOverview, switchGraph, zoomBy } from "./navigation.js";
import { mountNavigator } from "./navigator.js";
import { readColors, requestDraw, resize } from "./scene.js";
import { S } from "./state.js";

function stopDrag() {
  S.drag = null;
  stage.classList.remove("dragging");
}

// The host says whether it has a full screen, and the button is there only then.
export const full = document.getElementById("fullscreen");

export function mountControls() {
  stage.addEventListener("pointerdown", (e) => {
    if (e.button !== 0 || e.target.closest(".node")) {
      return;
    }
    S.drag = { x: e.clientX, y: e.clientY, yaw: S.goal.yaw, pitch: S.goal.pitch, id: e.pointerId };
    stage.setPointerCapture(e.pointerId);
    stage.classList.add("dragging");
  });
  stage.addEventListener("pointermove", (e) => {
    if (!S.drag || e.pointerId !== S.drag.id) {
      return;
    }
    S.goal.yaw = clamp(S.drag.yaw - (e.clientX - S.drag.x) * 0.0032, -0.55, 0.55);
    S.goal.pitch = clamp(S.drag.pitch + (e.clientY - S.drag.y) * 0.0026, -0.32, 0.32);
    requestDraw();
  });
  stage.addEventListener("pointerup", stopDrag);
  stage.addEventListener("pointercancel", stopDrag);
  stage.addEventListener(
    "wheel",
    (e) => {
      e.preventDefault();
      zoomBy(Math.exp(e.deltaY * 0.0008));
    },
    { passive: false },
  );
  document.getElementById("back").onclick = goBack;
  document.getElementById("overview").onclick = resetOverview;
  document.getElementById("fit").onclick = fit;
  document.getElementById("plus").onclick = () => zoomBy(0.88);
  document.getElementById("minus").onclick = () => zoomBy(1.14);
  full.hidden = true;
  full.onclick = () => S.host.toggleFullscreen();
  document.addEventListener("keydown", (e) => {
    if (e.target.closest("textarea,input,select,dialog")) {
      return;
    }
    if (e.key === "Escape") {
      goBack();
    }
    if (e.key === "+" || e.key === "=") {
      zoomBy(0.88);
    }
    if (e.key === "-") {
      zoomBy(1.14);
    }
  });
  document.getElementById("graph-view").addEventListener("change", (e) => switchGraph(e.target.value));
  new ResizeObserver(resize).observe(stage);
  readColors();
  resize();
  mountNavigator();
}
