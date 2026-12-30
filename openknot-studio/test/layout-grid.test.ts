import { knotBox, columnPitch, maxDetailRows, rowPitch, tallestBox, unitOfWorkBox } from "../src/ui/knot-size.ts";
import { PAGE_SIZE, kindPoints, overviewLayout, pageGrid, rootPoints, sidePoints } from "../src/ui/layout-grid.ts";
import assert from "node:assert/strict";
import { test } from "node:test";

const kinds = (count: number, kind = "k") => Array.from({ length: count }, () => kind);
const distinct = (values: number[]) => new Set(values.map((value) => value.toFixed(6))).size;
/** The columns and rows of the grid that `count` knots of one kind lie in for a view of `aspect`, from where the knots lie. */
const gridOf = (count: number, aspect: number) => {
  const cells = kindPoints(kinds(count), aspect);
  const columns = distinct(cells.map(({ x }) => x));
  return { columns, rows: Math.ceil(count / columns) };
};
/** How large the knots are in a view `aspect` wide for one high, for a grid: what lies across it or down it fits first. */
const scaleOf = ({ columns, rows }: { columns: number; rows: number }, aspect: number) =>
  Math.min(aspect / (columns * columnPitch), 1 / (rows * rowPitch));

// The blocks that are not in pages: those of a page or fewer.
const counts = [5, 8, PAGE_SIZE];
const aspects = Array.from({ length: 51 }, (_, i) => 0.5 + i * 0.05);

test("a page is 12 knots, in 3 columns and 4 rows", () => {
  assert.deepEqual(pageGrid, { columns: 3, rows: 4 });
  assert.equal(PAGE_SIZE, 12);
});

test("the grid is the one that makes the knots as large as the view lets them be", () => {
  for (const count of counts) {
    for (const aspect of aspects) {
      const chosen = gridOf(count, aspect);
      assert.equal(chosen.columns * chosen.rows >= count, true);
      for (let columns = 1; columns <= count; columns++) {
        const other = { columns, rows: Math.ceil(count / columns) };
        assert.ok(
          scaleOf(chosen, aspect) >= scaleOf(other, aspect) * (1 - 1e-9),
          `${count} knots in a view of ${aspect.toFixed(2)}: ${chosen.columns} columns, and ${columns} are larger`,
        );
      }
    }
  }
});

test("of grids that make the knots as large, the one with fewer rows is taken", () => {
  for (const count of counts) {
    for (const aspect of aspects) {
      const chosen = gridOf(count, aspect);
      for (let columns = 1; columns <= count; columns++) {
        const other = { columns, rows: Math.ceil(count / columns) };
        if (scaleOf(other, aspect) >= scaleOf(chosen, aspect) * (1 - 1e-9)) {
          assert.ok(
            chosen.rows <= other.rows,
            `${count} knots in a view of ${aspect.toFixed(2)}: ${chosen.rows} rows, and ${other.rows} are as large`,
          );
        }
      }
    }
  }
});

test("a view that is higher does not make the knots smaller, at the width that it has", () => {
  const width = 1220;
  for (const count of counts) {
    let before = 0;
    for (let height = 300; height <= 1500; height += 5) {
      const grid = gridOf(count, width / height);
      // The knots in pixels: the view is `width` wide and `height` high.
      const size = Math.min(width / (grid.columns * columnPitch), height / (grid.rows * rowPitch));
      assert.ok(
        size >= before * (1 - 1e-9),
        `${count} knots at ${height}px: ${size.toFixed(2)} after ${before.toFixed(2)}`,
      );
      before = size;
    }
  }
});

test("more than a page of knots of a kind lie in the page grid, every page where the first is, whatever the view", () => {
  for (const count of [PAGE_SIZE + 1, 40, 106]) {
    for (const aspect of [0.6, 1.6, 2.9]) {
      const cells = kindPoints(kinds(count), aspect);
      const first = cells.slice(0, PAGE_SIZE);
      assert.equal(distinct(first.map(({ x }) => x)), pageGrid.columns);
      assert.equal(distinct(first.map(({ y }) => y)), pageGrid.rows);
      cells.forEach((cell, i) => assert.deepEqual(cell, first[i % PAGE_SIZE], `${count} knots, the knot ${i}`));
    }
  }
  // A kind of a page or fewer lies as the view says, and is not in the page grid.
  assert.notDeepEqual(kindPoints(kinds(PAGE_SIZE), 2.9), kindPoints(kinds(PAGE_SIZE), 0.6));
});

