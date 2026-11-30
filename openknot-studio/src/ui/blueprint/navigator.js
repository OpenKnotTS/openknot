import { texts } from "../../texts/index.ts";
import { esc } from "./html.js";
import { hierarchy } from "./model.js";
import { select, switchGraph } from "./navigation.js";
import { mountChangePanel } from "./review.js";
import { mountComponentsSearch } from "./search.js";
import { S } from "./state.js";

// The navigator holds the cards of the graph that is shown, and what belongs to the page: the search and the Changes.
const navCards = document.createElement("div");
navCards.style.display = "contents";

export function renderNavigator() {
  const groups = S.navGroups
    .map(
      ([label, ids]) =>
        `<section class="nav-section"><h2>${label}</h2>${ids.map((id) => `<button type="button" class="nav-item" data-nav="${id}"><strong>${S.N[id].name}</strong><span>${S.N[id].detail}</span></button>`).join("")}</section>`,
    )
    .join("");
  navCards.innerHTML =
    groups +
    `<section class="nav-section"><h2>${esc(texts.engine.view.title)}</h2><p>${esc(texts.engine.view.text)}</p></section>`;
}

export function mountNavigator() {
  const nav = document.getElementById("arch-nav");
  nav.replaceChildren(navCards);
  mountChangePanel(nav);
  mountComponentsSearch(nav);
  nav.addEventListener("click", (e) => {
    const g = e.target.closest("[data-graph]");
    if (g) {
      switchGraph(g.dataset.graph);
      return;
    }
    const b = e.target.closest("[data-nav]");
    if (!b) {
      return;
    }
    const id = b.dataset.nav;
    if (S.current.id === id && S.graphMode === "architecture") {
      return;
    }
    select(id);
  });
  document.getElementById("nav-toggle").onclick = () => {
    const closed = document.getElementById("studio-body").classList.toggle("nav-closed");
    document.getElementById("nav-toggle").setAttribute("aria-expanded", String(!closed));
  };
  if (innerWidth <= 760) {
    document.getElementById("studio-body").classList.add("nav-closed");
    document.getElementById("nav-toggle").setAttribute("aria-expanded", "false");
  }
}

export function syncNavigator() {
  document.querySelector(".components-search")?.refreshResults?.();
  for (const g of document.querySelectorAll("[data-graph]")) {
    g.classList.toggle("active", g.dataset.graph === S.graphMode);
    g.disabled = S.reviewMode && g.dataset.graph !== "architecture";
  }
  const active = S.current.id || null;
  const root =
    S.navGroups.flatMap((g) => g[1]).find((id) => id === active || id === hierarchy.get(S.current.key)?.root) ||
    [...S.history].reverse().find((s) => S.navGroups.some((g) => g[1].includes(s.id)))?.id;
  for (const b of document.querySelectorAll("[data-nav]")) {
    const on = !!S.current.id && b.dataset.nav === root;
    b.classList.toggle("active", on);
    if (on) {
      b.setAttribute("aria-current", "true");
    } else {
      b.removeAttribute("aria-current");
    }
  }
}
