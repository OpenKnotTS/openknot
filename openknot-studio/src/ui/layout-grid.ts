import type { BlueprintData } from "./blueprint-data/types.ts";
import { blockGap, knotWidth, columnPitch, frameMargin, labelRise, rowPitch } from "./knot-size.ts";

type Point = { x: number; y: number };
/** How many columns and rows a grid has. */
type Shape = { columns: number; rows: number };

/** The share that a view is wider than high, when nothing says. */
export const defaultAspect = 1.6;

/** The grid that a page of knots lies in, whatever the number of the knots that it has: 3 columns across, and 4 rows down. */
export const pageGrid: Shape = { columns: 3, rows: 4 };

/** How many knots of one kind lie together on a page: those of a kind that are more than that are in pages. */
export const PAGE_SIZE = pageGrid.columns * pageGrid.rows;

/**
 * The shapes of grids that hold `items` each, so that all of them together fill a view of the aspect that it has as much as
 * they can: the knots are as large as the view lets them be. An item is how many knots a grid is to hold, or the shape of a
 * grid that is as it is. The grids are `down` the view, one below the other, with as many columns as they can, or `across` it,
 * side by side, with as many rows as they can. Of the grids that make the knots as large, the one with fewer rows is taken.
 * `reserved` is the height that something else takes in the same view. This is where every set of knots that lies in bulk takes its
 * shape.
 */
function fitGrids(items: (number | Shape)[], aspect: number, direction: "down" | "across", reserved = 0): Shape[] {
  const counts = items.filter((item): item is number => typeof item === "number" && item > 0);
  const shapeOf = (item: number | Shape, limit: number): Shape => {
    if (typeof item !== "number") {
      return item;
    }
    const along = Math.min(limit, item),
      other = Math.ceil(item / along);
    return direction === "down" ? { columns: along, rows: other } : { columns: other, rows: along };
  };
  const present = items.filter((item) => typeof item !== "number" || item > 0);
  const extent = (shapes: Shape[]) =>
    direction === "down"
      ? {
          width: Math.max(...shapes.map(({ columns }) => columns)) * columnPitch,
          height: shapes.reduce((sum, { rows }) => sum + rows * rowPitch, 0) + (shapes.length - 1) * blockGap,
        }
      : {
          width: shapes.reduce((sum, { columns }) => sum + columns, 0) * columnPitch,
          height: Math.max(...shapes.map(({ rows }) => rows)) * rowPitch,
        };
  // How large the knots are in a view that is `aspect` wide for one high: what lies across it, or down it, fits first.
  let best = 1,
    largest = 0,
    lowest = Infinity;
  for (let limit = 1; present.length && limit <= Math.max(1, ...counts); limit++) {
    const { width, height } = extent(present.map((item) => shapeOf(item, limit)));
    const scale = Math.min(aspect / width, 1 / (height + reserved));
    if (scale > largest * (1 + 1e-9) || (scale >= largest * (1 - 1e-9) && height < lowest)) {
      best = limit;
      largest = Math.max(scale, largest);
      lowest = height;
    }
  }
  return items.map((item) => (typeof item !== "number" || item > 0 ? shapeOf(item, best) : { columns: 0, rows: 0 }));
}

/**
 * What a block of `count` knots is to the grids that it lies among: as many knots as it has, or the page grid when they are
 * in pages.
 */
const itemOf = (count: number): number | Shape => (count > PAGE_SIZE ? pageGrid : count);

/** Where the `index`th knot of a grid lies, around the middle of the grid; the knots of every page of a grid lie where those of the first lie. */
const cellOf = (index: number, { columns, rows }: Shape): Point => {
  const cell = index % (columns * rows);
  return {
    x: ((cell % columns) - (columns - 1) / 2) * columnPitch,
    y: ((rows - 1) / 2 - Math.floor(cell / columns)) * rowPitch,
  };
};

