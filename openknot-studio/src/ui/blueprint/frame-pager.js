import { texts } from "../../texts/index.ts";
import { framePixels } from "../knot-size.ts";
import { PAGE_SIZE } from "../layout-grid.ts";
import { pagerLayer } from "./dom.js";
import { blocksOf, rootBlocks } from "./kind-blocks.js";
import { hierarchy, pathKeys } from "./model.js";
import { applyScene, drawnFrames } from "./scene/index.js";
import { S } from "./state.js";

const pagers = new Map();

/** How small the pager of a frame is drawn, as the share of its size: smaller than that it is not read. */
const minScale = 0.85;

export function clearPages() {
  S.pages.clear();
}

/** Show the pages containing the navigation target, its ancestors and its supporting knots. */
export function settlePages(subject) {
  const way = new Set([S.current.key, ...subject].flatMap((key) => [...pathKeys(key)]));
  const blocks = [...rootBlocks(), ...[...way].flatMap((key) => blocksOf(hierarchy.get(key).children, key))];
  for (const block of blocks) {
    const at = block.keys.findIndex((key) => way.has(key));
    if (at >= 0) {
      S.pages.set(block.key, Math.floor(at / PAGE_SIZE));
    }
  }
}

/** Turn the pages of the frame that the block `key` has by `step`, with the knots of the page that is left fading out and those of the page that comes fading in. */
export function turnFrame(key, step) {
  const frame = drawnFrames().find((candidate) => candidate.key === key);
  if (!frame?.paging || frame.page + step < 0 || frame.page + step >= frame.pages) {
    return false;
  }
  S.pages.set(key, frame.page + step);
  applyScene({ preserveCamera: true });
  return true;
}

/** The frame that is at a point of the stage, when it has pages. */
export const framePagedAt = ({ x, y }) =>
  drawnFrames().find(
    (frame) =>
      frame.paging &&
      frame.pages > 1 &&
      x >= frame.x &&
      x <= frame.x + frame.w &&
      y >= frame.y &&
      y <= frame.y + frame.h,
  );

function mount(key) {
  const element = document.createElement("div");
  element.dataset.frame = key;
  element.className = "frame-pager";
  element.setAttribute("role", "group");
  const [previous, label, next] = [
    document.createElement("button"),
    document.createElement("span"),
    document.createElement("button"),
  ];
  for (const [button, text, name, step] of [
    [previous, "‹", texts.engine.pager.previous, -1],
    [next, "›", texts.engine.pager.next, 1],
  ]) {
    button.type = "button";
    button.className = "btn";
    button.textContent = text;
    button.setAttribute("aria-label", name);
    button.onclick = () => void turnFrame(key, step);
  }
  label.setAttribute("aria-live", "polite");
  element.append(previous, label, next);
  pagerLayer.append(element);
  const pager = { element, previous, label, next };
  pagers.set(key, pager);
  return pager;
}

/**
 * The pager of each frame that has pages is in its header, at its right, and says which page of how many is shown, as the layout has
 * it; it is as present as the frame is, and it is taken away with the record of the frame, when the frame has left.
 */
export function drawFramePagers() {
  const live = new Set();
  for (const frame of drawnFrames()) {
    if (!(frame.pages > 1)) {
      continue;
    }
    live.add(frame.key);
    const pager = pagers.get(frame.key) ?? mount(frame.key);
    if (pager.group !== frame.label) {
      pager.group = frame.label;
      pager.element.setAttribute("aria-label", texts.engine.pager.label(frame.label));
    }
    pager.previous.disabled = !frame.paging || frame.page === 0;
    pager.next.disabled = !frame.paging || frame.page === frame.pages - 1;
    const text = texts.engine.pager.page(frame.page + 1, frame.pages);
    if (pager.label.textContent !== text) {
      pager.label.textContent = text;
    }
    pager.element.classList.toggle("focused", frame.focused);
    // The pager is as big as the frame is, but no smaller than it is read, with its foot in the header whatever the zoom.
    const { style } = pager.element,
      scale = Math.max(frame.scale, minScale);
    style.opacity = String(frame.now.opacity);
    style.visibility = frame.w && frame.now.opacity > 0 ? "visible" : "hidden";
    if (!frame.w) {
      continue;
    }
    const x = frame.x + frame.w - 8 * scale;
    const y = frame.y + framePixels.header * scale;
    style.transform = `translate(${x}px, ${y}px) scale(${scale}) translate(-100%, -100%)`;
  }
  for (const [key, pager] of pagers) {
    if (!live.has(key)) {
      pager.element.remove();
      pagers.delete(key);
    }
  }
}
