import { texts } from "../../texts/index.ts";
import { ctx } from "./dom.js";
import { bindingKeys, edgeMap, roleExposure } from "./layout.js";
import { pairedExposure } from "./lenses.js";
import { V, mix } from "./math.js";
import { cardType, hierarchy, isUow } from "./model.js";
import { box, colors, path3 } from "./scene.js";
import { S } from "./state.js";

export function drawUow() {
  for (const o of S.sceneNodes.values()) {
    if (!isUow(o.id) || o.parent || o.alpha < 0.02) {
      continue;
    }
    const p = o.p;
    ctx.save();
    ctx.strokeStyle = colors.accent;
    ctx.globalAlpha = 0.22 * o.alpha;
    ctx.lineWidth = 0.85;
    ctx.beginPath();
    box(p.x - 3.1, p.x + 3.1, p.y - 1.9, p.y + 1.9, p.z - 2.4, p.z + 0.15);
    ctx.stroke();
    ctx.globalAlpha = 0.35 * o.alpha;
    ctx.setLineDash([3, 5]);
    ctx.beginPath();
    path3(V(p.x, p.y - 1.9, p.z - 2.4), V(p.x, p.y + 1.9, p.z - 2.4));
    ctx.stroke();
    ctx.restore();
  }
}

// A light container frames the guard stage. Its bounds track the guard's
// projected position each frame (including during orbit and focus animation).
function guardFrame(o) {
  if (!o?.rect || S.N[o.id].type !== cardType.guard || !roleExposure(hierarchy.get(o.parent))) {
    return null;
  }
  const e = edgeMap.get(o.parent + ">" + o.key);
  if (!e || e.active < 0.02) {
    return null;
  }
  const r = o.rect,
    pad = 11 * r.scale,
    header = 20 * r.scale;
  return {
    x: r.x - pad,
    y: r.y - pad - header,
    w: r.w + 2 * pad,
    h: r.h + 2 * pad + header,
    cx: r.cx,
    cy: r.cy - header / 2,
    alpha: e.active * o.domMix,
    scale: r.scale,
  };
}

export function drawGuardContainers() {
  ctx.save();
  for (const o of S.drawNodes) {
    const r = guardFrame(o);
    if (!r || r.alpha < 0.01) {
      continue;
    }
    ctx.globalAlpha = r.alpha * 0.65;
    ctx.strokeStyle = colors.accent;
    ctx.lineWidth = 0.8;
    ctx.setLineDash([]);
    ctx.beginPath();
    ctx.roundRect(r.x, r.y, r.w, r.h, 7 * r.scale);
    ctx.stroke();
    ctx.globalAlpha = r.alpha * 0.9;
    ctx.fillStyle = colors.muted;
    ctx.font = `${Math.max(9, 10 * r.scale)}px ui-monospace,monospace`;
    ctx.textAlign = "left";
    ctx.textBaseline = "top";
    ctx.fillText(texts.engine.guards, r.x + 10 * r.scale, r.y + 8 * r.scale);
    ctx.textAlign = "right";
    ctx.fillText("01", r.x + r.w - 10 * r.scale, r.y + 8 * r.scale);
  }
  ctx.restore();
}