/** The items so that those of a kind are together, kinds in the order that they first appear and items in theirs. */
export function byKind<T>(items: T[], kindOf: (item: T) => string | undefined): T[] {
  return [...new Set(items.map(kindOf))].flatMap((kind) => items.filter((item) => kindOf(item) === kind));
}

/**
 * Where knots lie that are together by their kinds, around the middle of all of them: each kind is a block of its own, which
 * occupies its own rows or columns, so that one frame holds the knots of a kind and none that is another's. A block of more than a page is in
 * pages, and the knots of each page lie in the page grid where those of the first lie.
 */
export function kindPoints(kinds: (string | undefined)[], aspect: number, wrap = true): Point[] {
  const runs: number[][] = [];
  for (const [index, kind] of kinds.entries()) {
    const last = runs.at(-1);
    if (last && kinds[last[0]!] === kind) {
      last.push(index);
    } else {
      runs.push([index]);
    }
  }
  const counts = runs.map((run) => run.length);
  const shapes = fitGrids(counts.map(itemOf), aspect, "down");
  if (wrap && runs.length > 1) {
    const across = columnGrids(counts, aspect);
    const downWidth = Math.max(...shapes.map(({ columns }) => columns)) * columnPitch;
    const downHeight =
      shapes.reduce((height, shape) => height + shape.rows * rowPitch, 0) + (runs.length - 1) * blockGap;
    if (Math.max((2 * across.half) / aspect, across.height) < Math.max(downWidth / aspect, downHeight)) {
      return across.columns.flatMap(({ points }) => points);
    }
  }
  const cells: Point[] = [];
  let top = 0;
  for (const [r, run] of runs.entries()) {
    const shape = shapes[r]!;
    for (const [j, index] of run.entries()) {
      const { x, y } = cellOf(j, shape);
      cells[index] = { x, y: top + y - ((shape.rows - 1) / 2) * rowPitch };
    }
    top -= shape.rows * rowPitch + blockGap;
  }
  const middle = (top + blockGap + rowPitch) / 2;
  return cells.map(({ x, y }) => ({ x, y: y - middle }));
}

/** The sides of an open knot that knots lie at around it: the bottom has a left and a right of it, for two groups side by side. */
export type Side = "top" | "left" | "right" | "bottom" | "bottomLeft" | "bottomRight";

/**
 * Where the knots lie that an open knot says around it, around the middle of the open knot: the sections of each side, which
 * `counts` says the number of knots of, in the order that they are stacked. The knots of a section are in a grid of their own,
 * filled by rows from its top left, and the grids of a side lie one after the other, so that the frame of a section holds its
 * knots and no other: those of a side at the left or the right are stacked down it, those of the top and the bottom outward.
 * A grid at the left or the right is a column of up to 4 rows that has more columns, outward, as it has more knots, and one at
 * the top or the bottom is a row of up to 3 knots that has more rows, outward. A section that has more than a page is in
 * pages, in the page grid, as every block is. The sides lie far enough from the open knot, and from each other, that the
 * frames of their knots, which are labelled above them, are clear of all of them: the top and the bottom lie beyond the stacks
 * of the sides at the left and the right. The bottom left and the bottom right lie beyond the bottom, side by side, one at each
 * side of the middle, and are grids as those of the bottom are. For each side, the points of the knots of its sections, in the
 * order of `counts`.
 */
