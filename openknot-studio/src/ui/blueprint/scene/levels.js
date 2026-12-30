import { layerCount } from "./rule.js";

export function levelOf(key, parentLevel, parent, facing, expanded) {
  return facing.has(key) ? 0 : Math.max(1, parentLevel + Number(!expanded.has(parent)));
}

export const windowLevel = (level, marked) => (level < layerCount ? level : marked ? layerCount - 1 : null);

export function countsOf(slots) {
  const counts = Array(layerCount).fill(0);
  for (const { level } of slots.values()) {
    counts[level]++;
  }
  return counts;
}