test("a wide view fits groups side by side while a narrow view stacks them in order", () => {
  const groups = [...kinds(14, "a"), ...kinds(4, "b")];
  const wide = rootPoints(groups, 3);
  const narrow = rootPoints(groups, 0.6);
  assert.ok(Math.max(...wide.slice(0, 14).map(({ x }) => x)) < Math.min(...wide.slice(14).map(({ x }) => x)));
  assert.ok(Math.min(...narrow.slice(0, 14).map(({ y }) => y)) > Math.max(...narrow.slice(14).map(({ y }) => y)));
  assert.deepEqual(wide[0], wide[12]);
  assert.deepEqual(narrow[0], narrow[12]);
});

test("the blocks of a narrow view lie one below the other, each in its own grid, and one that is in pages does not change the others", () => {
  const cells = kindPoints([...kinds(40, "a"), ...kinds(5, "b")], 0.6);
  const a = cells.slice(0, 40),
    b = cells.slice(40);
  assert.equal(distinct(a.map(({ x }) => x)), pageGrid.columns);
  // The block that follows is below the one that is in pages, all of it.
  assert.ok(Math.max(...b.map(({ y }) => y)) < Math.min(...a.map(({ y }) => y)));
});

test("the overview lays out a column of more than a page in the page grid, and the other columns as they are wide", () => {
  const ids = (prefix: string, count: number) => Array.from({ length: count }, (_, i) => `${prefix}${i}`);
  const { columns, sides } = overviewLayout([ids("i", 106), ids("u", 2), ids("l", 33)], 1.6);
  for (const column of [columns[0]!, columns[2]!]) {
    const points = column.nodes.map(({ p }) => p);
    assert.equal(distinct(points.slice(0, PAGE_SIZE).map(({ x }) => x)), pageGrid.columns);
    assert.equal(distinct(points.slice(0, PAGE_SIZE).map(({ y }) => y)), pageGrid.rows);
    points.forEach((p, i) => assert.deepEqual(p, points[i % PAGE_SIZE]));
    // The knots of a page are on one plane.
    assert.equal(distinct(points.map(({ z }) => z)), 1);
  }
  assert.ok(sides > 0);
  // The columns of the inputs lie side by side and start at one height, and the Units of Work are above all of them.
  assert.ok(columns[0]!.middle < columns[2]!.middle);
  assert.equal(columns[0]!.top, columns[2]!.top);
  assert.ok(columns[1]!.nodes.every(({ p }) => p.y >= columns[0]!.top + rowPitch));
  const wide = overviewLayout([ids("i", 5), ids("u", 2), ids("l", 5)], 1.6);
  assert.ok(wide.columns[0]!.nodes.length === 5 && wide.columns[2]!.nodes.length === 5);
});

/** The knots at the sides of an open knot, as boxes around where they lie: a knot is as wide as a column minus its gap. */
const boxes = (counts: Parameters<typeof sidePoints>[0]) => {
  const { worldWidth, worldHeight } = knotBox(false);
  return Object.values(sidePoints(counts)).flatMap((points) =>
    points.map(({ x, y }) => ({ x: x - worldWidth / 2, y: y - worldHeight / 2, w: worldWidth, h: worldHeight })),
  );
};

test("the knots that an open knot says lie at the side that says them: the top above it, the left at its left, and so on", () => {
  const at = sidePoints({ top: [1], left: [2], right: [2], bottom: [3] });

  assert.ok(at.top.every(({ y }) => y > 0));
  assert.ok(at.bottom.every(({ y }) => y < 0));
  assert.ok(at.left.every(({ x }) => x < 0));
  assert.ok(at.right.every(({ x }) => x > 0));
  // The sides are centered on the open knot.
  assert.deepEqual(at.top, [{ x: 0, y: at.top[0]!.y }]);
  assert.ok(Math.abs(at.left[0]!.y + at.left[1]!.y) < 1e-9);
  assert.ok(Math.abs(at.bottom[0]!.x + at.bottom[2]!.x) < 1e-9);
  // The first knot of a side is at its top left, and the knots are filled by rows.
  assert.ok(at.bottom[0]!.x < at.bottom[1]!.x && at.bottom[1]!.x < at.bottom[2]!.x);
  assert.ok(at.left[0]!.y > at.left[1]!.y);
});

