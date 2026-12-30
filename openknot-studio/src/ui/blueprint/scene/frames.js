import { unitOfWorkBox } from "../../knot-size.ts";
import { pageCells } from "../kind-blocks.js";
import { colors } from "../theme.js";
import { project, rectOfBox } from "./camera.js";
import { frameMargins, frameNow, frameRect } from "./frame-rect.js";
import { lineBlurPixels, maxBlur } from "./rule.js";

const frameSurface = document.createElement("canvas");
const frameBrush = frameSurface.getContext("2d");

/**
 * The side that a frame faces: up, to the open knot, when it lies below it, and else towards the ends that its lines are gathered
 * to, a knot or the knots of a frame.
 */
function facing(rect, hubs, below) {
  if (!hubs.length) {
    return {};
  }
  const dx = hubs.reduce((sum, { cx }) => sum + cx, 0) / hubs.length - rect.cx;
  const dy = hubs.reduce((sum, { cy }) => sum + cy, 0) / hubs.length - rect.cy;
  const vertical = !below && Math.abs(dx) * rect.h >= Math.abs(dy) * rect.w;
  const sign = below ? -1 : Math.sign(vertical ? dx : dy) || 1;
  return {
    side: { vertical, sign },
    anchor: vertical
      ? { x: rect.cx + (rect.w * sign) / 2, y: rect.cy }
      : { x: rect.cx, y: rect.cy + (rect.h * sign) / 2 },
  };
}

/**
 * The frames as they are drawn: each is of its record, which has the layout's composition and the one that it leaves while it
 * moves; its look is that of the knots in them, as they are, and it is as present as the record says.
 */
export function projectFrames(blocks, knots, focus) {
  const frames = new Map();
  function projectFrame(key) {
    if (frames.has(key)) {
      return frames.get(key);
    }
    const block = blocks.get(key);
    const { members, now } = block ? frameNow(block, knots) : { members: [] };
    if (!members.length) {
      return null;
    }
    const { spec, presence } = block;
    const { to } = spec;
    const projected = { ...to, now, paging: false };
    if (to.style === "scope") {
      projected.point = members[0].now.p;
    } else {
      const rects = members.flatMap(({ rect }) => (rect ? [rect] : []));
      if (rects.length) {
        const cells = members
          .filter(({ key: member, rect }) => rect && (member === spec.from.pageStart || member === to.pageStart))
          .flatMap((first) =>
            pageCells(first.now.p, first.key === to.pageStart ? to.pageBox : spec.from.pageBox)
              .map(({ p, ...box }) => rectOfBox(p, box))
              .filter(Boolean),
          );
        const nested = (spec.current.inner ?? []).map(projectFrame).filter((inner) => inner?.w);
        const margins = frameMargins[to.style];
        const rect = frameRect([...rects, ...cells, ...nested], margins);
        const hubs = [...(to.hubs ?? [])]
          .flatMap((hub) => (knots.has(hub) ? [hub] : (blocks.get(hub)?.spec.to.keys ?? [])))
          .map((hub) => knots.get(hub)?.rect)
          .filter(Boolean);
        const exposure = knots.get(to.keys[0])?.rect;
        Object.assign(projected, rect, facing(rect, hubs, to.below), {
          step:
            to.style === "pipeline" && exposure && rects.length > 1
              ? pipelineStep(
                  rect,
                  exposure,
                  rects.filter((member) => member !== exposure),
                  nested,
                  margins,
                )
              : null,
          focused: focus?.key === key,
          paging: presence.to > 0 && now.opacity > 0,
        });
      }
    }
    frames.set(key, projected);
    return projected;
  }
  for (const key of blocks.keys()) {
    projectFrame(key);
  }
  return frames;
}

function pipelineStep(outer, first, stages, nested, margins) {
  const lower = frameRect([...stages, ...nested], margins);
  const pad = margins.pad * outer.scale;
  const left = Math.max(outer.x, first.x - pad);
  const right = Math.min(outer.x + outer.w, first.x + first.w + pad);
  const end = first.y + first.h;
  if (end >= lower.y || (left === outer.x && right === outer.x + outer.w)) {
    return null;
  }
  return { left, right, y: (end + lower.y) / 2 };
}