// The exposure owns the complete execution pipeline. Its enclosing frame
// follows the projected bounds of the exposure and its immediate stages,
// including the nested Guards container. The external UoW is not a member.
function exposureFrame(o) {
  if (!o?.rect || S.N[o.id].type !== cardType.expose || !o.children.length) {
    return null;
  }
  const edge = edgeMap.get(o.key + ">" + o.children[0]);
  if (!edge || edge.active < 0.01) {
    return null;
  }
  const members = [o.rect];
  for (const key of o.children) {
    const child = S.sceneNodes.get(key);
    if (!child?.rect) {
      return null;
    }
    members.push(guardFrame(child) || child.rect);
  }
  const scale = o.rect.scale,
    pad = 14 * scale,
    header = 20 * scale;
  const left = Math.min(...members.map((r) => r.x)),
    right = Math.max(...members.map((r) => r.x + r.w));
  const top = Math.min(...members.map((r) => r.y)),
    bottom = Math.max(...members.map((r) => r.y + r.h));
  const r = {
    x: left - pad,
    y: top - pad - header,
    w: right - left + pad * 2,
    h: bottom - top + pad * 2 + header,
    scale,
    alpha: edge.active * o.domMix,
    count: o.children.length,
  };
  // A branched exposure may have a wider child row. Contour the frame
  // around that row without accidentally enclosing the external scope.
  const lowerTop = Math.min(...members.slice(1).map((m) => m.y)),
    rootBottom = o.rect.y + o.rect.h;
  if (lowerTop - rootBottom > 2 * pad && (left < o.rect.x - pad || right > o.rect.x + o.rect.w + pad)) {
    r.upperLeft = o.rect.x - pad;
    r.upperRight = o.rect.x + o.rect.w + pad;
    r.stepY = (rootBottom + lowerTop) / 2;
  }
  return r;
}

export function drawExposureWrappers() {
  ctx.save();
  for (const o of S.drawNodes) {
    const r = exposureFrame(o);
    if (!r || r.alpha < 0.01) {
      continue;
    }
    ctx.globalAlpha = r.alpha * 0.14;
    ctx.fillStyle = colors.panel;
    ctx.beginPath();
    if (r.stepY) {
      const x = r.x,
        y = r.y,
        right = x + r.w,
        bottom = y + r.h,
        l = r.upperLeft,
        u = r.upperRight,
        step = r.stepY;
      const pts = [
        [l, y],
        [u, y],
        [u, step],
        [right, step],
        [right, bottom],
        [x, bottom],
        [x, step],
        [l, step],
      ];
      const rad = 8 * r.scale;
      ctx.moveTo((pts[7][0] + pts[0][0]) / 2, (pts[7][1] + pts[0][1]) / 2);
      for (let i = 0; i < pts.length; i++) {
        const a = pts[i],
          b = pts[(i + 1) % pts.length];
        ctx.arcTo(a[0], a[1], b[0], b[1], rad);
      }
      ctx.closePath();
    } else {
      ctx.roundRect(r.x, r.y, r.w, r.h, 10 * r.scale);
    }
    ctx.fill();
    ctx.globalAlpha = r.alpha * 0.52;
    ctx.strokeStyle = colors.accent;
    ctx.lineWidth = 0.85;
    ctx.setLineDash([]);
    ctx.stroke();
    ctx.globalAlpha = r.alpha * 0.9;
    ctx.fillStyle = colors.muted;
    ctx.font = `${Math.max(9, 10 * r.scale)}px ui-monospace,monospace`;
    ctx.textBaseline = "middle";
    ctx.textAlign = "left";
    ctx.fillText(texts.engine.pipeline, (r.upperLeft ?? r.x) + 12 * r.scale, r.y + 14 * r.scale);
    ctx.textAlign = "right";
    ctx.fillText(
      String(r.count).padStart(2, "0") + " STAGES",
      (r.upperRight ?? r.x + r.w) - 12 * r.scale,
      r.y + 14 * r.scale,
    );
  }
  ctx.restore();
}

