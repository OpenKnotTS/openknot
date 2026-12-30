import { markerPixels } from "../../knot-size.ts";
import { depthCanvas, depthCtx } from "../dom.js";
import { hierarchy, isUow } from "../model.js";
import { S } from "../state.js";
import { colors, statusColor } from "../theme.js";
import { paintLinks } from "./links.js";
import { dotBlurPixels, lineBlurPixels } from "./rule.js";

const layer = document.createElement("canvas");
const layerCtx = layer.getContext("2d");

const radiusOf = (uow) => (uow ? markerPixels.unitOfWork : markerPixels.plain) / 2;
const isUowDot = ({ key, id }) => isUow(id) && !hierarchy.get(key)?.reference;

/** How far from its middle a dot is seen on the screen: its marker, and the blur around it. */
export const dotReach = (knot) => (radiusOf(isUowDot(knot)) + knot.now.blur * dotBlurPixels) * knot.rect.scale;

function sprite(uow, status, band) {
  const maskKey = `${uow}:${status}`;
  const key = `${maskKey}:${band}`;
  const cached = S.sprites.get(key);
  if (cached) {
    return cached;
  }
  const radius = radiusOf(uow);
  const size = 2 * (radius + markerPixels.spritePad);
  let mask = S.sprites.get(maskKey);
  if (!mask) {
    mask = document.createElement("canvas");
    mask.width = mask.height = size;
    const brush = mask.getContext("2d");
    brush.fillStyle = colors[status ? statusColor(status) : "text"];
    brush.beginPath();
    brush.arc(size / 2, size / 2, radius, 0, Math.PI * 2);
    brush.fill();
    S.sprites.set(maskKey, mask);
  }
  const surface = document.createElement("canvas");
  surface.width = surface.height = size;
  const g = surface.getContext("2d");
  g.filter = `blur(${band * dotBlurPixels}px)`;
  g.drawImage(mask, 0, 0);
  S.sprites.set(key, surface);
  return surface;
}

export function paintDepth(g, knots, byBand, ratio) {
  const width = Math.max(1, Math.round(S.W * ratio)),
    height = Math.max(1, Math.round(S.H * ratio));
  for (const surface of [depthCanvas, layer]) {
    if (surface.width !== width || surface.height !== height) {
      surface.width = width;
      surface.height = height;
    }
  }
  depthCtx.resetTransform();
  depthCtx.clearRect(0, 0, width, height);
  for (const [band, links] of byBand.entries()) {
    if (!band || !links.length) {
      continue;
    }
    layerCtx.resetTransform();
    layerCtx.clearRect(0, 0, width, height);
    layerCtx.setTransform(ratio, 0, 0, ratio, 0, 0);
    paintLinks(layerCtx, links);
    depthCtx.filter = `blur(${band * lineBlurPixels * ratio}px)`;
    depthCtx.drawImage(layer, 0, 0);
  }
  depthCtx.filter = "none";
  depthCtx.setTransform(ratio, 0, 0, ratio, 0, 0);
  const dots = [];
  for (const knot of knots.values()) {
    const { rect, now } = knot;
    if (!rect || now.opacity * (1 - now.form) <= 0) {
      continue;
    }
    const pad = markerPixels.spritePad * rect.scale;
    if (rect.x + rect.w + pad < 0 || rect.x - pad > S.W || rect.y + rect.h + pad < 0 || rect.y - pad > S.H) {
      continue;
    }
    dots.push(knot);
  }
  dots.sort((a, b) => b.rect.z - a.rect.z);
  for (const knot of dots) {
    const { rect, now } = knot;
    const band = Math.floor(now.blur),
      fraction = now.blur - band;
    const uow = isUowDot(knot);
    for (const [level, weight] of [
      [band, 1 - fraction],
      [band + 1, fraction],
    ]) {
      if (!weight) {
        continue;
      }
      const image = sprite(uow, now.status, level);
      const width = image.width * rect.scale;
      depthCtx.globalAlpha = now.opacity * (1 - now.form) * weight;
      depthCtx.drawImage(image, rect.cx - width / 2, rect.cy - width / 2, width, width);
    }
  }
  depthCtx.globalAlpha = 1;
  g.drawImage(depthCanvas, 0, 0, S.W, S.H);
}
