import { texts } from "../../texts/index.ts";
import { esc } from "./html.js";
import { graphTitles, hierarchy } from "./model.js";
import { select } from "./navigation.js";
import { marking, reviewStatus, reviewStatusEnabled } from "./review.js";
import { S } from "./state.js";

export function mountComponentsSearch(nav) {
  const section = document.createElement("section");
  section.className = "nav-section components-search";
  section.innerHTML = `<h2>${texts.engine.components} <span id="component-count"></span></h2><div class="components-input"><svg viewBox="0 0 24 24"><circle cx="10.5" cy="10.5" r="6.5"/><path d="m16 16 4.5 4.5"/></svg><input id="components-query" type="search" placeholder="${esc(texts.engine.searchPlaceholder)}" autocomplete="off" aria-label="${esc(texts.engine.searchLabel)}"><button type="button" id="components-clear" aria-label="${esc(texts.engine.clearSearch)}" hidden>×</button></div><div id="components-results" class="component-results" aria-live="polite" hidden></div>`;
  nav.prepend(section);
  const input = section.querySelector("input"),
    results = section.querySelector("#components-results"),
    clear = section.querySelector("#components-clear");
  function update() {
    const q = input.value.toLowerCase().trim();
    results.hidden = !q;
    clear.hidden = !q;
    results.replaceChildren();
    if (!q) {
      return;
    }
    const seen = new Map();
    for (const o of hierarchy.values()) {
      if (marking() && (!reviewStatus(o.id) || !reviewStatusEnabled[reviewStatus(o.id)])) {
        continue;
      }
      const old = seen.get(o.id),
        rank = (x) =>
          ((x.alternate || "architecture") === S.graphMode ? 0 : !x.alternate ? 100 : 200) +
          x.level +
          (x.reference ? 1000 : 0);
      if (!old || rank(o) < rank(old)) {
        seen.set(o.id, o);
      }
    }
    const words = q.split(/\s+/);
    const matches = [...seen.values()]
      .filter((o) =>
        words.every((w) =>
          [S.N[o.id].name, S.N[o.id].type, S.N[o.id].detail, o.id].join(" ").toLowerCase().includes(w),
        ),
      )
      .sort(
        (a, b) =>
          Number(!S.N[a.id].name.toLowerCase().startsWith(q)) - Number(!S.N[b.id].name.toLowerCase().startsWith(q)) ||
          S.N[a.id].name.localeCompare(S.N[b.id].name),
      );
    const note = document.createElement("div");
    note.className = "result-note";
    note.textContent = matches.length
      ? texts.engine.componentCount(matches.length, matches.length > 40)
      : texts.engine.noMatches;
    results.append(note);
    for (const o of matches.slice(0, 40)) {
      const b = document.createElement("button");
      b.type = "button";
      b.className = "nav-item";
      const title = document.createElement("strong"),
        detail = document.createElement("span");
      title.textContent = S.N[o.id].name;
      detail.textContent = S.N[o.id].type + " · " + (o.alternate ? graphTitles[o.alternate] : graphTitles.architecture);
      b.append(title, detail);
      b.onclick = () => {
        select(o.key);
        input.blur();
      };
      results.append(b);
    }
  }
  input.addEventListener("input", update);
  input.addEventListener("keydown", (e) => {
    if (e.key === "Enter") {
      e.preventDefault();
      results.querySelector("button")?.click();
    }
    if (e.key === "Escape") {
      input.value = "";
      update();
      input.blur();
    }
  });
  clear.onclick = () => {
    input.value = "";
    update();
    input.focus();
  };
  section.refreshResults = update;
}
