import { VIEW_MARGIN } from "../view-margin.ts";
import { hud, stage } from "./dom.js";
import { S } from "./state.js";

/** Measure how far down the stage the HUD reaches, with the gap that the knots keep from it: the top of where they are framed. */
export function measureViewTop() {
  S.viewTop = Math.ceil(hud.getBoundingClientRect().bottom - stage.getBoundingClientRect().top) + VIEW_MARGIN.gap;
}
