import { texts } from "../../texts/index.ts";
import { arrow } from "./html.js";
import { hierarchy } from "./model.js";
import { goHistory, resetOverview } from "./navigation.js";
import { focusedBlock } from "./scene/index.js";
import { S } from "./state.js";

export function updateHUD() {
  document.getElementById("leaf-info").textContent = texts.engine.leafInfo;
  const cr = document.getElementById("crumbs");
  cr.replaceChildren();
  const lens = S.graphMode === "architecture" ? null : S.graphLayouts[S.graphMode];
  const d = S.current.id ? S.N[S.current.id] : null;
  const open = hierarchy.get(S.current.key);
  const title = lens?.title ?? S.target.name;
  const root = lens?.title ?? S.target.kind;
  function crumb(text, go) {
    const button = document.createElement("button");
    button.textContent = text;
    button.addEventListener("click", go);
    if (cr.childElementCount) {
      cr.insertAdjacentHTML("beforeend", arrow);
    }
    cr.append(button);
  }
  if (d) {
    crumb(root, resetOverview);
    S.history
      .filter(({ id }) => id)
      .forEach(({ id }, index) => {
        crumb(S.N[id].name, () => goHistory(index));
      });
  } else if (root !== title) {
    cr.textContent = root;
  }
  document.getElementById("headline").textContent = d?.name ?? title;
  const description = document.getElementById("description");
  description.textContent = d ? "" : (lens ?? S.target).summary;
  description.title = d || lens ? "" : (S.target.title ?? "");
  // Back goes back a knot, and first off a frame that is focused.
  document.getElementById("back").disabled = !S.current.id && !focusedBlock();
  document
    .getElementById("leaf-info")
    .classList.toggle(
      "visible",
      !lens && !!d && !open?.children.length && !open?.members?.length && !S.bindingByUnit[S.current.id],
    );
  document.getElementById("announce").textContent = d
    ? `${d.name}, ${texts.engine.connectedUnits((open?.children.length ?? 0) + (S.bindingByUnit[S.current.id] ? 1 : 0))}`
    : title;
  S.host.selected(S.current.id);
}
