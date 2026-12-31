import { VIEW_MARGIN } from "../view-margin.ts";
import { hud, stage } from "./dom.js";
import { S } from "./state.js";

/**
 * Measure how far down the stage the HUD reaches, with the gap that the knots keep from it: the top of where they are framed.
 * It is the middle of the stage when the HUD reaches farther: what lies below it has the other half, and is over the HUD.
 */
export function measureViewTop() {
  const { top, height } = stage.getBoundingClientRect();
  S.viewTop = Math.min(Math.ceil(hud.getBoundingClientRect().bottom - top) + VIEW_MARGIN.gap, Math.floor(height / 2));
}
