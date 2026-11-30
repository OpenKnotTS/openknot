export const stage = document.getElementById("stage"),
  canvas = document.getElementById("canvas"),
  ctx = canvas.getContext("2d"),
  nodeLayer = document.getElementById("nodes"),
  labelLayer = document.getElementById("labels");

// Only the blurred background needs a raster surface. Keep it independent of
// the full-resolution wireframe and DOM cards (especially on Retina screens).
export const depthCanvas = document.createElement("canvas"),
  depthCtx = depthCanvas.getContext("2d");

export const reduced = matchMedia("(prefers-reduced-motion: reduce)").matches;
