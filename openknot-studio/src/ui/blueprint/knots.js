import { texts } from "../../texts/index.ts";
import { nodeLayer } from "./dom.js";
import { esc, svg } from "./html.js";
import { knotSections } from "./knot-sections.js";
import { openImplementation } from "./lenses.js";
import { hierarchy, isUow, saidBy, sectionSides } from "./model.js";
import { linkedKey, openCategory, openInArchitecture, openLinked, select } from "./navigation.js";
import { applyScene } from "./scene/index.js";
import { S } from "./state.js";

// The sections of a knot are the same for every knot: a title, then rows, which lead to the knot that each names. The knot that
// is open in the Application has them whole, beside it; a view of a layer says them as the knots around the open knot.
function sectionsHTML(id, key, open) {
  const sections = open && !hierarchy.get(key)?.alternate ? knotSections(id, key) : [];
  if (!sections.length) {
    return "";
  }
  // A row is a link when there is a knot for it in some view.
  const link = ({ id: to, event, error }) =>
    event
      ? ` data-event-link="${esc(event)}"`
      : error
        ? ` data-error-link="${esc(error)}"`
        : to && linkedKey(key, to)
          ? ` data-knot-link="${esc(to)}"`
          : "";
  const rows = (row) =>
    `<span class="section-row"${link(row)}><strong>${esc(row.text)}</strong>${row.detail ? `<span${row.title ? ` title="${esc(row.title)}"` : ""}>${esc(row.detail)}</span>` : ""}</span>`;
  return `<span class="knot-sections">${sections
    .map(
      ({ title, groups }) =>
        `<span class="section"><span class="section-title">${esc(title)}</span>${groups.map(({ label, rows: items }) => `${label ? `<span class="section-group">${esc(label)}</span>` : ""}${items.map(rows).join("")}`).join("")}</span>`,
    )
    .join("")}</span>`;
}

/** Metadata is already the detail view. Its first field names the knot. */
function detailsHTML(d) {
  const rows = d.details.map(({ label, value, fields }, index) => {
    const content = fields
      ? `<dl class="detail-fields">${fields
          .map(({ name, type, alternative }) => {
            const separator = alternative
              ? `<dt class="field-part">${esc(texts.blueprint.details.alternative)}</dt>`
              : "";
            return (
              separator +
              (name ? `<dt>${esc(name)}</dt><dd>${esc(type)}</dd>` : `<dt class="field-part">${esc(type)}</dt>`)
            );
          })
          .join("")}</dl>`
      : `<strong>${esc(value)}</strong>`;
    return `<div class="node-detail-row"><span${index === 0 ? ' class="node-name"' : ""}>${esc(label)}</span>${content}</div>`;
  });
  const label = d.details.map(({ label }) => label).join(", ");
  return `<div class="node-body"><span class="node-icon">${svg(d.icon)}</span><div class="node-copy node-details" role="group" tabindex="0" aria-label="${esc(label)}">${rows.join("")}</div></div>`;
}

// What a knot lists is shown and hidden in place, by a link that says what the list is of, and the decorations of a knot, and the
// relations that a Plan takes from it, are listed in it while it is open. A row leads to the knot that it names, where there is a knot for it in some view. The list has room for
// as many rows as knot-size.ts says, and is scrolled for the rest.
function listHTML(id, key, selected) {
  const o = hierarchy.get(key),
    d = S.N[id];
  if (o?.reference) {
    return "";
  }
  const { listed, removed } = o ? saidBy(o) : { listed: [], removed: [] };
  const rows = [
    ...(o?.expanded ? listed : []),
    ...(selected ? (d.decorations ?? []).map((to) => ({ text: S.N[to].name, detail: S.N[to].type, id: to })) : []),
    ...(selected ? removed.map((relation) => ({ ...relation, gone: true })) : []),
  ];
  const row = ({ text, detail, id: to, gone }) =>
    `<span class="node-list-row${gone ? " review-remove" : ""}"${to && linkedKey(key, to) ? ` data-knot-link="${esc(to)}"` : ""}><strong>${esc(text)}</strong>${detail ? `<span>${esc(detail)}</span>` : ""}</span>`;
  const toggle =
    listed.length && !d.passive
      ? `<div class="node-expand" data-expand>${esc(texts.blueprint.lists.title(texts.blueprint.lists.requirements, listed.length))}</div>`
      : "";
  return `${toggle}${rows.length ? `<div class="node-list">${rows.map(row).join("")}</div>` : ""}`;
}

