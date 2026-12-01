import { texts } from "../../texts/index.ts";
import { ctx, depthCanvas, depthCtx, nodeLayer } from "./dom.js";
import { esc, leafIcon, openIcon, selectedIcon, svg } from "./html.js";
import { openImplementation } from "./lenses.js";
import { cardType, hierarchy, isUow, typedError } from "./model.js";
import { linkedKey, openCategory, openInArchitecture, openLinked, select } from "./navigation.js";
import { marking, reviewStatus } from "./review.js";
import { S } from "./state.js";

const errorIcon =
  '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="9"/><path d="M12 7v6m0 4h.01"/></svg>';

function errorAnnotations(key) {
  const o = hierarchy.get(key);
  if (!o || o.alternate) {
    return [];
  }
  const own = o.children.filter((k) => typedError(hierarchy.get(k)?.id));
  // An operation's known returned errors propagate through its command.
  const via =
    S.N[o.id].type === cardType.command
      ? o.children.flatMap((k) => {
          const c = hierarchy.get(k);
          return S.N[c.id].type === cardType.operation
            ? c.children.filter((e) => typedError(hierarchy.get(e)?.id))
            : [];
        })
      : [];
  const seen = new Set();
  return [...own, ...via].filter((k) => {
    const id = hierarchy.get(k).id;
    if (seen.has(id)) {
      return false;
    }
    seen.add(id);
    return true;
  });
}

function errorAnnotationHTML(key, selected) {
  // Direct error children already become cards when their parent is focused.
  // Only inherited errors need a separate, bounded detail list in that focus.
  if (!selected) {
    return "";
  }
  const errors = errorAnnotations(key).filter((k) => !hierarchy.get(key).children.includes(k));
  if (!errors.length) {
    return "";
  }
  return `<span class="error-annotation" title="${esc(texts.engine.errorsTitle)}"><span class="error-caption">${errorIcon} ${esc(texts.engine.mayReturn)}</span><span class="error-list">${errors.map((k) => `<span class="error-link" data-error-link="${k}">${S.N[hierarchy.get(k).id].name}</span>`).join("")}</span></span>`;
}

// The sections of a card are the same for every card: a title, then rows, which lead to the card that each names.
function sectionsHTML(id, key) {
  // A row is a link when there is a card for it in some view.
  const rows = ({ text, detail, id: to }) =>
    `<span class="section-row"${to && linkedKey(key, to) ? ` data-card-link="${esc(to)}"` : ""}><strong>${esc(text)}</strong>${detail ? `<span>${esc(detail)}</span>` : ""}</span>`;
  return `<span class="card-sections">${S.N[id].sections
    .map(
      ({ title, groups }) =>
        `<span class="section"><span class="section-title">${esc(title)}</span>${groups.map(({ label, rows: items }) => `${label ? `<span class="section-group">${esc(label)}</span>` : ""}${items.map(rows).join("")}`).join("")}</span>`,
    )
    .join("")}</span>`;
}

export function cardHTML(id, selected, key = id) {
  const o = hierarchy.get(key),
    d = S.N[id],
    connected = o?.reference
      ? 0
      : o?.members?.length || (o?.alternate ? o : d).children.length + (S.bindingByUnit[id] ? 1 : 0),
    published = o?.reference ? [] : (S.publications[id] ?? []);
  return `<div class="node-type"><span>${esc(d.type)}</span><span class="node-rootmark">${selectedIcon}</span><span class="node-openmark">${connected ? openIcon : leafIcon}</span></div><div class="node-body"><span class="node-icon">${typedError(id) ? errorIcon : svg(d.icon)}</span><div class="node-copy"><div class="node-name">${esc(d.name)}</div><div class="node-detail">${S.plugByPort[id] && !o?.reference ? `<span class="plug-link" title="${esc(texts.engine.openImplementation)}">${esc(d.detail)}</span>` : esc(d.detail)}</div></div></div><div class="node-foot">${
    o?.reference
      ? texts.engine.openReference
      : connected
        ? (o?.members?.length ? texts.engine.group.members(connected) : texts.engine.connectedUnits(connected)) +
          (selected || o?.members?.length ? "" : texts.engine.clickToExplore)
        : texts.engine.leaf
  }</div>${published.length ? `<span class="publish-annotation" title="${esc(texts.engine.publishedTitle)}">${esc(texts.engine.publishes)}${published.map((p) => `<strong data-event-link="${p.publisher}">${esc(p.message)}</strong><span>${esc(S.N[p.publisher].name)}</span>`).join("")}</span>` : ""}${o?.reference ? "" : errorAnnotationHTML(key, selected)}${S.N[id].sections && !o?.reference ? sectionsHTML(id, key) : ""}`;
}

