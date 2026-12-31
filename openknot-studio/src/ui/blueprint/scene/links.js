import { texts } from "../../../texts/index.ts";
import { mix } from "../math.js";
import { S } from "../state.js";
import { colors, statusColor } from "../theme.js";
import { bands, weight } from "./grade.js";
import { maxBlur } from "./rule.js";

/**
 * How a kind of relation is drawn, by the kind that the relation is made with. The two relations that bind a plug to its port, the
 * implementation binding, which the legend says as a dashed line, and the reference of the plug to its port, are dashed; every
 * other relation is architectural, and is solid.
 */
const relations = {
  implementation: { strength: 0.88, dashed: true },
  "plug-reference": { strength: 0.26, dashed: true },
  "lens-binding": { strength: 0.85 },
};

/** How thick a link is drawn, in pixels: when it is of no knot that is open, when it is, as the lines of the concept, and when it leads to the step that is narrated. */
const linePixels = { idle: 1.3, active: 2, told: 3.5 };

/** The way that a line goes between two knots, one above the other or side by side: along an axis, and `across` it a knot is as wide as its `size`. */
const down = { along: "y", across: "x", size: "w" };
const level = { along: "x", across: "y", size: "h" };

/** From the middle of a knot or a frame to its lower or its upper edge. */
const halfHeight = (rect, lower) => (lower && rect.foot !== undefined ? rect.foot - rect.cy : rect.h / 2);

/** Whether a line along an axis passes under a knot that it is not of. */
const passesUnder = (start, end, knots, { along, across, size }) => {
  const at = (start[across] + end[across]) / 2,
    first = Math.min(start[along], end[along]),
    last = Math.max(start[along], end[along]);
  return knots.some(({ rect, now }) => {
    if (!rect || now.form * now.opacity <= 0) {
      return false;
    }
    const center = { x: rect.cx, y: rect.cy };
    return Math.abs(center[across] - at) < rect[size] / 2 && center[along] > first && center[along] < last;
  });
};

/** A line is straight, or, between two knots that are one above the other or side by side, goes round those that lie between them. */
function pathBetween(a, b, knots) {
  const r = a.rect,
    s = b.rect;
  const from = r.anchor ?? { x: r.cx, y: r.cy },
    to = s.anchor ?? { x: s.cx, y: s.cy };
  const dx = to.x - from.x,
    dy = to.y - from.y,
    dist = Math.hypot(dx, dy);
  if (!dist) {
    return [];
  }
  // Links to dots recede under the soft backdrop. Links between open knots meet their edges.
  const border = (end, other, sign) => {
    const { rect, now } = end;
    const center = { x: rect.cx, y: rect.cy };
    const inset =
      Math.min(rect.w / (2 * Math.abs(dx)), halfHeight(rect, sign * dy > 0) / Math.abs(dy)) *
      now.form *
      mix(0.55, 1, other.now.form);
    return rect.anchor ?? { x: center.x + sign * dx * inset, y: center.y + sign * dy * inset };
  };
  const start = border(a, b, 1),
    end = border(b, a, -1);
  if ((end.x - start.x) * dx + (end.y - start.y) * dy <= 0) {
    return [];
  }
  const shown = a.now.form * b.now.form > 0;
  const axis = Math.abs(dy) > Math.abs(dx) ? down : level;
  const { across, size } = axis;
  const aligned = Math.abs(to[across] - from[across]) < Math.max(r[size], s[size]) * 0.17;
  if (shown && aligned && passesUnder(start, end, knots, axis)) {
    const sign = [r, s].find(({ side }) => side && side.vertical === (axis === down))?.side.sign ?? 1;
    const edgeOf = ({ rect, now }) => {
      const center = { x: rect.cx, y: rect.cy };
      const half = axis === down ? rect.w / 2 : halfHeight(rect, sign > 0);
      return rect.anchor ?? { ...center, [across]: center[across] + half * sign * now.form };
    };
    const first = edgeOf(a),
      last = edgeOf(b);
    const rail = (sign > 0 ? Math.max : Math.min)(first[across], last[across]) + 15 * sign;
    return [first, { ...first, [across]: rail }, { ...last, [across]: rail }, last];
  }
  return [start, end];
}

function pathSegments(path) {
  let total = 0;
  const segments = [];
  for (let i = 1; i < path.length; i++) {
    const a = path[i - 1],
      b = path[i];
    const length = Math.hypot(b.x - a.x, b.y - a.y);
    if (length > 0) {
      segments.push({ a, b, start: total, length });
      total += length;
    }
  }
  return { segments, total };
}