/** The status that a review gives a knot, said in the row of its kind: the knot has none without one. */
function reviewStateHTML(line) {
  const making = line?.making ? ` data-making="${line.making}"` : "";
  return line ? `<span class="review-state"${making} title="${esc(line.title)}">${esc(line.text)}</span>` : "";
}

/** A name and what tells it from the names that are alike: the arguments of a call, or the last part of a dotted name. */
const partsOf = (name) => name.split(/(?<=^[^(]*\()|(?<=^[^(]*\.)(?=[^.(]*$)/);

/** A name, which breaks between its parts, so that it takes two lines, or else between its words. */
function nameHTML(name) {
  const parts = partsOf(name);
  return (parts.length > 1 ? parts : name.split(/(?<=[a-z0-9])(?=[A-Z])/)).map(esc).join("<wbr>");
}

/** The name that the plan gives a knot, under the one that the code has. */
const renamedHTML = ({ to }) => `<div class="node-name node-renamed" title="${esc(to)}">→&nbsp;${nameHTML(to)}</div>`;

/** The guards that wrap a knot: the name of the only one, or how many they are, and the names of all of them under the pointer. */
function guardsHTML(guards) {
  const spans = (texts) => texts.map((text) => `<span>${esc(text)}</span>`).join("");
  const label = guards.length === 1 ? partsOf(guards[0]) : [texts.engine.guards(guards.length)];
  return `<span class="node-guarded"><span class="guard-seal">${svg("shield")}<span class="guard-label">${spans(label)}</span><span class="guard-list">${spans(guards)}</span></span></span>`;
}

/** The plug that serves a port, by its name, which opens it where the port is not a reference. */
const plugHTML = (name, opens) =>
  `<div class="node-detail"><span${opens ? ` class="plug-link" aria-label="${esc(texts.engine.openImplementation)}"` : ""}>${esc(name)}</span></div>`;

/** Where a knot is, by its short path, which the pointer opens to the full one, or else what it is. */
function placeHTML({ detail, title }) {
  if (!detail) {
    return "";
  }
  return title
    ? `<div class="node-detail" title="${esc(title)}"><span><span>${esc(detail)}</span><span class="full-path">${esc(title)}</span></span></div>`
    : `<div class="node-detail"><span>${esc(detail)}</span></div>`;
}

// What a knot says is drawn again whenever what it says changes, as it is opened, closed or lists: so is its height, which is as
// high as its box says with the rows that it always has, and what it is for. What a list shows is in the knot, which grows to it.
// The status that a review gives it is in the row of its kind, and does not change the height.
export function knotHTML(id, selected, key, line) {
  const o = hierarchy.get(key),
    d = S.N[id];
  if (d.details) {
    return detailsHTML(d);
  }
  const decorated =
    d.decorations?.length && !o?.reference ? `<span class="node-decorated">${texts.engine.decorated}</span>` : "";
  // The open knot says what it is for, under its path, in the words of its own description.
  const about = selected && d.description ? `<p class="node-description">${esc(d.description)}</p>` : "";
  const extras = listHTML(id, key, selected);
  const rows = extras ? `<div class="node-extra">${extras}</div>` : "";
  const output = d.output ? `<span class="node-output">→&nbsp;${esc(d.output)}</span>` : "";
  const kind = d.passive
    ? ""
    : `<div class="node-type"><span>${esc(d.type)}</span>${decorated}${reviewStateHTML(line)}</div>`;
  // The code may have the new name by now: a knot that is renamed says both as the plan does.
  const name = nameHTML(line?.renamed?.from ?? d.name);
  const renamed = line?.renamed ? renamedHTML(line.renamed) : "";
  const guards = o ? saidBy(o).guards : [];
  const wrap = guards.length ? guardsHTML(guards) : "";
  const plug = S.plugByPort[id];
  const under = plug ? plugHTML(S.N[plug.root].name, !o?.reference) : placeHTML(d);
  return `${kind}<div class="node-body"><span class="node-icon">${svg(d.icon)}</span><div class="node-copy"><div class="node-name"${d.passive ? " data-expand" : ""}>${name}</div>${renamed}${under}${output}</div>${wrap}</div>${about}${rows}${sectionsHTML(id, key, selected)}`;
}

/** Show or hide what a knot lists: the knot is drawn again, and the scene is laid out for the height that it has now. */
function toggleList(key) {
  const o = hierarchy.get(key);
  o.expanded = !o.expanded;
  applyScene({ preserveCamera: true });
}

export function makeKnot(id, key) {
  const occurrence = hierarchy.get(key);
  const style = S.N[id].style ?? sectionSides[occurrence?.lensMeta?.section]?.style;
  const d = S.N[id];
  const e = document.createElement(d.details ? "div" : "button");
  e.className = "node inactive";
  e.classList.toggle("uow", isUow(id) && !occurrence?.reference);
  e.classList.toggle("template-reference", !!occurrence?.outside);
  if (style) {
    e.classList.add("style-" + style);
  }
  e.dataset.key = key;
  e.inert = true;
  e.style.visibility = "hidden";
  e.classList.toggle("infrastructure", !occurrence?.outside && !!(S.infrastructure[id] || S.bindingByUnit[id]));
  e.classList.toggle("passive", !!S.N[id].passive);
  e.dataset.id = id;
  nodeLayer.append(e);
  if (d.details) {
    return e;
  }
  e.type = "button";
  e.addEventListener("click", (ev) => {
    ev.stopPropagation();
    if (ev.target.closest("[data-expand]")) {
      toggleList(key);
      return;
    }
    const failure = ev.target.closest("[data-error-link]");
    if (failure && S.graphMode === "architecture") {
      select(failure.dataset.errorLink);
      return;
    }
    const publication = ev.target.closest("[data-event-link]");
    if (publication) {
      openCategory("flow", null, publication.dataset.eventLink);
      return;
    }
    const linked = ev.target.closest("[data-knot-link]");
    if (linked) {
      openLinked(key, linked.dataset.knotLink);
      return;
    }
    if (ev.target.closest(".plug-link") && S.plugByPort[id]) {
      if (S.graphMode !== "architecture") {
        openInArchitecture(id, true);
      } else {
        openImplementation(key);
      }
      return;
    }
    if (S.N[id].passive) {
      toggleList(key);
    } else if (S.current.key !== key) {
      select(key);
    }
  });
  if (S.plugByPort[id]) {
    e.setAttribute("aria-keyshortcuts", "Alt+Enter");
    e.addEventListener("keydown", (ev) => {
      if (ev.altKey && ev.key === "Enter") {
        ev.preventDefault();
        if (S.graphMode !== "architecture") {
          openInArchitecture(id, true);
        } else {
          openImplementation(key);
        }
      }
    });
  }
  if (S.publications[id]) {
    e.addEventListener("keydown", (ev) => {
      if (ev.altKey && ev.key.toLowerCase() === "e") {
        ev.preventDefault();
        openCategory("flow", null, S.publications[id][0].publisher);
      }
    });
    e.setAttribute("aria-keyshortcuts", "Alt+E");
  }
  if (d.expandable && !d.passive && !occurrence.reference) {
    e.addEventListener("keydown", (ev) => {
      if (ev.altKey && (ev.key === "ArrowDown" || ev.key === "ArrowUp")) {
        ev.preventDefault();
        if (!!hierarchy.get(key).expanded !== (ev.key === "ArrowDown")) {
          toggleList(key);
        }
      }
    });
    e.setAttribute(
      "aria-keyshortcuts",
      [e.getAttribute("aria-keyshortcuts"), "Alt+ArrowDown Alt+ArrowUp"].filter(Boolean).join(" "),
    );
  }
  const label = d.passive ? d.name : texts.engine.knotLabel(d.name, d.type, d.output);
  e.setAttribute(
    "aria-label",
    [label, d.guards && texts.engine.guardedBy(d.guards.map(({ name }) => name))].filter(Boolean).join(" · "),
  );
  // A knot that is too small to show its path says it here.
  e.title = [label, d.title].filter(Boolean).join("\n");
  return e;
}
