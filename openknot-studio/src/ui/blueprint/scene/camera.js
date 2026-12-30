import { knotScale } from "../../knot-size.ts";
import { V, add, clamp, cross, dot, mix, mixV, mul, sub, unit } from "../math.js";
import { S } from "../state.js";

let basis;

/** Where a camera looks from, and the directions of its view: forward, and right and up on the screen. */
export function axesOf({ distance, yaw, pitch, target }) {
  const back = V(Math.sin(yaw) * Math.cos(pitch), Math.sin(pitch), Math.cos(yaw) * Math.cos(pitch));
  const forward = mul(back, -1);
  const right = unit(cross(forward, V(0, 1, 0)));
  return { eye: add(target, mul(back, distance)), forward, right, up: cross(right, forward) };
}

export function projectFrom(camera) {
  basis = { ...axesOf(camera), pan: camera.pan };
}

export function project(p) {
  const delta = sub(p, basis.eye);
  const z = dot(delta, basis.forward);
  if (z <= 0.15) {
    return null;
  }
  const scale = S.focal / z;
  return { x: S.W / 2 + basis.pan + dot(delta, basis.right) * scale, y: S.H / 2 - dot(delta, basis.up) * scale, z };
}

export function rectOfBox(p, { width, height, worldWidth }) {
  const at = project(p);
  if (!at) {
    return null;
  }
  const scale = clamp((S.focal * worldWidth) / (at.z * width), knotScale.min, knotScale.max);
  const w = width * scale,
    h = height * scale;
  return { x: at.x - w / 2, y: at.y - h / 2, w, h, cx: at.x, cy: at.y, z: at.z, scale };
}

/** The camera on what fits (`front`), as the user has moved it from there (`view`), turned as `turn` says. */
export function aim(front, { zoom, offset }, { yaw = 0, pitch = 0 } = {}) {
  return {
    target: add(V(front.x, front.y, front.z), offset),
    distance: front.d * zoom,
    yaw,
    pitch,
    pan: front.reserve / 2,
  };
}

export function cameraAt(from, to, t) {
  return {
    target: mixV(from.target, to.target, t),
    distance: mix(from.distance, to.distance, t),
    yaw: mix(from.yaw, to.yaw, t),
    pitch: mix(from.pitch, to.pitch, t),
    pan: mix(from.pan, to.pan, t),
  };
}