test("a side is a column of up to 4 rows that grows outward, and the top and the bottom are rows of up to 3 that grow outward", () => {
  const { left, right, top, bottom } = sidePoints({ left: [9], right: [5], top: [7], bottom: [7] });

  assert.equal(distinct(left.map(({ y }) => y)), 3);
  assert.equal(distinct(left.map(({ x }) => x)), 3);
  assert.equal(distinct(right.map(({ x }) => x)), 2);
  assert.equal(distinct(top.map(({ x }) => x)), 3);
  assert.equal(distinct(top.map(({ y }) => y)), 3);
  assert.ok(Math.max(...left.map(({ x }) => x)) < 0 && Math.min(...right.map(({ x }) => x)) > 0);
  // The rows of the top and of the bottom are as far from the open knot as those of its sides lie.
  assert.ok(Math.min(...top.map(({ y }) => y)) > Math.max(...left.map(({ y }) => y)) + rowPitch / 2);
  assert.ok(Math.max(...bottom.map(({ y }) => y)) < Math.min(...left.map(({ y }) => y)) - rowPitch / 2);
});

test("no two knots of the sides cover each other, whatever the number that each side has", () => {
  for (const count of [1, 3, 4, 5, 8, 12, 13, 40]) {
    const all = boxes({ top: [count], left: [count], right: [count], bottom: [count] });
    // A side in pages has the knots of every page where those of the first lie: only the first page is shown.
    const first = all.filter((_, i) => i % Math.max(count, 1) < PAGE_SIZE);
    for (const [i, a] of first.entries()) {
      for (const b of first.slice(i + 1)) {
        const apart = a.x + a.w <= b.x || b.x + b.w <= a.x || a.y + a.h <= b.y || b.y + b.h <= a.y;
        assert.ok(apart, `${count}: two knots cover each other`);
      }
    }
  }
});

test("a side of more than a page is in the page grid, where its knots of every page lie where those of the first lie", () => {
  const { left } = sidePoints({ left: [PAGE_SIZE * 2 + 1] });

  assert.equal(distinct(left.slice(0, PAGE_SIZE).map(({ x }) => x)), pageGrid.columns);
  assert.equal(distinct(left.slice(0, PAGE_SIZE).map(({ y }) => y)), pageGrid.rows);
  left.forEach((p, i) => assert.deepEqual(p, left[i % PAGE_SIZE]));
});

test("the sections of one side lie one after the other, each as a grid of its own, and no knot of the side covers another", () => {
  const sections = [1, 5, 2, 13];
  const at = sidePoints({ left: sections, right: sections, top: sections, bottom: sections });
  const { worldWidth, worldHeight } = knotBox(false);
  const of = (points: { x: number; y: number }[]) => {
    let from = 0;
    return sections.map((count) => points.slice(from, (from += count)));
  };
  for (const [side, points] of Object.entries(at)) {
    const grids = of(points);
    // Those of a section are in a grid of their own, and the grids do not share a row: the next lies below, or beyond, the last.
    for (const [i, grid] of grids.entries()) {
      for (const next of grids.slice(i + 1)) {
        const rows = (p: { y: number }[]) => new Set(p.map(({ y }) => y.toFixed(6)));
        assert.ok(
          [...rows(grid)].every((y) => !rows(next).has(y)),
          `${side}: two sections share a row`,
        );
      }
    }
    // A side in pages has the knots of every page where those of the first lie: only the first page of a section is shown.
    const shown = grids.flatMap((grid) => grid.slice(0, PAGE_SIZE));
    for (const [i, a] of shown.entries()) {
      for (const b of shown.slice(i + 1)) {
        assert.ok(
          Math.abs(a.x - b.x) >= worldWidth || Math.abs(a.y - b.y) >= worldHeight,
          `${side}: two knots of the sections cover each other`,
        );
      }
    }
  }
  // The top and the bottom lie beyond the stacks of the sides at the left and the right.
  assert.ok(Math.min(...at.top.map(({ y }) => y)) > Math.max(...at.left.map(({ y }) => y)) + rowPitch / 2);
  assert.ok(Math.max(...at.bottom.map(({ y }) => y)) < Math.min(...at.right.map(({ y }) => y)) - rowPitch / 2);
});