export function sidePoints(counts: Partial<Record<Side, number[]>>): Record<Side, Point[]> {
  const shapeOf = (side: Side, count: number): Shape => {
    if (count > PAGE_SIZE) {
      return pageGrid;
    }
    const columns =
      side === "left" || side === "right" ? Math.ceil(count / pageGrid.rows) : Math.min(pageGrid.columns, count);
    return { columns, rows: Math.ceil(count / Math.max(1, columns)) };
  };
  const stack = (side: Side) => (counts[side] ?? []).map((count) => ({ count, shape: shapeOf(side, count) }));
  /** How far the stack of a side reaches: the rows of its sections, and the gaps between them. */
  const reach = (side: Side) => {
    const sections = stack(side);
    return (
      sections.reduce((sum, { shape }) => sum + shape.rows * rowPitch, 0) + Math.max(0, sections.length - 1) * blockGap
    );
  };
  const beside = columnPitch + blockGap + 2 * frameMargin.side;
  const beyond = Math.max(rowPitch, reach("left"), reach("right")) / 2 + rowPitch / 2 + frameMargin.top;
  // The bottom left and the bottom right start where the sections of the bottom end, with the gap that blocks of knots have.
  const below = stack("bottom").length ? reach("bottom") + blockGap : 0;
  // From the middle to the edge of a grid that has `columns` columns, and what keeps the two groups of the bottom clear of each other.
  const halfWidth = (columns: number) => ((columns - 1) / 2) * columnPitch + knotWidth / 2;
  const between = blockGap / 2 + frameMargin.side;
  const points = (side: Side): Point[] => {
    let before = 0;
    return stack(side).flatMap(({ count, shape }) => {
      const start = before;
      before += shape.rows * rowPitch + blockGap;
      // Where the middle of the grid of the section is, down the side.
      const middle = reach(side) / 2 - start - (shape.rows * rowPitch) / 2;
      return Array.from({ length: count }, (_, index) => {
        const { x, y } = cellOf(index, shape);
        const out = ((shape.columns - 1) / 2) * columnPitch;
        const up = ((shape.rows - 1) / 2) * rowPitch;
        switch (side) {
          case "left":
            return { x: x - beside - out, y: middle + y };
          case "right":
            return { x: x + beside + out, y: middle + y };
          case "top":
            return { x, y: y + beyond + start + up };
          case "bottom":
            return { x, y: y - beyond - start - up };
          case "bottomLeft":
            return { x: x - between - halfWidth(shape.columns), y: y - beyond - below - start - up };
          case "bottomRight":
            return { x: x + between + halfWidth(shape.columns), y: y - beyond - below - start - up };
        }
      });
    });
  };
  return {
    top: points("top"),
    left: points("left"),
    right: points("right"),
    bottom: points("bottom"),
    bottomLeft: points("bottomLeft"),
    bottomRight: points("bottomRight"),
  };
}

/** Where the roots of a view lie, on the plane of the view, as the kinds of the roots say. */
export function rootPoints(kinds: (string | undefined)[], aspect: number, wrap?: boolean) {
  return kindPoints(kinds, aspect, wrap).map(({ x, y }) => ({ x, y: 0.25 + y, z: 0 }));
}

/**
 * Where blocks of knots lie as columns, side by side around the middle of all of them, each a grid that is as wide as its
 * knots need: `counts[i]` is how many knots the `i`th column has. A column that has many knots wraps, so that the whole has
 * the aspect of the view, and one that has more than a page is in pages. For each column, the middle of it and where its
 * knots lie from there: the columns start at one height, so that a line from above to one passes over no other. `reserved` is the height that the view has for something else.
 */
function columnGrids(counts: number[], aspect: number, reserved = 0) {
  const shapes = fitGrids(counts.map(itemOf), aspect, "across", reserved);
  const total = shapes.reduce((sum, { columns }) => sum + columns, 0);
  const tallest = Math.max(0, ...shapes.map(({ rows }) => rows));
  let before = 0;
  return {
    half: (total * columnPitch) / 2,
    height: tallest * rowPitch,
    columns: shapes.map((shape, i) => {
      const middle = (before + shape.columns / 2 - total / 2) * columnPitch;
      before += shape.columns;
      return {
        middle,
        points: Array.from({ length: counts[i]! }, (_, index) => {
          const { x, y } = cellOf(index, shape);
          return { x: x + middle, y: y + ((tallest - shape.rows) / 2) * rowPitch };
        }),
      };
    }),
  };
}

