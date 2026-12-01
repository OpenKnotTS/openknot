import { texts } from "../../texts/index.ts";
import { stage } from "./dom.js";
import { clamp } from "./math.js";
import { goBack } from "./navigation.js";
import { selectedCode, sourceCodeView } from "./source.js";
import { S } from "./state.js";

// Right-click on the canvas background navigates back one level.
// Right-click on a card opens what can be attached to it, without changing the current focus.
// Right-click on code that is selected in the source preview opens what can be attached to that code.
const nodeMenu = document.getElementById("node-menu");

const commentForm = document.getElementById("menu-comment"),
  commentInput = document.getElementById("menu-comment-input");

const actions = [...nodeMenu.querySelectorAll("[data-context-action]")];

// What the menu is about: a card, by what names it.
function cardSubject(id) {
  const d = S.N[id];
  return {
    kind: "card",
    type: d.type,
    name: d.name,
    ...(d.source ? { place: `${d.source.path}:${d.source.line}` } : {}),
  };
}

export function closeNodeMenu(restoreFocus = false) {
  if (nodeMenu.hidden) {
    return;
  }
  nodeMenu.hidden = true;
  commentForm.hidden = true;
  S.contextTarget = null;
  if (restoreFocus && S.contextInvoker?.isConnected) {
    S.contextInvoker.focus({ preventScroll: true });
  }
  S.contextInvoker = null;
}

function openNodeMenu(e, subject, invoker) {
  e.preventDefault();
  S.contextTarget = subject;
  S.contextInvoker = invoker;
  nodeMenu.hidden = false;
  commentForm.hidden = true;
  const available = S.host.attachments.available();
  for (const button of actions) {
    const action = button.dataset.contextAction;
    // What is asked of code is to be explained or commented, and not to be analyzed.
    button.hidden = action === "analyze" && subject.kind === "code";
    button.disabled = !available;
    button.title = available ? "" : texts.attachments.unavailable;
  }
  nodeMenu.setAttribute(
    "aria-label",
    subject.kind === "card" ? texts.attachments.menuCard : texts.attachments.menuCode,
  );
  const r = invoker.getBoundingClientRect();
  const keyboard = e.clientX === 0 && e.clientY === 0;
  const x = keyboard ? r.right : e.clientX,
    y = keyboard ? r.top : e.clientY;
  nodeMenu.style.left = clamp(x, 6, Math.max(6, innerWidth - nodeMenu.offsetWidth - 6)) + "px";
  nodeMenu.style.top = clamp(y, 6, Math.max(6, innerHeight - nodeMenu.offsetHeight - 6)) + "px";
  (actions.find((button) => !button.disabled && !button.hidden) ?? nodeMenu).focus({ preventScroll: true });
}

export function mountMenu() {
  stage.addEventListener("contextmenu", (e) => {
    e.preventDefault();
    const card = e.target.closest(".node:not(.inactive), .group-panel .member");
    if (card && S.N[card.dataset.id]) {
      openNodeMenu(e, cardSubject(card.dataset.id), card);
    } else {
      closeNodeMenu();
      goBack();
    }
  });
  document.getElementById("arch-nav").addEventListener("contextmenu", (e) => {
    const card = e.target.closest("[data-nav]");
    if (card && S.N[card.dataset.nav]) {
      openNodeMenu(e, cardSubject(card.dataset.nav), card);
    }
  });
  sourceCodeView.addEventListener("contextmenu", (e) => {
    const code = selectedCode();
    if (code) {
      openNodeMenu(e, code, sourceCodeView);
    }
  });
  const labels = texts.attachments;
  for (const button of actions) {
    button.querySelector("span").textContent = labels[button.dataset.contextAction];
  }
  commentInput.setAttribute("aria-label", labels.commentLabel);
  commentInput.placeholder = labels.commentPlaceholder;
  document.getElementById("menu-comment-add").textContent = labels.add;
  document.addEventListener(
    "pointerdown",
    (e) => {
      if (!nodeMenu.hidden && !nodeMenu.contains(e.target)) {
        closeNodeMenu();
      }
    },
    true,
  );
  window.addEventListener("resize", () => closeNodeMenu());
  stage.addEventListener("wheel", () => closeNodeMenu(), { passive: true });
  nodeMenu.addEventListener("keydown", (e) => {
    // The keys that move among the items are the field's own where the user is writing: its caret goes by them.
    if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(e.key) || e.target.closest("input, textarea")) {
      return;
    }
    e.preventDefault();
    const items = actions.filter((button) => !button.hidden && !button.disabled);
    const i = items.indexOf(document.activeElement);
    const next =
      e.key === "Home"
        ? 0
        : e.key === "End"
          ? items.length - 1
          : (i + (e.key === "ArrowDown" ? 1 : -1) + items.length) % items.length;
    items[next]?.focus();
  });
  nodeMenu.addEventListener("click", (e) => {
    const button = e.target.closest("[data-context-action]");
    if (!button || !S.contextTarget) {
      return;
    }
    if (button.dataset.contextAction === "comment") {
      // The comment is written in the menu, and is added once it is said.
      for (const item of actions) {
        item.hidden = true;
      }
      commentForm.hidden = false;
      commentInput.value = "";
      commentInput.focus({ preventScroll: true });
      return;
    }
    const attachment = { action: button.dataset.contextAction, subject: S.contextTarget };
    closeNodeMenu();
    void S.host.attachments.add(attachment);
  });
  // The page is a sandboxed frame, which submits no form: the comment is added by Enter or by its button.
  const addComment = () => {
    const comment = commentInput.value.trim();
    if (!comment || !S.contextTarget) {
      return;
    }
    const attachment = { action: "comment", subject: S.contextTarget, comment };
    closeNodeMenu();
    void S.host.attachments.add(attachment);
  };
  commentInput.addEventListener("keydown", (e) => {
    if (e.key === "Enter") {
      e.preventDefault();
      addComment();
    }
  });
  document.getElementById("menu-comment-add").addEventListener("click", addComment);
  // Escape dismisses the menu/dialog first, without also navigating the graph.
  document.addEventListener(
    "keydown",
    (e) => {
      if (e.key === "Escape" && !nodeMenu.hidden) {
        e.preventDefault();
        e.stopImmediatePropagation();
        closeNodeMenu(true);
      }
    },
    true,
  );
}
