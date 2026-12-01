import { texts } from "../../texts/index.ts";
import { summarize } from "../context.ts";
import { esc } from "./html.js";
import { S } from "./state.js";

const badge = document.getElementById("attachments-badge"),
  list = document.getElementById("attachments-list");

const removeIcon = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="m6 6 12 12M18 6 6 18" /></svg>';

function render() {
  const items = S.host.attachments.list();
  badge.hidden = !items.length;
  badge.textContent = texts.attachments.badge(items.length);
  if (!items.length) {
    list.hidden = true;
    badge.setAttribute("aria-expanded", "false");
    list.replaceChildren();
    return;
  }
  list.innerHTML = `<ul>${items
    .map((item, index) => {
      const summary = summarize(item);
      return `<li class="attachment"><span class="attachment-text">${esc(summary)}${item.comment ? `<em>${esc(item.comment)}</em>` : ""}</span><button type="button" class="attachment-remove" data-remove="${index}" aria-label="${esc(texts.attachments.remove(summary))}">${removeIcon}</button></li>`;
    })
    .join("")}</ul><button type="button" class="btn" data-clear>${esc(texts.attachments.clear)}</button>`;
}

export function mountAttachments() {
  list.setAttribute("aria-label", texts.attachments.listLabel);
  S.host.attachments.onChange(render);
  badge.addEventListener("click", () => {
    list.hidden = !list.hidden;
    badge.setAttribute("aria-expanded", String(!list.hidden));
  });
  list.addEventListener("click", (e) => {
    const remove = e.target.closest("[data-remove]");
    if (remove) {
      void S.host.attachments.remove(Number(remove.dataset.remove));
    } else if (e.target.closest("[data-clear]")) {
      void S.host.attachments.clear();
    }
  });
  render();
}
