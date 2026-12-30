import { texts } from "../../texts/index.ts";

const root = document.getElementById("kind-picker"),
  button = root.querySelector(".picker-button"),
  buttonLabel = button.querySelector(".picker-label"),
  popover = root.querySelector(".picker-popover"),
  list = root.querySelector(".picker-kinds");

/** What the picker lists, which pick is chosen, and what a choice does. */
const picker = { kinds: [], pick: "", choose: null };

const options = () => [...list.querySelectorAll('[role="option"]')];
const isOpen = () => !popover.hidden;

function option({ pick, label }) {
  const element = document.createElement("div");
  element.className = "picker-option";
  element.setAttribute("role", "option");
  element.tabIndex = -1;
  element.dataset.value = pick;
  element.textContent = label;
  element.setAttribute("aria-selected", String(pick === picker.pick));
  return element;
}

/** The kinds that the picker lists, and the one that is chosen on the button. */
function render() {
  list.replaceChildren(...picker.kinds.map(option));
  // The button says what is chosen, cut with an ellipsis where it is not as wide as that: its title has all of it.
  const { label } = picker.kinds.find(({ pick }) => pick === picker.pick);
  buttonLabel.textContent = label;
  button.title = label;
  root.dataset.value = picker.pick;
}

function close() {
  popover.hidden = true;
  button.setAttribute("aria-expanded", "false");
}

function open() {
  render();
  popover.hidden = false;
  button.setAttribute("aria-expanded", "true");
  list.querySelector('[aria-selected="true"]').focus();
}

function choose(value) {
  close();
  button.focus();
  picker.choose(value);
}

/** The option to go to from the one that has the focus, by the key that is pressed. */
function target(from, key) {
  const all = options(),
    at = all.indexOf(from);
  const moves = {
    ArrowDown: Math.min(at + 1, all.length - 1),
    ArrowUp: Math.max(at - 1, 0),
    Home: 0,
    End: all.length - 1,
  };
  return all[moves[key]];
}

// The picker has the keys that it uses, and no one else does: they go no further than it.
function consume(event) {
  event.preventDefault();
  event.stopPropagation();
}

function keydown(event) {
  const { key } = event;
  if (key === "Enter" || key === " ") {
    consume(event);
    choose(document.activeElement.dataset.value);
  } else if (["ArrowDown", "ArrowUp", "Home", "End"].includes(key)) {
    consume(event);
    target(document.activeElement, key).focus();
  }
}

/** Wire the dropdown once: a choice calls `onChoose` with the pick, which is empty for All. */
export function mountPicker(onChoose) {
  picker.choose = onChoose;
  button.setAttribute("aria-label", texts.blueprint.picker.label);
  list.setAttribute("aria-label", texts.blueprint.picker.kinds);
  button.onclick = () => (isOpen() ? close() : open());
  button.addEventListener("keydown", (event) => {
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      consume(event);
      open();
    }
  });
  // Escape closes the dropdown that is open, wherever the focus is, and does nothing else: it is not Back.
  document.addEventListener(
    "keydown",
    (event) => {
      if (event.key === "Escape" && isOpen()) {
        consume(event);
        close();
        button.focus();
      }
    },
    true,
  );
  list.addEventListener("keydown", keydown);
  // The focus that goes to something else, by the keyboard, closes the dropdown.
  popover.addEventListener("focusout", ({ relatedTarget }) => {
    if (relatedTarget && !root.contains(relatedTarget)) {
      close();
    }
  });
  list.addEventListener("click", ({ target: clicked }) => {
    const chosen = clicked.closest('[role="option"]');
    if (chosen) {
      choose(chosen.dataset.value);
    }
  });
  // A press anywhere else closes the dropdown.
  document.addEventListener("pointerdown", ({ target: pressed }) => {
    if (isOpen() && !root.contains(pressed)) {
      close();
    }
  });
}

/** What the dropdown lists, from the picks of the category that is shown: All, and then its kinds, and which is chosen. */
export function showPicks(picks, pick) {
  picker.kinds = [{ pick: "", label: texts.blueprint.picker.all }, ...picks];
  picker.pick = pick;
  close();
  render();
}