function drawScope(g, frame) {
  const p = frame.point;
  const { x, y } = unitOfWorkBox;
  const rings = [0.15, -2.4].map((z) =>
    [
      [-x, -y],
      [x, -y],
      [x, y],
      [-x, y],
    ].map(([dx, dy]) => project({ x: p.x + dx, y: p.y + dy, z: p.z + z })),
  );
  const segment = (a, b) => {
    if (!a || !b) {
      return;
    }
    g.moveTo(a.x, a.y);
    g.lineTo(b.x, b.y);
  };
  g.globalAlpha = frame.now.opacity * 0.22;
  g.strokeStyle = colors.accent;
  g.beginPath();
  rings.forEach((ring) => ring.forEach((p, i) => segment(p, ring[(i + 1) % 4])));
  rings[0].forEach((p, i) => segment(p, rings[1][i]));
  g.stroke();
  g.setLineDash([3, 5]);
  g.beginPath();
  segment(project({ ...p, y: p.y - y, z: p.z - 2.4 }), project({ ...p, y: p.y + y, z: p.z - 2.4 }));
  g.stroke();
}

function drawContour(g, r) {
  const {
    x,
    y,
    w,
    h,
    scale,
    now: { opacity },
  } = r;
  const arm = Math.min(10 * scale, w / 2, h / 2);
  g.strokeStyle = r.focused ? colors.accent : colors.muted;
  g.globalAlpha = opacity * (r.focused ? 0.7 : 0.28);
  const left = r.step?.left ?? x,
    right = r.step?.right ?? x + w;
  const vertices = [
    [left, y],
    [right, y],
  ];
  if (r.step && right < x + w) {
    vertices.push([right, r.step.y], [x + w, r.step.y]);
  }
  vertices.push([x + w, y + h], [x, y + h]);
  if (r.step && left > x) {
    vertices.push([x, r.step.y], [left, r.step.y]);
  }
  g.beginPath();
  g.moveTo(...vertices[0]);
  for (const point of vertices.slice(1)) {
    g.lineTo(...point);
  }
  g.closePath();
  g.stroke();

  g.globalAlpha = opacity;
  g.lineWidth = 1.2;
  g.beginPath();
  if (r.side) {
    const { vertical, sign } = r.side,
      { x, y } = r.anchor;
    const span = (vertical ? h : w) / 4,
      tick = 0.6 * arm * sign;
    if (vertical) {
      g.moveTo(x - tick, y - span);
      g.lineTo(x, y - span);
      g.lineTo(x, y + span);
      g.lineTo(x - tick, y + span);
    } else {
      g.moveTo(x - span, y - tick);
      g.lineTo(x - span, y);
      g.lineTo(x + span, y);
      g.lineTo(x + span, y - tick);
    }
  }
  g.stroke();
  const baseline = y + Math.max(9, (frameMargins[r.style].header * scale) / 2);
  g.fillStyle = g.strokeStyle;
  g.font = `${Math.max(10, 11 * scale)}px system-ui, sans-serif`;
  g.textBaseline = "middle";
  g.fillText(r.label, left + 14 * scale, baseline);
  if (r.caption) {
    g.textAlign = "right";
    g.fillText(r.caption, right - 14 * scale, baseline);
  }
}

function paintFrame(g, frame) {
  g.save();
  if (frame.point) {
    drawScope(g, frame);
  } else {
    drawContour(g, frame);
  }
  g.restore();
}

export function paintFrames(g, frames, ratio) {
  // Keep the source pixels just outside the viewport that can contribute to the blur.
  const pad = Math.ceil(3 * maxBlur * lineBlurPixels * ratio);
  const width = g.canvas.width + 2 * pad;
  const height = g.canvas.height + 2 * pad;
  for (const frame of frames.values()) {
    if (frame.now.opacity <= 0 || (!frame.point && !frame.w)) {
      continue;
    }
    const blur = frame.now.blur * lineBlurPixels * ratio;
    if (blur === 0) {
      paintFrame(g, frame);
      continue;
    }
    if (frameSurface.width !== width || frameSurface.height !== height) {
      frameSurface.width = width;
      frameSurface.height = height;
    }
    frameBrush.resetTransform();
    frameBrush.clearRect(0, 0, width, height);
    frameBrush.setTransform(ratio, 0, 0, ratio, pad, pad);
    paintFrame(frameBrush, frame);
    // Blur the composed frame once, including its strokes and text.
    g.save();
    g.resetTransform();
    g.filter = `blur(${blur}px)`;
    g.drawImage(frameSurface, -pad, -pad);
    g.restore();
  }
}
