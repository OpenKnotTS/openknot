import { ctx } from "./dom.js";
import { clamp } from "./math.js";
import { sourcePanel } from "./source.js";
import { S } from "./state.js";
import { colors } from "./theme.js";

export function layoutFocusDetails(width) {
  const details = document.getElementById("source-preview");
  if (!width || details.hidden) {
    S.detailsRect = null;
    return;
  }
  details.style.setProperty("--details-width", width + "px");
  // Keep the existing HUD and bottom controls visible, including long files.
  const minTop = Math.min(S.viewTop, Math.max(62, S.H - 158));
  const available = Math.max(80, S.H - minTop - 48);
  details.style.setProperty("--source-max-height", available + "px");
  const top = Math.max(minTop, Math.min((S.H - details.offsetHeight) / 2, S.H - 48 - details.offsetHeight));
  details.style.setProperty("--source-top", top + "px");
  S.detailsRect = { right: details.offsetLeft + details.offsetWidth, top, bottom: top + details.offsetHeight };
}

export function drawDetailsLink(knot) {
  if (!S.current.key || sourcePanel.hidden || !S.detailsRect) {
    return;
  }
  const r = knot?.rect,
    alpha = knot?.now?.opacity ?? 0;
  if (!r || alpha < 0.015) {
    return;
  }
  const ax = S.detailsRect.right + 1;
  const ay = clamp(r.cy, S.detailsRect.top + 12, S.detailsRect.bottom - 12);
  const bx = r.x - 2,
    by = r.cy;
  const gap = bx - ax;
  if (gap < 2 || bx > S.W || by < 0 || by > S.H) {
    return;
  }
  ctx.save();
  ctx.strokeStyle = colors.accent;
  ctx.fillStyle = colors.accent;
  ctx.globalAlpha = 0.48 * alpha * clamp(gap / 10, 0, 1);
  ctx.lineWidth = 0.85;
  ctx.setLineDash([3, 5]);
  ctx.beginPath();
  ctx.moveTo(ax, ay);
  ctx.lineTo(bx, by);
  ctx.stroke();
  ctx.setLineDash([]);
  ctx.beginPath();
  ctx.arc(bx, by, 1.7, 0, Math.PI * 2);
  ctx.fill();
  ctx.restore();
}
