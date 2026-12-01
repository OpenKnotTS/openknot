import { texts } from "../../texts/index.ts";
import { esc, svg } from "./html.js";
import { hierarchy } from "./model.js";
import { goBack, select } from "./navigation.js";
import { S } from "./state.js";

const panel = document.getElementById("group-panel");

// What the panel shows: the group, and the list of it.
let shown = null;

// A member of a group is a card of the normal size, which a click opens as any card is opened.
function memberHTML(key) {
  const d = S.N[hierarchy.get(key).id];
  return `<button type="button" class="member" data-key="${esc(key)}" data-id="${esc(hierarchy.get(key).id)}" title="${esc(d.summary)}"><span class="node-type"><span>${esc(d.type)}</span></span><span class="node-body"><span class="node-icon">${svg(d.icon)}</span><span class="node-copy"><span class="node-name">${esc(d.name)}</span><span class="node-detail">${esc(d.detail)}</span></span></span></button>`;
}

export function mountGroupPanel() {
  // The panel scrolls on its own: what is done on the scene (dragging, zooming) is not done through it.
  for (const type of ["pointerdown", "wheel"]) {
    panel.addEventListener(type, (e) => e.stopPropagation(), { passive: true });
  }
  panel.addEventListener("click", (e) => {
    if (e.target.closest("[data-group-close]")) {
      goBack();
      return;
    }
    const member = e.target.closest(".member");
    if (member) {
      select(member.dataset.key);
    }
  });
}

/** The members of the group that is open are listed in the panel, and the panel is shut when no group is open. */
export function syncGroupPanel() {
  const group = hierarchy.get(S.current.key);
  if (!group?.members?.length) {
    panel.hidden = true;
    panel.replaceChildren();
    shown = null;
    document.body.classList.remove("group-open");
    return;
  }
  const html = `<div class="group-head"><strong>${esc(texts.engine.group.panel(S.N[group.id].name))}</strong><button type="button" class="btn" data-group-close>${esc(texts.engine.group.close)}</button></div><div class="group-members">${group.members.map(memberHTML).join("")}</div>`;
  // The same list stays as it is, with the place that the user has scrolled to.
  if (shown?.key !== group.key || shown.html !== html) {
    shown = { key: group.key, html };
    panel.innerHTML = html;
  }
  panel.hidden = false;
  document.body.classList.add("group-open");
}
