/** The roots of a view lie in a grid, four across, so that a target with many of them stays in view. */
const across = 4;
const columnSpacing = 7.6;
const rowSpacing = 3.6;

/** Where the root of a grid of `count` roots that is the `index`th lies, on the plane at depth `z`. */
export function rootPoint(index: number, count: number, z: number) {
  const columns = Math.min(across, count);
  return {
    x: ((index % columns) - (columns - 1) / 2) * columnSpacing,
    y: 0.25 + ((Math.ceil(count / columns) - 1) / 2 - Math.floor(index / columns)) * rowSpacing,
    z,
  };
}
