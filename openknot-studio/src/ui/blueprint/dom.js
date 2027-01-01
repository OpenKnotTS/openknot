export const stage = document.getElementById("stage"),
  canvas = document.getElementById("canvas"),
  ctx = canvas.getContext("2d"),
  nodeLayer = document.getElementById("nodes"),
  labelLayer = document.getElementById("labels"),
  pagerLayer = document.getElementById("frame-pagers"),
  hud = document.getElementById("hud");

// Only the blurred background needs a raster surface. Keep it independent of
// the full-resolution wireframe and DOM knots (especially on Retina screens).
export const depthCanvas = document.createElement("canvas"),
  depthCtx = depthCanvas.getContext("2d");

/** Whether the user wants less motion, which `matches` says as it is now. */
export const reducedMotion = matchMedia("(prefers-reduced-motion: reduce)");

/** Where an event of a pointer is on the stage. */
export function onStage({ clientX, clientY }) {
  const { left, top } = stage.getBoundingClientRect();
  return { x: clientX - left, y: clientY - top };
}

/** The lists of a knot, which have the wheel and a finger to themselves while they have more than they show. */
export const lists = ".node-details, .node-list, .knot-sections";
export const overflows = (list) => list.scrollHeight > list.clientHeight;
