import { texts } from "../../texts/index.ts";
import { focusKnot } from "./navigation.js";
import { S } from "./state.js";

const panel = document.getElementById("violations"),
  title = document.getElementById("violations-title"),
  list = document.getElementById("violations-list");

/** A row of a section: the knot that breaks its contract and what it does so with, which a click opens at the knot. */
function rowOf({ rule, node, subject }) {
  const item = document.createElement("li"),
    button = document.createElement("button");
  button.type = "button";
  button.className = "violation";
  button.textContent = texts.blueprint.violations.rows[rule](S.N[node].name, S.N[subject].name);
  button.title = texts.blueprint.violations.open(S.N[node].name);
  button.addEventListener("click", () => focusKnot([node]));
  item.append(button);
  return item;
}

/** A section of the panel: its title, which counts its rows, and the rows. */
function sectionOf([name, violations]) {
  const section = document.createElement("section"),
    heading = document.createElement("h3"),
    rows = document.createElement("ul");
  heading.textContent = texts.blueprint.violations.sections[name](violations.length);
  rows.append(...violations.map(rowOf));
  section.append(heading, rows);
  return section;
}

/** The panel lists the violations of the graph that is drawn, by section, and is there only when there are any. */
export function renderViolations() {
  panel.hidden = !S.violations.length;
  title.textContent = texts.blueprint.violations.title(S.violations.length);
  const sections = Object.groupBy(S.violations, ({ rule }) => (rule === "throws" ? "thrown" : "unhandled"));
  list.replaceChildren(...Object.entries(sections).map(sectionOf));
}