export function makeCard(id, key = id) {
  const e = document.createElement("button");
  e.className =
    "node" +
    (isUow(id) && !hierarchy.get(key)?.reference ? " uow" : "") +
    (S.infrastructure[id] || S.bindingByUnit[id] ? " infrastructure" : "") +
    (hierarchy.get(key)?.reference ? " template-reference" : "") +
    (typedError(id) ? " typed-error" : "") +
    (S.publications[id] ? " has-publication" : "") +
    (S.N[id].sections ? " has-sections" : "");
  e.type = "button";
  e.dataset.id = id;
  e.dataset.key = key;
  e.addEventListener("pointerdown", (ev) => ev.stopPropagation());
  e.addEventListener("click", (ev) => {
    ev.stopPropagation();
    const failure = ev.target.closest("[data-error-link]");
    if (failure && !S.reviewMode && S.graphMode === "architecture") {
      select(failure.dataset.errorLink);
      return;
    }
    const publication = ev.target.closest("[data-event-link]");
    if (publication && !S.reviewMode) {
      openCategory("flow", null, publication.dataset.eventLink);
      return;
    }
    const linked = ev.target.closest("[data-card-link]");
    if (linked && !S.reviewMode) {
      openLinked(key, linked.dataset.cardLink);
      return;
    }
    if (ev.target.closest(".plug-link") && S.plugByPort[id]) {
      if (S.graphMode !== "architecture") {
        openInArchitecture(id, true);
      } else {
        openImplementation(key);
      }
      return;
    }
    if (S.current.key !== key) {
      select(key);
    }
  });
  if (S.plugByPort[id]) {
    e.setAttribute("aria-keyshortcuts", "Alt+Enter");
    e.addEventListener("keydown", (ev) => {
      if (ev.altKey && ev.key === "Enter") {
        ev.preventDefault();
        if (S.graphMode !== "architecture") {
          openInArchitecture(id, true);
        } else {
          openImplementation(key);
        }
      }
    });
  }
  if (S.publications[id]) {
    e.addEventListener("keydown", (ev) => {
      if (ev.altKey && ev.key.toLowerCase() === "e" && !S.reviewMode) {
        ev.preventDefault();
        openCategory("flow", null, S.publications[id][0].publisher);
      }
    });
    e.setAttribute("aria-keyshortcuts", "Alt+E");
  }
  e.setAttribute("aria-label", texts.engine.cardLabel(S.N[id].name, S.N[id].type, S.N[id].summary));
  e.title = S.N[id].summary;
  nodeLayer.append(e);
  return e;
}

