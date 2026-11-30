import { texts } from "../../texts/index.ts";
import { stage } from "./dom.js";
import { clamp } from "./math.js";
import { hierarchy } from "./model.js";
import { goBack } from "./navigation.js";
import { S } from "./state.js";

// Right-click on the canvas background navigates back one level.
// Right-click on a card opens context actions without changing the current focus.
const nodeMenu = document.getElementById("node-menu");

const contextRequest = document.getElementById("context-request");

const contextPrompt = document.getElementById("context-prompt");

const contextCopyStatus = document.getElementById("context-copy-status"),
  contextSend = document.getElementById("context-send");

export function closeNodeMenu(restoreFocus = false) {
  if (nodeMenu.hidden) {
    return;
  }
  nodeMenu.hidden = true;
  S.contextTarget = null;
  if (restoreFocus && S.contextInvoker?.isConnected) {
    S.contextInvoker.focus({ preventScroll: true });
  }
  S.contextInvoker = null;
}

function openNodeMenu(e, id, key, invoker) {
  e.preventDefault();
  S.contextTarget = { id, key };
  S.contextInvoker = invoker;
  nodeMenu.hidden = false;
  const r = invoker.getBoundingClientRect();
  const keyboard = e.clientX === 0 && e.clientY === 0;
  const x = keyboard ? r.right : e.clientX,
    y = keyboard ? r.top : e.clientY;
  nodeMenu.style.left = clamp(x, 6, Math.max(6, innerWidth - nodeMenu.offsetWidth - 6)) + "px";
  nodeMenu.style.top = clamp(y, 6, Math.max(6, innerHeight - nodeMenu.offsetHeight - 6)) + "px";
  nodeMenu.querySelector("button").focus({ preventScroll: true });
}

export function mountMenu() {
  stage.addEventListener("contextmenu", (e) => {
    e.preventDefault();
    const card = e.target.closest(".node:not(.inactive)");
    if (card && S.N[card.dataset.id]) {
      openNodeMenu(e, card.dataset.id, card.dataset.key, card);
    } else {
      closeNodeMenu();
      goBack();
    }
  });
  document.getElementById("arch-nav").addEventListener("contextmenu", (e) => {
    const card = e.target.closest("[data-nav]");
    if (card && S.N[card.dataset.nav]) {
      openNodeMenu(e, card.dataset.nav, card.dataset.nav, card);
    }
  });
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
    if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(e.key)) {
      return;
    }
    e.preventDefault();
    const items = [...nodeMenu.querySelectorAll("button")];
    const i = items.indexOf(document.activeElement);
    const next =
      e.key === "Home"
        ? 0
        : e.key === "End"
          ? items.length - 1
          : (i + (e.key === "ArrowDown" ? 1 : -1) + items.length) % items.length;
    items[next].focus();
  });
  nodeMenu.addEventListener("click", (e) => {
    const button = e.target.closest("[data-context-action]");
    if (!button || !S.contextTarget) {
      return;
    }
    const { id, key } = S.contextTarget,
      action = button.dataset.contextAction,
      d = S.N[id];
    const chain = [];
    let cursor = hierarchy.get(key);
    while (cursor) {
      chain.unshift(S.N[cursor.id].name);
      cursor = cursor.parent ? hierarchy.get(cursor.parent) : null;
    }
    const request = action === "Analyze" ? texts.engine.analyzeRequest : texts.engine.explainRequest;
    const sections = [request, texts.engine.unit(d.name, d.type), texts.engine.summary(d.summary)];
    if (chain.length > 1) {
      sections.push(texts.engine.path(chain));
    }
    if (d.detail) {
      sections.push(texts.engine.detail(d.detail));
    }
    if (d.children.length) {
      sections.push(texts.engine.connected(d.children.map((c) => S.N[c].name)));
    }
    if (d.source) {
      sections.push(texts.engine.source(d.source.path, d.source.line, d.source.text));
    }
    closeNodeMenu();
    document.getElementById("context-title").textContent = action + " " + d.name;
    contextPrompt.value = sections.join("\n\n");
    contextCopyStatus.textContent = "";
    S.contextSubject = id;
    contextSend.disabled = !S.host.canSend();
    contextRequest.showModal();
  });
  document.getElementById("context-close").onclick = () => contextRequest.close();
  contextSend.onclick = async () => {
    contextSend.disabled = true;
    const sent = await S.host.send(S.contextSubject, contextPrompt.value);
    contextCopyStatus.textContent = sent ? texts.engine.sent : texts.engine.notSent;
    contextSend.disabled = false;
    if (sent) {
      contextRequest.close();
    }
  };
  // Escape dismisses the menu/dialog first, without also navigating the graph.
  document.addEventListener(
    "keydown",
    (e) => {
      if (e.key === "Escape" && (contextRequest.open || !nodeMenu.hidden)) {
        e.preventDefault();
        e.stopImmediatePropagation();
        if (contextRequest.open) {
          contextRequest.close();
        } else {
          closeNodeMenu(true);
        }
      }
    },
    true,
  );
}
