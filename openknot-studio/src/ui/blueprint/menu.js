import { texts } from "../../texts/index.ts";
import { stage } from "./dom.js";
import { goesOn } from "./flow.js";
import { clamp } from "./math.js";
import { goBack } from "./navigation.js";
import { selectedCode, sourceCodeView } from "./source.js";
import { S } from "./state.js";

// Right-click on the canvas background navigates back one level.
// Right-click on a knot opens what the chat can be asked of it, without changing the current focus.
// Right-click on code that is selected in the source preview opens what the chat can be asked of that code.
const nodeMenu = document.getElementById("node-menu");
const actions = [...nodeMenu.querySelectorAll("[data-context-action]")];
/** The field that takes the place of the actions when a question is asked, and what it says that the question is of. */
const ask = document.getElementById("ask"),
  askAbout = document.getElementById("ask-about"),
  question = document.getElementById("ask-question");

/** What the menu is opened on, a knot of the graph by its id or code, what had the focus before it, and the point that it is at. */
let target = null,
  invoker = null,
  at = { x: 0, y: 0 };

/** Put the menu at its point, or as near to it as the page has room for what it holds. */
function place() {
  nodeMenu.style.left = clamp(at.x, 6, Math.max(6, innerWidth - nodeMenu.offsetWidth - 6)) + "px";
  nodeMenu.style.top = clamp(at.y, 6, Math.max(6, innerHeight - nodeMenu.offsetHeight - 6)) + "px";
}

export function closeNodeMenu(restoreFocus = false) {
  if (nodeMenu.hidden) {
    return;
  }
  nodeMenu.hidden = true;
  if (restoreFocus && invoker?.isConnected) {
    invoker.focus({ preventScroll: true });
  }
  target = invoker = null;
}

function openNodeMenu(e, subject, opener) {
  e.preventDefault();
  target = subject;
  invoker = opener;
  nodeMenu.hidden = false;
  nodeMenu.role = "menu";
  ask.hidden = true;
  const unsaid = S.host.unsendable();
  for (const button of actions) {
    button.hidden =
      button.dataset.contextAction === "narrate" &&
      (subject.kind !== "knot" || !goesOn(S.N, S.graphLayouts, subject.id));
    button.disabled = !!unsaid;
    button.title = unsaid;
  }
  nodeMenu.setAttribute(
    "aria-label",
    subject.kind === "knot" ? texts.attachments.menuKnot : texts.attachments.menuCode,
  );
  const r = invoker.getBoundingClientRect();
  const keyboard = e.clientX === 0 && e.clientY === 0;
  at = keyboard ? { x: r.right, y: r.top } : { x: e.clientX, y: e.clientY };
  place();
  (actions.find((button) => !button.disabled && !button.hidden) ?? nodeMenu).focus({ preventScroll: true });
}

/** The question is written where the menu is, which says what it is of. */
function openAsk() {
  for (const button of actions) {
    button.hidden = true;
  }
  askAbout.textContent = texts.attachments.askAbout(
    target.kind === "knot" ? S.N[target.id].name : `${target.path}:${target.line}`,
  );
  nodeMenu.role = "dialog";
  nodeMenu.setAttribute("aria-label", askAbout.textContent);
  question.value = "";
  ask.hidden = false;
  place();
  question.focus({ preventScroll: true });
}

/** Say in the chat what was chosen, of what the menu was opened on. */
function say(said) {
  const asked = { ...said, target };
  closeNodeMenu(true);
  S.host.say(asked);
}
/** Take what the menu was opened on to the chat with a question of it, or with none: then the user writes there what they want of it. */
const add = (written) => say({ action: "ask", question: written });
const addQuestion = () => add(question.value.trim());

export function mountMenu() {
  stage.addEventListener("contextmenu", (e) => {
    e.preventDefault();
    const knot = e.target.closest(".node:not(.inactive)");
    if (knot && S.N[knot.dataset.id]) {
      openNodeMenu(e, { kind: "knot", id: knot.dataset.id }, knot);
    } else {
      closeNodeMenu();
      goBack();
    }
  });
  sourceCodeView.addEventListener("contextmenu", (e) => {
    const code = selectedCode();
    if (code) {
      openNodeMenu(e, code, sourceCodeView);
    }
  });
  for (const button of actions) {
    button.querySelector("span").textContent = texts.attachments[button.dataset.contextAction];
  }
  question.placeholder = texts.attachments.askPlaceholder;
  const button = document.getElementById("ask-add");
  button.textContent = texts.attachments.add;
  button.addEventListener("click", addQuestion);
  // Enter takes the question to the chat, as it sends in one, and Shift+Enter is a new line; one that ends a composition is of it.
  question.addEventListener("keydown", (e) => {
    if (e.key === "Enter" && !e.shiftKey && !e.isComposing) {
      e.preventDefault();
      addQuestion();
    }
  });
  document.addEventListener(
    "pointerdown",
    (e) => {
      if (!nodeMenu.contains(e.target)) {
        closeNodeMenu();
      }
    },
    true,
  );
  window.addEventListener("resize", () => closeNodeMenu());
  stage.addEventListener("wheel", () => closeNodeMenu(), { passive: true });
  nodeMenu.addEventListener("keydown", (e) => {
    // In the field these keys are of the text.
    if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(e.key) || e.target === question) {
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
    if (!button || !target) {
      return;
    }
    const action = button.dataset.contextAction;
    if (action === "ask") {
      openAsk();
    } else if (action === "add") {
      add("");
    } else {
      say({ action });
    }
  });
  // Escape dismisses the menu first, without also navigating the graph.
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
