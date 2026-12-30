import { clamp } from "../math.js";
import { depthOf, maxBlur, spreadOf } from "./rule.js";

export const visible = 0.015;

export function emphasisOf(status, review) {
  if (!review) {
    return "plain";
  }
  if (!review.enabled[status ?? "ok"] || (review.visibility === "hide" && !status)) {
    return "hidden";
  }
  if (status) {
    return "marked";
  }
  return review.visibility === "blur" ? "receded" : "plain";
}

/** A flow is shown whole until it starts, and then each knot is blurred until the flow has come to it, which `told` says. */
export const emphasisIn = ({ at }, told) => (at < 0 || told.length ? "plain" : "awaited");

export function look(slot, layers, front, emphasis = "plain", status = null, line = null) {
  const { level, x, y } = slot;
  const scale = spreadOf(slot, front.d);
  const p = {
    x: front.x + (x - front.x) * scale,
    y: front.y + (y - front.y) * scale,
    z: front.z - depthOf(slot),
  };
  let { blur, opacity } = layers[level];
  if (emphasis === "marked") {
    opacity = Math.max(0.65, opacity);
  } else if (emphasis === "hidden") {
    opacity = 0;
  } else if (emphasis === "receded") {
    opacity = clamp(opacity * 0.42, 0.13, 0.42);
    blur = Math.min(blur + 1, maxBlur);
  } else if (emphasis === "awaited") {
    opacity *= 0.42;
    blur = maxBlur;
  }
  return {
    p,
    form: level === 0 ? 1 : 0,
    blur,
    opacity,
    status,
    line,
    interactive: level === 0 && opacity >= visible && blur === 0,
  };
}

export const peekLook = (look) => ({ ...look, form: 1, blur: 0, opacity: 1, interactive: true, peek: true });
