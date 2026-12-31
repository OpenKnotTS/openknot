import { labelLayer, lists, overflows } from "../dom.js";
import { knotHTML } from "../knots.js";
import { mix } from "../math.js";
import { boxOf, hierarchy, saidBy } from "../model.js";
import { S } from "../state.js";
import { project, rectOfBox } from "./camera.js";
import { visible } from "./look.js";
import { lineBlurPixels } from "./rule.js";

const filter = (blur) => (blur > 0 ? `blur(${blur * lineBlurPixels}px)` : "");

/** Content and dimensions change with the view. Camera motion only changes the projection. */
export function updateKnot(knot) {
  const { el, key, to, told } = knot;
  const model = hierarchy.get(key);
  const selected = key === S.current.key;
  el.classList.toggle("selected", selected);
  el.classList.toggle("peek", !!to.peek);
  el.classList.toggle("telling", S.narration?.steps[S.narration.at]?.id === knot.id);
  el.classList.toggle("told", told.length > 0);
  el.style.setProperty("--told", JSON.stringify(told.join(" · ")));
  if (!model) {
    return;
  }
  knot.box = boxOf(model);
  el.style.setProperty("--knot-height", `${knot.box.height}px`);
  const content = [
    model,
    selected,
    model.expanded,
    S.graphMode,
    to.line?.text,
    to.line?.title,
    to.line?.renamed?.to,
    JSON.stringify(saidBy(model)),
  ];
  if (content.some((value, i) => value !== knot.content?.[i])) {
    el.innerHTML = knotHTML(knot.id, selected, key, to.line);
    if (el.querySelector("[data-expand]")) {
      el.setAttribute("aria-expanded", String(!!model.expanded));
    } else {
      el.removeAttribute("aria-expanded");
    }
    knot.content = content;
    knot.contentWidth = null;
  }
}

export function paintKnot(knot) {
  const { el, now } = knot;
  const r = rectOfBox(now.p, knot.box);
  knot.rect = r;
  const alpha = now.form * now.opacity;
  const shown = !!r && alpha > 0;
  // A dot still provides geometry for links and hit testing, but its button stays inert.
  if (!shown && knot.shown === false) {
    return;
  }
  knot.shown = shown;
  const inactive = !shown || alpha < visible || !now.interactive;
  if (el.inert !== inactive) {
    el.inert = inactive;
    el.classList.toggle("inactive", inactive);
  }
  const status = shown ? now.status : null;
  if (knot.status !== status) {
    el.classList.remove("review-" + knot.status);
    el.classList.toggle("reviewed", !!status);
    if (status) {
      el.classList.add("review-" + status);
    }
    knot.status = status;
  }
  el.style.visibility = shown ? "visible" : "hidden";
  el.style.opacity = String(shown ? alpha : 0);
  el.style.filter = shown ? filter(now.blur) : "";
  if (shown) {
    // A zoomed-out knot keeps its name and actions. Paths and kind labels return at normal scale.
    const size = r.scale < 0.78 ? Math.min(24, Math.round(11 / r.scale)) : 0;
    if (knot.nameSize !== size) {
      knot.nameSize = size;
      knot.contentWidth = null;
      el.classList.toggle("compact", size > 0);
      el.style.setProperty("--compact-name", size ? size + "px" : "");
    }
    el.style.transform = `translate3d(${r.x}px,${r.y}px,0) scale(${r.scale})`;
    el.style.setProperty("--depth", String(Math.round(500 - r.z * 5) + (knot.key === S.current.key ? 150 : 0)));
  }
}

// Use the visible rows for the ends of links, keeping the full grid cell for layout and hit testing.
// Read sizes together after all knot updates. Pan and depth changes reuse the last measurement.
function linkEndpoint(knot, measured) {
  if (!knot.rect || !knot.now.form) {
    return knot;
  }
  const { rect, el, now } = knot;
  if (knot.contentWidth == null) {
    const body = el.querySelector(".node-body");
    const right = Math.max(
      ...[...el.children]
        .filter((row) => !row.classList.contains("knot-sections"))
        .map((row) => row.offsetLeft + row.offsetWidth),
    );
    knot.contentWidth = right + body.offsetLeft;
    knot.contentHeight = el.offsetHeight;
    measured.push({ knot, scrolled: [...el.querySelectorAll(lists)].filter(overflows) });
  }
  const w = mix(rect.w, Math.min(rect.w, knot.contentWidth * rect.scale), now.form);
  // A name of several lines makes the knot longer, below the middle that its row has.
  const foot = rect.y + mix(rect.h, knot.contentHeight * rect.scale, now.form);
  return { rect: { ...rect, w, cx: rect.x + w / 2, foot }, now };
}

export function linkEndpoints(knots) {
  const endpoints = new Map();
  const measured = [];
  for (const [key, knot] of knots) {
    endpoints.set(key, linkEndpoint(knot, measured));
  }
  for (const { knot, scrolled } of measured) {
    knot.el.style.setProperty("--content-width", knot.contentWidth + "px");
    for (const list of knot.el.querySelectorAll(lists)) {
      list.classList.toggle("scrolled", scrolled.includes(list));
    }
  }
  return endpoints;
}

export function mountLabel(info) {
  const el = document.createElement("div");
  el.className = "floating-label";
  labelLayer.append(el);
  return { el, info };
}

export function paintLabel(label) {
  const { info, el, now } = label;
  const content = info.text + "\n" + info.count;
  if (label.content !== content) {
    const count = document.createElement("span");
    count.textContent = info.count;
    el.replaceChildren(info.text + " ", count);
    label.content = content;
  }
  const p = project(now.p);
  el.style.visibility = p && now.opacity > 0 ? "visible" : "hidden";
  if (p) {
    el.style.translate = `${p.x}px ${p.y}px`;
    el.style.opacity = String(now.opacity);
    el.style.filter = filter(now.blur);
  }
}