// Directional execution edges attach to card borders, not covered centers.
// Projected rectangles are recomputed every animation frame and during orbit.
function drawSequenceArrow(A, B, e) {
  const r = guardFrame(A) || A.rect,
    s = guardFrame(B) || B.rect,
    dx = s.cx - r.cx,
    dy = s.cy - r.cy,
    len = Math.hypot(dx, dy);
  if (len < 0.01) {
    return;
  }
  const ux = dx / len,
    uy = dy / len;
  const inset = (q) => Math.min(q.w / 2 / Math.max(Math.abs(ux), 0.00001), q.h / 2 / Math.max(Math.abs(uy), 0.00001));
  const start = inset(r),
    end = inset(s),
    gap = len - start - end;
  if (gap < 5) {
    return;
  } // Do not draw through cards while their silhouettes overlap.
  const x1 = r.cx + ux * start,
    y1 = r.cy + uy * start,
    x2 = s.cx - ux * end,
    y2 = s.cy - uy * end;
  ctx.moveTo(x1, y1);
  ctx.lineTo(x2, y2);
  ctx.stroke();
  const size = Math.min(7, gap * 0.42);
  ctx.setLineDash([]);
  ctx.beginPath();
  ctx.moveTo(x2 - ux * size - uy * size * 0.5, y2 - uy * size + ux * size * 0.5);
  ctx.lineTo(x2, y2);
  ctx.lineTo(x2 - ux * size + uy * size * 0.5, y2 - uy * size - ux * size * 0.5);
  ctx.stroke();
  const label = S.N[A.id].type === cardType.guard ? texts.engine.onPass : null;
  if (label && e.active > 0.75 && gap > 24) {
    ctx.save();
    ctx.font = "10px ui-monospace,monospace";
    const vertical = Math.abs(uy) > Math.abs(ux);
    ctx.textAlign = vertical ? "left" : "center";
    ctx.textBaseline = vertical ? "middle" : "bottom";
    ctx.fillStyle = colors.accent;
    ctx.fillText(label, (x1 + x2) / 2 + (vertical ? 8 : 0), (y1 + y2) / 2 - (vertical ? 0 : 7));
    ctx.restore();
  }
}

function drawImplementationLink(A, B, e) {
  const r = A.rect,
    s = B.rect,
    dx = s.cx - r.cx,
    dy = s.cy - r.cy,
    len = Math.hypot(dx, dy);
  if (len < 0.01) {
    return;
  }
  const ux = dx / len,
    uy = dy / len,
    inset = (q) => Math.min(q.w / 2 / Math.max(Math.abs(ux), 0.00001), q.h / 2 / Math.max(Math.abs(uy), 0.00001));
  const a = inset(r),
    b = inset(s),
    gap = len - a - b;
  if (gap < 5) {
    return;
  }
  const x1 = r.cx + ux * a,
    y1 = r.cy + uy * a,
    x2 = s.cx - ux * b,
    y2 = s.cy - uy * b;
  ctx.setLineDash([4, 5]);
  ctx.moveTo(x1, y1);
  ctx.lineTo(x2, y2);
  ctx.stroke();
  if (e.kind === "implementation" && e.active > 0.45) {
    ctx.setLineDash([]);
    for (const [x, y] of [
      [x1, y1],
      [x2, y2],
    ]) {
      ctx.beginPath();
      ctx.arc(x, y, 2, 0, Math.PI * 2);
      ctx.fill();
    }
    if (gap > 16) {
      ctx.save();
      ctx.fillStyle = colors.accent;
      ctx.font = "10px ui-monospace,monospace";
      ctx.textAlign = Math.abs(uy) > 0.7 ? "left" : "center";
      ctx.textBaseline = "middle";
      ctx.fillText(
        texts.engine.implements,
        (x1 + x2) / 2 + (Math.abs(uy) > 0.7 ? 8 : 0),
        (y1 + y2) / 2 + (Math.abs(uy) > 0.7 ? 0 : -9),
      );
      ctx.restore();
    }
  }
}

