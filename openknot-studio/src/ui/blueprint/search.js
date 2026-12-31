import { texts } from "../../texts/index.ts";
import { closedByEscape } from "../keys.ts";
import { hud } from "./dom.js";
import { esc } from "./html.js";
import { categoryOfMode, occurrences, ofView } from "./model.js";
import { select } from "./navigation.js";
import { marking, reviewStatus } from "./review-status.js";
import { reviewHidden } from "./review.js";
import { S } from "./state.js";

// How many of the knots that match are listed.
const batchSize = 40;

let update = () => {};

/**
 * The knots that match the words, once each, where the view that is shown has them first: those that start with the words lead. Each is
 * what the result of it says: its name, and its kind, the category of the view that it is chosen in and where it is.
 */
function matching(query) {
  const reviewing = marking();
  const rank = (o) => (ofView(o) ? 0 : !o.alternate ? 100 : 200) + o.level + (o.reference ? 1000 : 0);
  const words = query.split(/\s+/);
  const matches = [];
  for (const [id, choices] of occurrences) {
    const { name, type, detail, title, passive } = S.N[id];
    if (passive || (reviewing && reviewHidden(reviewStatus(id)))) {
      continue;
    }
    const plug = S.N[S.plugByPort[id]?.root]?.name;
    const text = [name, type, detail, title, plug, id].join(" ").toLowerCase();
    if (words.every((word) => text.includes(word))) {
      const best = choices.reduce((first, next) => (rank(next) < rank(first) ? next : first));
      const category = texts.blueprint.categories[categoryOfMode(best.alternate ?? "architecture")]?.title;
      const says = [type, category, title].filter(Boolean).join(" · ");
      matches.push({ key: best.key, name, says, prefix: name.toLowerCase().startsWith(query) });
    }
  }
  return matches.sort((a, b) => Number(b.prefix) - Number(a.prefix) || a.name.localeCompare(b.name));
}

/** The search of the graph: it is at the top left of the graph, over it, and a knot that it finds is chosen where it is. */
export function mountGraphSearch() {
  const section = document.createElement("div");
  section.className = "graph-search";
  section.setAttribute("role", "search");
  section.innerHTML = `<div class="search-input"><svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="10.5" cy="10.5" r="6.5"/><path d="m16 16 4.5 4.5"/></svg><input id="search-query" type="search" placeholder="${esc(texts.engine.searchPlaceholder)}" autocomplete="off" aria-label="${esc(texts.engine.searchLabel)}"><button type="button" id="search-clear" aria-label="${esc(texts.engine.clearSearch)}" hidden>×</button></div><div id="search-results" class="search-results" aria-live="polite" hidden></div>`;
  hud.querySelector(".hud-left").prepend(section);
  const input = section.querySelector("input"),
    results = section.querySelector("#search-results"),
    clear = section.querySelector("#search-clear");
  /** The search is done: it is empty, and has no focus. */
  function close() {
    input.value = "";
    update();
    document.activeElement?.blur();
  }
  /** What the results are of, as they are listed now. */
  let listed = "";
  update = () => {
    const query = input.value.toLowerCase().trim();
    results.hidden = !query || !section.contains(document.activeElement);
    clear.hidden = !query;
    const matches = results.hidden ? null : matching(query);
    // The scene is drawn again while the user is at a result: the same results stay as they are.
    const found = JSON.stringify(matches);
    if (found === listed) {
      return;
    }
    listed = found;
    results.replaceChildren();
    if (!matches) {
      return;
    }
    const note = document.createElement("div");
    note.className = "result-note";
    note.textContent = matches.length ? texts.engine.knotCount(matches.length) : texts.engine.noMatches;
    results.append(note);
    if (!matches.length) {
      return;
    }
    const more = document.createElement("button");
    more.type = "button";
    more.className = "search-item search-more";
    more.textContent = texts.engine.moreMatches;
    results.append(more);
    let offset = 0;
    function appendBatch() {
      const previous = more.previousElementSibling;
      for (const { key, name, says } of matches.slice(offset, offset + batchSize)) {
        const b = document.createElement("button");
        b.type = "button";
        b.className = "search-item";
        const title = document.createElement("strong"),
          detail = document.createElement("span");
        title.textContent = name;
        detail.textContent = says;
        b.append(title, detail);
        // The knot is chosen and the search is done: its results would be over the knot.
        b.onclick = () => {
          close();
          select(key);
        };
        results.insertBefore(b, more);
      }
      if (offset > 0) {
        previous.nextElementSibling.focus();
      }
      offset += batchSize;
      if (offset >= matches.length) {
        more.remove();
      }
    }
    more.onclick = appendBatch;
    appendBatch();
  };
  input.addEventListener("input", update);
  input.addEventListener("focus", update);
  section.addEventListener("focusout", (event) => {
    if (!section.contains(event.relatedTarget)) {
      results.hidden = true;
    }
  });
  document.addEventListener(
    "pointerdown",
    (event) => {
      if (!section.contains(event.target) && !results.hidden) {
        results.hidden = true;
        input.blur();
      }
    },
    true,
  );
  input.addEventListener("keydown", (e) => {
    if (e.key === "Enter") {
      e.preventDefault();
      results.querySelector("button")?.click();
    }
  });
  closedByEscape("search", { isOpen: () => section.contains(document.activeElement), close });
  clear.onclick = () => {
    input.value = "";
    update();
    input.focus();
  };
}

/** The results are of the knots that the view shows and the review marks: they are read again when the scene is. */
export function refreshSearch() {
  update();
}
