import { reviewStatuses } from "./review-status.js";
import { S } from "./state.js";

/** The name of the colour that a review status is drawn in, which every theme gives (see styles/theme.css). */
export const statusColor = (status) => `review-${status}-line`;

/** The colours of the theme that the canvas draws with, read from the page by `readColors`. */
export const colors = Object.fromEntries(
  ["accent", "muted", "text", ...reviewStatuses.map(statusColor)].map((name) => [name, ""]),
);

export function readColors() {
  const s = getComputedStyle(document.body);
  for (const k of Object.keys(colors)) {
    colors[k] = s.getPropertyValue("--" + k).trim();
  }
  S.sprites.clear();
}