export function projectLinks(records, knots, frames) {
  const byBand = Array.from({ length: maxBlur + 1 }, () => []);
  const links = [];
  let solid = false,
    dashed = false;
  const shown = [...knots.values()];
  const endpoint = (key) => {
    const frame = frames.get(key);
    return frame ? { rect: frame.w ? frame : null, now: frame.now } : knots.get(key);
  };
  for (const { edge, now: presence } of records.values()) {
    const a = endpoint(edge.a),
      b = endpoint(edge.b);
    if (!a?.rect || !b?.rect || presence <= 0) {
      continue;
    }
    const relation = relations[edge.kind];
    const opacity = (relation?.strength ?? 0.67) * Math.min(a.now.opacity, b.now.opacity) * presence;
    if (opacity <= 0) {
      continue;
    }
    const points = pathBetween(a, b, shown);
    const { segments, total } = pathSegments(points);
    if (!total) {
      continue;
    }
    const active = Math.min(a.now.form, b.now.form);
    const label = edge.kind === "implementation" ? texts.engine.implements : texts.graph.relation(edge.relation);
    const link = {
      edge,
      points,
      segments,
      total,
      opacity,
      active,
      label,
      dashed: !!relation?.dashed,
      endDots: edge.kind === "scope" || edge.kind === "implementation",
      ink: edge.removed ? colors[statusColor("remove")] : edge.told ? colors.accent : colors.muted,
      fromBlur: a.now.blur,
      toBlur: b.now.blur,
    };
    for (const entry of bands(a.now.blur, b.now.blur)) {
      byBand[entry.band].push({ link, ...entry });
    }
    solid ||= !link.dashed;
    dashed ||= link.dashed;
    links.push(link);
  }
  return { links, byBand, solid, dashed };
}

function paintSegment(g, link, band, stops, { a, b, start, length }) {
  if (link.fromBlur === link.toBlur) {
    g.globalAlpha = link.opacity * weight(link.fromBlur, band);
    g.strokeStyle = link.ink;
  } else {
    const gradient = segmentGradient(g, link, band, stops, a, b, start, length);
    if (!gradient) {
      return;
    }
    g.strokeStyle = gradient;
  }
  g.lineDashOffset = -start;
  g.beginPath();
  g.moveTo(a.x, a.y);
  g.lineTo(b.x, b.y);
  g.stroke();
}

function segmentGradient(g, link, band, stops, a, b, start, length) {
  const lo = start / link.total,
    hi = (start + length) / link.total;
  const amount = (t) => weight(mix(link.fromBlur, link.toBlur, t), band);
  const local = [[lo, amount(lo)], ...stops.filter(([t]) => t > lo && t < hi), [hi, amount(hi)]];
  if (!local.some(([, alpha]) => alpha > 0)) {
    return;
  }
  g.globalAlpha = link.opacity;
  const gradient = g.createLinearGradient(a.x, a.y, b.x, b.y);
  for (const [t, alpha] of local) {
    gradient.addColorStop(
      Math.max(0, Math.min(1, (t - lo) / (hi - lo))),
      link.ink +
        Math.round(255 * alpha)
          .toString(16)
          .padStart(2, "0"),
    );
  }
  return gradient;
}

export function paintLinks(g, bandLinks) {
  for (const { link, band, stops } of bandLinks) {
    if (!link.ink) {
      continue;
    }
    g.save();
    g.globalAlpha = link.opacity;
    g.lineWidth = link.edge.told ? linePixels.told : mix(linePixels.idle, linePixels.active, link.active);
    g.setLineDash(link.dashed ? [4, 5] : []);
    for (const segment of link.segments) {
      paintSegment(g, link, band, stops, segment);
    }
    g.fillStyle = link.ink;
    if (link.endDots && link.active > 0) {
      for (const [p, blur] of [
        [link.points[0], link.fromBlur],
        [link.points.at(-1), link.toBlur],
      ]) {
        g.globalAlpha = link.opacity * link.active * weight(blur, band);
        g.beginPath();
        g.arc(p.x, p.y, 1.8, 0, Math.PI * 2);
        g.fill();
      }
    }
    g.restore();
  }
}

/** Labels avoid knot content and each other. The knot backdrop softens the lines beneath it. */
export function paintForegroundLinks(g, bandLinks, knots) {
  paintLinks(g, bandLinks);
  if (!S.current.key) {
    return;
  }
  const occupied = [];
  for (const { rect, now } of knots.values()) {
    if (rect && now.form * now.opacity > 0) {
      occupied.push(rect);
    }
  }
  g.save();
  g.font = "11px system-ui, sans-serif";
  g.textAlign = "center";
  g.textBaseline = "middle";
  for (const { link } of bandLinks) {
    if (!link.label || !link.active || link.fromBlur || link.toBlur) {
      continue;
    }
    const halfway = link.total / 2;
    const { a, b, start, length } = link.segments.find(({ start, length }) => start + length >= halfway);
    const vertical = Math.abs(b.y - a.y) / length > 0.8;
    const w = g.measureText(link.label).width + 8,
      h = 16;
    if (length < (vertical ? h : w)) {
      continue;
    }
    const t = (halfway - start) / length;
    const x = mix(a.x, b.x, t) + (vertical ? 6 : -w / 2);
    const y = mix(a.y, b.y, t) - (vertical ? h / 2 : h + 2 + (Math.abs((b.y - a.y) / (b.x - a.x)) * w) / 2);
    if (
      x < 0 ||
      y < 0 ||
      x + w > S.W ||
      y + h > S.H ||
      occupied.some((r) => x < r.x + r.w && x + w > r.x && y < r.y + r.h && y + h > r.y)
    ) {
      continue;
    }
    occupied.push({ x, y, w, h });
    g.fillStyle = link.ink;
    g.globalAlpha = link.opacity * link.active;
    g.fillText(link.label, x + w / 2, y + h / 2);
  }
  g.restore();
}
