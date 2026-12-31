import { VIEW_MARGIN } from "../view-margin.ts";
import { ctx } from "./dom.js";
import { clamp } from "./math.js";
import { sourcePanel } from "./source.js";
import { S } from "./state.js";
import { colors } from "./theme.js";

/** On a low stage the code goes up over the HUD to be this high, in pixels, but no nearer to the top of the stage than `top`. */
const leastDetails = { height: 110, top: 62 };

export function layoutFocusDetails(width) {
  const details = document.getElementById("source-preview");
  if (!width || details.hidden) {
    S.detailsRect = null;
    return;
  }
  details.style.setProperty("--details-width", width + "px");
  // The HUD and the controls below stay in view, however long the code is.
  const bottom = S.H - VIEW_MARGIN.bottom;
  const minTop = Math.min(S.viewTop, Math.max(leastDetails.top, bottom - leastDetails.height));
  const available = Math.max(80, bottom - minTop);
  details.style.setProperty("--source-max-height", available + "px");
  const top = Math.max(minTop, Math.min((S.H - details.offsetHeight) / 2, bottom - details.offsetHeight));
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
