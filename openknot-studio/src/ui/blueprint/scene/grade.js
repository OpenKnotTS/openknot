import { maxBlur } from "./rule.js";

export const weight = (blur, band) => Math.max(0, 1 - Math.abs(blur - band));

/** Arc-length fractions at which the weight for a blur band changes slope. */
export function bands(from, to) {
  const bands = [];
  const first = Math.max(0, Math.floor(Math.min(from, to)));
  const last = Math.min(maxBlur, Math.ceil(Math.max(from, to)));
  for (let band = first; band <= last; band++) {
    if (from === to) {
      bands.push({ band });
      continue;
    }
    const stops = [0, 1];
    for (let edge = band - 1; edge <= band + 1; edge++) {
      const t = (edge - from) / (to - from);
      if (t > 0 && t < 1) {
        stops.push(t);
      }
    }
    bands.push({ band, stops: stops.sort((a, b) => a - b).map((t) => [t, weight(from + (to - from) * t, band)]) });
  }
  return bands;
}