test("the stack of a side at the left or the right is centered on the open knot, and a side of no section has no knot", () => {
  const { left } = sidePoints({ left: [1, 2, 4] });

  assert.ok(Math.abs(Math.max(...left.map(({ y }) => y)) + Math.min(...left.map(({ y }) => y))) < 1e-9);
  // The sections are in the order that they are given, from the top down.
  assert.ok(left[0]!.y > left[1]!.y && left[2]!.y > left[3]!.y && left[1]!.y > left[3]!.y);
  const none = sidePoints({});
  assert.deepEqual([none.top, none.left, none.right, none.bottom], [[], [], [], []]);
});

test("the rows of knots are as far apart as the tallest knot needs, so that Units of Work, which are taller, do not overlap", () => {
  // The tallest knot is the one that has the most rows of what it declares, or a Unit of Work, whichever is taller.
  assert.equal(tallestBox.worldHeight, Math.max(knotBox(true).worldHeight, knotBox(false, maxDetailRows).worldHeight));
  assert.ok(rowPitch > knotBox(true).worldHeight);
  // The box that a Unit of Work is drawn as, around its knot, is clear of the box of the next.
  assert.ok(rowPitch >= 2 * unitOfWorkBox.y);

  // The boxes that Units of Work are drawn as lie clear of each other, in the overview and in a view of them.
  const clear = (points: { x: number; y: number }[], label: string) => {
    for (const [i, a] of points.entries()) {
      for (const b of points.slice(i + 1)) {
        assert.ok(
          Math.abs(a.x - b.x) >= 2 * unitOfWorkBox.x || Math.abs(a.y - b.y) >= 2 * unitOfWorkBox.y,
          `${label}: two Units of Work at ${a.x},${a.y} and ${b.x},${b.y} overlap`,
        );
      }
    }
  };
  for (const count of [2, 4]) {
    const overview = overviewLayout([[], Array.from({ length: count }, (_, i) => `uow${i}`), []], 1.6);
    clear(
      overview.columns[1]!.nodes.map(({ p }) => p),
      `overview of ${count}`,
    );
    for (const aspect of [0.5, 1.6, 3]) {
      clear(rootPoints(kinds(count, "unit-of-work"), aspect), `view of ${count} at ${aspect}`);
    }
  }
});

test("the groups at the bottom left and the bottom right lie beyond the bottom, side by side, one at each side of the middle", () => {
  const counts = { bottom: [2], bottomLeft: [3], bottomRight: [1, 2] };
  const at = sidePoints(counts);

  assert.ok(at.bottomLeft.every(({ x }) => x < 0) && at.bottomRight.every(({ x }) => x > 0));
  // They are beyond the knots of the bottom, which lie in the middle, by a row.
  const lowest = Math.min(...at.bottom.map(({ y }) => y));
  assert.ok([...at.bottomLeft, ...at.bottomRight].every(({ y }) => y <= lowest - rowPitch));
  // The sections of the bottom right are stacked outward, as those of a side are.
  assert.ok(at.bottomRight[0]!.y > at.bottomRight[1]!.y);
  // No knot covers another, and the two groups are apart, whatever the number of the knots of each.
  for (const [left, right] of [
    [1, 1],
    [3, 2],
    [7, 1],
    [12, 12],
  ] as const) {
    const all = boxes({ bottom: [2], bottomLeft: [left], bottomRight: [right] });
    for (const [i, a] of all.entries()) {
      for (const b of all.slice(i + 1)) {
        const apart = a.x + a.w <= b.x || b.x + b.w <= a.x || a.y + a.h <= b.y || b.y + b.h <= a.y;
        assert.ok(apart, `${left} and ${right}: two knots cover each other`);
      }
    }
  }
});

test("a side that has no section has no knot, whichever side it is", () => {
  const none = sidePoints({});
  assert.deepEqual(Object.values(none), [[], [], [], [], [], []]);
});