/** The column of the overview that has the Units of Work: the others have the inputs, a column for each kind. */
export const unitsColumn = 1;

/** What lies between the Units of Work and the inputs, besides the gap of two rows: the lines between them are seen there. */
const scopeGap = blockGap + frameMargin.top;

/**
 * The overview: the Units of Work in a row, and below them the columns of the inputs, side by side, as the inputs of a Unit of Work
 * lie below it when it is open, so that no line between the two passes over a column. For each column the knots with where they are,
 * the middle of the column, and the height of its top, where its label lies above; and how far from the middle the plugs lie, on
 * either side of the columns. The knots of a column that is in pages lie on one plane.
 */
export function overviewLayout(columns: string[][], aspect: number) {
  const counts = columns.map((ids) => ids.length);
  const units = counts[unitsColumn]!;
  const inputs = columnGrids(
    counts.map((count, column) => (column === unitsColumn ? 0 : count)),
    aspect,
    units ? rowPitch + scopeGap : 0,
  );
  // The Units of Work are in one row while it is no wider than the inputs, or than a page.
  const across = Math.max(pageGrid.columns, Math.round((2 * inputs.half) / columnPitch));
  const row: Shape =
    units > PAGE_SIZE
      ? pageGrid
      : { columns: Math.min(across, units), rows: Math.ceil(units / Math.min(across, units || 1)) };
  const height = units ? row.rows * rowPitch + scopeGap : 0;
  const grids = inputs.columns.map(({ middle, points }, column) =>
    column === unitsColumn
      ? {
          middle: 0,
          points: columns[column]!.map((_, index) => {
            const { x, y } = cellOf(index, row);
            return { x, y: y + (inputs.height + scopeGap) / 2 };
          }),
        }
      : { middle, points: points.map(({ x, y }) => ({ x, y: y - height / 2 })) },
  );
  return {
    sides: Math.max(inputs.half, (row.columns * columnPitch) / 2) + columnPitch,
    columns: columns.map((ids, column) => {
      const { middle, points } = grids[column]!;
      const paged = ids.length > PAGE_SIZE;
      return {
        middle,
        top: Math.max(...points.map(({ y }) => y)),
        nodes: ids.map((id, i) => ({
          id,
          p: { ...points[i]!, z: column === unitsColumn ? 0.5 : paged ? 1 : [1.3, 0.2, 1.5, 1][i % 4]! },
        })),
      };
    }),
  };
}

/** Where the plugs of a bay lie, from the first down, and the label above them. */
const bay = { top: 2.65, pitch: 2.65, label: 4.45 };

/**
 * Where all that the overview has lies: the knots of its columns, the plugs, which wait in bays beside them in the plane of the view,
 * the input plugs on the left and the output plugs on the right, and the labels of both. That the plugs are behind is the layer that
 * the scene gives what the view does not face.
 */
export function placeOverview(
  { columns, labels }: Pick<BlueprintData["rootLayout"], "columns" | "labels">,
  infrastructure: BlueprintData["infrastructure"],
  aspect: number,
) {
  const layout = overviewLayout(columns, aspect);
  const across = { input: -layout.sides, output: layout.sides };
  const plugs = (["input", "output"] as const).flatMap((side) =>
    Object.keys(infrastructure)
      .filter((id) => infrastructure[id]!.side === side)
      .map((id, i) => ({ id, p: { x: across[side], y: bay.top - i * bay.pitch, z: 0 } })),
  );
  const labelAt = (column: number) => {
    const { middle, top, nodes } = layout.columns[column]!;
    return { x: middle, y: top + labelRise, z: nodes[0]!.p.z };
  };
  return {
    nodes: [...layout.columns.flatMap(({ nodes }) => nodes), ...plugs],
    labels: labels.map((label) => ({
      ...label,
      p: label.side ? { x: across[label.side], y: bay.label, z: 0 } : labelAt(label.column),
    })),
  };
}
