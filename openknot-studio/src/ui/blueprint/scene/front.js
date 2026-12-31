import { labelPixels, nearestDistance, sectionPixels, sectionsBox, unitOfWorkBox } from "../../knot-size.ts";
import { VIEW_MARGIN } from "../../view-margin.ts";
import { hud, labelLayer } from "../dom.js";
import { distanceFitting, fitBounds } from "../fit-math.js";
import { pageCells } from "../kind-blocks.js";
import { knotSections } from "../knot-sections.js";
import { boxOf, hierarchy } from "../model.js";
import { linesOf, sourceCodeView, sourcePreviewPayload } from "../source.js";
import { S } from "../state.js";
import { frameMargins } from "./frame-rect.js";
import { depthOf } from "./rule.js";

const brush = document.createElement("canvas").getContext("2d");

/** What tells how wide a line of text is, in pixels, in the font that an element of the page has. */
function measureIn(element) {
  brush.font = getComputedStyle(element).font;
  return (text) => brush.measureText(text).width;
}

const minPreview = 272;
let measuredPreview = { key: null, width: 0 };

function previewSpace() {
  const payload = S.sourceVisible && sourcePreviewPayload();
  if (!payload) {
    return { preview: 0, reserve: 0 };
  }
  if (measuredPreview.key !== payload.cacheKey) {
    const widthOf = measureIn(sourceCodeView);
    let width = 0;
    for (const line of linesOf(payload.file.text)) {
      width = Math.max(width, widthOf(line.replaceAll("\t", "  ")));
    }
    measuredPreview = {
      key: payload.cacheKey,
      width: Math.max(minPreview, Math.ceil(width + 64)),
    };
  }
  const left = hud.offsetLeft;
  const preview = Math.max(
    1,
    Math.min(measuredPreview.width, Math.max(minPreview, Math.floor(S.W * 0.38)), Math.floor(S.W / 2 - left - 18)),
  );
  return { preview, reserve: left + preview + 12 };
}

function frontBoxes(layout) {
  const boxes = [];
  const containing = new Map();
  for (const frame of layout.frames) {
    for (const key of frame.keys) {
      const wrappers = containing.get(key) ?? [];
      wrappers.push(frame);
      containing.set(key, wrappers);
    }
  }
  const padded = (box, frames) => {
    for (const { style } of frames) {
      if (style === "scope") {
        box.l = Math.max(box.l, (unitOfWorkBox.x * box.width) / box.worldWidth);
        box.r = Math.max(box.r, (unitOfWorkBox.x * box.width) / box.worldWidth);
        box.t = Math.max(box.t, (unitOfWorkBox.y * box.width) / box.worldWidth);
        box.b = Math.max(box.b, (unitOfWorkBox.y * box.width) / box.worldWidth);
      } else {
        const { pad, header } = frameMargins[style];
        box.l += pad;
        box.r += pad;
        box.b += pad;
        box.t += pad + header;
      }
    }
    return box;
  };
  const makeBox = (key, p, { width, height, worldWidth }) => ({
    key,
    p,
    width,
    worldWidth,
    l: width / 2 + 3,
    r: width / 2 + 3,
    t: height / 2 + 4,
    b: height / 2 + 4,
  });
  for (const [key, slot] of layout.slots) {
    if (slot.level !== 0) {
      continue;
    }
    const o = hierarchy.get(key);
    const box = makeBox(key, { ...slot, z: -depthOf(slot) }, boxOf(o));
    if (key === S.current.key && !o.alternate) {
      const sections = sectionsBox(knotSections(o.id, key));
      if (sections) {
        box.l += sectionPixels.gap + sections.width;
        box.t = Math.max(box.t, sections.height / 2 + 8);
        box.b = Math.max(box.b, sections.height / 2 + 8);
      }
    }
    boxes.push(padded(box, containing.get(key) ?? []));
  }
  for (const frame of layout.frames) {
    const first = layout.slots.get(frame.pageStart);
    if (first?.level === 0) {
      for (const cell of pageCells({ ...first, z: -depthOf(first) }, frame.pageBox)) {
        boxes.push(padded(makeBox(frame.key, cell.p, cell), containing.get(frame.pageStart)));
      }
    }
  }
  const widthOf = measureIn(labelLayer);
  for (const { id, slot, text, count } of layout.labels) {
    if (slot.level !== 0) {
      continue;
    }
    const { countGap, height } = labelPixels;
    const width = widthOf(`${text} ${count}`) + countGap;
    boxes.push({
      key: id,
      p: { ...slot, z: -depthOf(slot) },
      fixed: true,
      width: 1,
      worldWidth: 0,
      l: width / 2 + 4,
      r: width / 2 + 4,
      t: height / 2 + 4,
      b: height / 2 + 4,
    });
  }
  return boxes;
}

function fit(boxes, space) {
  const view = { reserve: space.reserve, margin: VIEW_MARGIN.side, top: S.viewTop, bottom: VIEW_MARGIN.bottom };
  const d = Math.max(nearestDistance, distanceFitting(boxes, 0, view));
  const { target } = fitBounds(boxes, 0, d, view);
  return { ...target, d, ...space };
}

export function fitFront(layout) {
  const boxes = frontBoxes(layout);
  const front = fit(boxes, previewSpace());
  return { front, boxes };
}

export function fitBlock(block, boxes, front) {
  const members = boxes.filter(({ key }) => key === block.key || block.keys.includes(key));
  return fit(members, { reserve: front.reserve, preview: front.preview });
}