// The frame contains the router, procedure and the same logical exposure
// card. Nested procedure frames and dashed bindings are not execution arrows.
export function drawInfrastructureFrames() {
  ctx.save();
  const frame = (members, label, alpha, scale, inner = false) => {
    const pad = (inner ? 12 : 17) * scale,
      header = (inner ? 18 : 22) * scale;
    const x = Math.min(...members.map((r) => r.x)) - pad,
      y = Math.min(...members.map((r) => r.y)) - pad - header;
    const right = Math.max(...members.map((r) => r.x + r.w)) + pad,
      bottom = Math.max(...members.map((r) => r.y + r.h)) + pad;
    ctx.beginPath();
    ctx.roundRect(x, y, right - x, bottom - y, 7 * scale);
    ctx.globalAlpha = alpha * (inner ? 0.07 : 0.14);
    ctx.fillStyle = colors.panel;
    ctx.fill();
    ctx.globalAlpha = alpha * (inner ? 0.43 : 0.62);
    ctx.strokeStyle = colors.accent;
    ctx.lineWidth = 0.85;
    ctx.setLineDash(inner ? [4, 5] : []);
    ctx.stroke();
    ctx.setLineDash([]);
    ctx.globalAlpha = alpha * 0.94;
    ctx.fillStyle = colors.muted;
    ctx.font = `${Math.max(9, 10 * scale)}px ui-monospace,monospace`;
    ctx.textAlign = "left";
    ctx.textBaseline = "middle";
    ctx.fillText(label, x + 10 * scale, y + header * 0.67);
    return { x, y, w: right - x, h: bottom - y };
  };
  for (const [root, c] of Object.entries(S.infrastructure)) {
    const r = S.sceneNodes.get(root);
    if (!r?.rect) {
      continue;
    }
    const groups = [];
    for (const id of c.bindings) {
      const unitKey = root + "/" + id,
        u = S.sceneNodes.get(unitKey);
      if (!u?.rect) {
        continue;
      }
      for (const key of bindingKeys.get(id)) {
        const p = S.sceneNodes.get(key),
          e = edgeMap.get(unitKey + ">" + key);
        if (!p?.rect || !e || e.active < 0.015) {
          continue;
        }
        groups.push({ u, p, e });
      }
    }
    if (!groups.length) {
      continue;
    }
    const alpha = Math.min(r.domMix, Math.max(...groups.map((g) => g.e.active)));
    if (alpha < 0.01) {
      continue;
    }
    const scale = r.rect.scale;
    // Include padding for nested headers when computing the outer contour.
    const paired = pairedExposure(hierarchy.get(S.current.key));
    const members = [
      r.rect,
      ...groups
        .flatMap((g) => (paired ? [g.u.rect] : [g.u.rect, g.p.rect]))
        .map((q) => ({ x: q.x - 12 * scale, y: q.y - 29 * scale, w: q.w + 24 * scale, h: q.h + 41 * scale })),
    ];
    frame(members, c.title + texts.engine.implementationFrame, alpha, scale);
    for (const g of groups) {
      frame(
        paired ? [g.u.rect] : [g.u.rect, g.p.rect],
        texts.engine.portBinding,
        Math.min(alpha, g.e.active),
        scale,
        true,
      );
    }
  }
  ctx.restore();
}