function contextSprite(id, overview = false) {
  const key = id + (overview ? ":overview" : "");
  if (S.contextSprites.has(key)) {
    return S.contextSprites.get(key);
  }
  const d = S.N[id],
    u = isUow(id),
    plug = !!S.infrastructure[id],
    w = u ? 238 : 224,
    h = u ? 135 : 91,
    pad = 40;
  const status = reviewStatus(id),
    error = typedError(id) && !S.reviewMode;
  const spriteRatio = 0.65,
    raw = document.createElement("canvas");
  raw.width = Math.ceil((w + 2 * pad) * spriteRatio);
  raw.height = Math.ceil((h + 2 * pad) * spriteRatio);
  const c = raw.getContext("2d");
  c.scale(spriteRatio, spriteRatio);
  if (!S.spritePalette) {
    const css = getComputedStyle(document.body);
    S.spritePalette = Object.fromEntries(
      [
        "--muted",
        "--line",
        "--accent",
        "--text",
        "--error-panel",
        "--error-line",
        "--error-accent",
        "--card-surface",
        "--surface",
        "--card-panel",
        "--panel",
        "--node-line",
        "--review-ok-bg",
        "--review-ok-line",
        "--review-change-bg",
        "--review-change-line",
        "--review-new-bg",
      ].map((k) => [k, css.getPropertyValue(k).trim()]),
    );
  }
  const val = (k) => S.spritePalette[k] || "";
  c.translate(pad, pad);
  c.fillStyle =
    status === "ok"
      ? val("--review-ok-bg")
      : status === "change"
        ? val("--review-change-bg")
        : status === "new"
          ? val("--review-new-bg")
          : error
            ? val("--error-panel")
            : plug
              ? val("--card-surface") || val("--surface")
              : val("--card-panel") || val("--panel");
  c.strokeStyle =
    status === "ok"
      ? val("--review-ok-line")
      : status === "change"
        ? val("--review-change-line")
        : status === "new"
          ? val("--accent")
          : error
            ? val("--error-line")
            : val("--node-line");
  c.lineWidth = status ? 2 : plug ? 2 : 1;
  c.beginPath();
  c.roundRect(0.5, 0.5, w - 1, h - 1, 7);
  c.fill();
  c.stroke();
  c.fillStyle = val("--muted");
  c.font = "9px ui-monospace,monospace";
  c.fillText(d.type.toUpperCase(), 12, 22);
  c.strokeStyle = val("--line");
  c.beginPath();
  c.roundRect(12, 34, u ? 32 : 25, u ? 32 : 25, 5);
  c.stroke();
  c.strokeStyle = val("--accent");
  c.beginPath();
  c.moveTo(18, 45);
  c.lineTo(24, 41);
  c.lineTo(30, 45);
  c.lineTo(24, 49);
  c.closePath();
  c.stroke();
  c.fillStyle = val(error ? "--error-accent" : "--text");
  c.font = (u ? "600 17px" : overview ? "600 15px" : "600 12.5px") + " system-ui,sans-serif";
  c.fillText(d.name, u ? 53 : 46, 49, w - (u ? 64 : 57));
  c.fillStyle = val("--muted");
  c.font = "11px system-ui,sans-serif";
  c.fillText(d.detail || "", u ? 53 : 46, 65, w - (u ? 64 : 57));
  if (u) {
    c.strokeStyle = val("--line");
    c.beginPath();
    c.moveTo(12, 87);
    c.lineTo(w - 12, 87);
    c.stroke();
    c.fillText(texts.engine.connectedUnits(d.children.length), 12, 106);
  }
  const out = document.createElement("canvas");
  out.width = raw.width;
  out.height = raw.height;
  const oc = out.getContext("2d");
  oc.filter = status
    ? overview
      ? "blur(3px) brightness(75%)"
      : "blur(6px) brightness(65%)"
    : plug
      ? overview
        ? "blur(2px) brightness(85%)"
        : "blur(6.5px) brightness(65%)"
      : overview
        ? "blur(3.5px) brightness(67%)"
        : "blur(14px) brightness(40%)";
  oc.filter = oc.filter.replace(/blur\(([\d.]+)px\)/g, (_, n) => `blur(${Number(n) * spriteRatio}px)`);
  oc.drawImage(raw, 0, 0);
  oc.filter = "none";
  const sprite = { canvas: out, w, h, pad, logicalWidth: w + 2 * pad, logicalHeight: h + 2 * pad };
  S.contextSprites.set(key, sprite);
  return sprite;
}

export function drawDepthCards() {
  const items = S.drawNodes
    .filter(
      (o) => o.rect && o.alpha * (1 - o.domMix) * (o.ghost ?? 1) > 0.006 && !(marking() && S.reviewHoverKey === o.key),
    )
    .sort((a, b) => b.rect.z - a.rect.z);
  // Blur is already baked into sprites. Render the ghost layer at a smaller
  // pixel density, then composite it once. Foreground, grid, and hit geometry
  // continue to use the full-resolution renderer.
  depthCtx.setTransform(S.depthRatio, 0, 0, S.depthRatio, 0, 0);
  depthCtx.clearRect(0, 0, S.W, S.H);
  for (const o of items) {
    const r = o.rect,
      alpha = o.alpha * (1 - o.domMix) * (o.ghost ?? 1),
      assessed = !!reviewStatus(o.id);
    const pad = 40 * r.scale;
    if (r.x + r.w + pad < 0 || r.x - pad > S.W || r.y + r.h + pad < 0 || r.y - pad > S.H) {
      continue;
    }
    const draw = (preview, amount) => {
      const a = alpha * amount;
      if (a < (assessed ? 0.005 : 0.018)) {
        return;
      }
      const sprite = contextSprite(o.id, preview),
        w = sprite.logicalWidth * r.scale,
        h = sprite.logicalHeight * r.scale;
      depthCtx.globalAlpha = a;
      depthCtx.drawImage(sprite.canvas, r.cx - w / 2, r.cy - h / 2, w, h);
    };
    // The tiny crossfade contribution of the sharper sprite for remote cards
    // is below visibility; avoid its extra alpha-blended raster pass.
    if (!assessed && o.blur >= 0.94 && alpha <= 0.26) {
      draw(false, 1);
    } else {
      draw(true, 1 - o.blur);
      draw(false, o.blur);
    }
  }
  depthCtx.globalAlpha = 1;
  ctx.drawImage(depthCanvas, 0, 0, S.W, S.H);
}