function drawLensLink(A, B, e) {
  const r = A.rect,
    s = B.rect,
    dx = s.cx - r.cx,
    dy = s.cy - r.cy,
    len = Math.hypot(dx, dy);
  if (len < 0.01) {
    return;
  }
  const ux = dx / len,
    uy = dy / len,
    inset = (q) => Math.min(q.w / 2 / Math.max(Math.abs(ux), 0.00001), q.h / 2 / Math.max(Math.abs(uy), 0.00001));
  const a = inset(r),
    b = inset(s),
    gap = len - a - b;
  if (gap < 5) {
    return;
  }
  const x1 = r.cx + ux * a,
    y1 = r.cy + uy * a,
    x2 = s.cx - ux * b,
    y2 = s.cy - uy * b;
  const elbow = Math.abs(dx) < Math.max(r.w, s.w) * 0.17 && Math.abs(dy) > r.h + s.h + 10;
  ctx.save();
  ctx.setLineDash([4, 5]);
  ctx.beginPath();
  if (elbow) {
    const side = Math.max(r.x + r.w, s.x + s.w) + 15;
    ctx.moveTo(r.x + r.w, r.cy);
    ctx.lineTo(side, r.cy);
    ctx.lineTo(side, s.cy);
    ctx.lineTo(s.x + s.w, s.cy);
  } else {
    ctx.moveTo(x1, y1);
    ctx.lineTo(x2, y2);
  }
  ctx.stroke();
  ctx.setLineDash([]);
  ctx.beginPath();
  ctx.arc(elbow ? s.x + s.w : x2, elbow ? s.cy : y2, 1.8, 0, Math.PI * 2);
  ctx.fill();
  if (e.active > 0.6 && gap > 16) {
    const x = elbow ? Math.max(r.x + r.w, s.x + s.w) + 15 : (x1 + x2) / 2,
      y = elbow ? (r.cy + s.cy) / 2 : (y1 + y2) / 2;
    ctx.font = "10px ui-monospace,monospace";
    ctx.textAlign = Math.abs(uy) > 0.8 ? "left" : "center";
    ctx.textBaseline = "middle";
    const tx = x + (Math.abs(uy) > 0.8 ? 7 : 0),
      ty = y + (Math.abs(uy) > 0.8 ? 0 : -8);
    ctx.fillStyle = colors.bar;
    const w = ctx.measureText(e.label).width + 7;
    ctx.fillRect(tx - (Math.abs(uy) > 0.8 ? 3 : w / 2), ty - 6, w, 12);
    ctx.fillStyle = colors.accent;
    ctx.fillText(e.label, tx, ty);
  }
  ctx.restore();
}

export function drawWorldLinks(sequenceForeground = false) {
  ctx.save();
  ctx.strokeStyle = colors.accent;
  ctx.fillStyle = colors.accent;
  for (const e of S.drawEdges) {
    const A = S.sceneNodes.get(e.a),
      B = S.sceneNodes.get(e.b);
    if (!A?.rect || !B?.rect || e.strength < 0.009) {
      continue;
    }
    const isForeground = (e.kind === "sequence" || e.kind === "implementation") && e.active > 0.45;
    if (isForeground !== sequenceForeground) {
      continue;
    }
    const a = A.p,
      b = B.p,
      r = A.rect,
      s = B.rect;
    ctx.globalAlpha = isForeground ? Math.min(1, e.strength * 1.4) : e.strength;
    ctx.lineWidth = isForeground ? 1.35 : mix(0.75, 1.1, e.active);
    ctx.setLineDash(e.active > 0.45 && !A.reference && !B.reference ? [] : [3, 5]);
    ctx.beginPath();
    if (e.lens) {
      drawLensLink(A, B, e);
    } else if (e.kind === "scope") {
      // Preserve the original orthogonal UoW wiring, attached to the moving cards.
      const left = r.cx < s.cx,
        x1 = left ? r.x + r.w : r.x,
        x2 = left ? s.x : s.x + s.w,
        y1 = r.cy,
        y2 = s.cy + (r.cy - s.cy) * 0.26,
        mx = x1 + (x2 - x1) * 0.52;
      ctx.moveTo(x1, y1);
      ctx.lineTo(mx, y1);
      ctx.lineTo(mx, y2);
      ctx.lineTo(x2, y2);
      ctx.stroke();
      if (e.active > 0.5) {
        for (const [x, y] of [
          [x1, y1],
          [x2, y2],
        ]) {
          ctx.beginPath();
          ctx.arc(x, y, 1.8, 0, Math.PI * 2);
          ctx.fill();
        }
      }
    } else if (e.kind === "implementation" || e.kind === "plug-reference") {
      drawImplementationLink(A, B, e);
    } else if (e.kind === "sequence") {
      drawSequenceArrow(A, B, e);
    } else {
      // Depth wire travels in world space from parent to child. It unfolds
      // together with the child, and is never detached during the camera move.
      const z = mix(a.z, b.z, 0.52),
        p1 = V(a.x, a.y, z),
        p2 = V(b.x, b.y, z);
      path3(a, p1);
      path3(p1, p2);
      path3(p2, b);
      ctx.stroke();
    }
  }
  ctx.restore();
}
