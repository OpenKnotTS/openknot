import { knotsOf, exposures, flow, framesOf, grid, pagerOf, resize } from "./fixtures/blueprint-frames.ts";
import type { Definition } from "./fixtures/blueprint-frames.ts";
import { declaring, definition, openPage } from "./fixtures/blueprint-page.ts";
import { choosePick } from "./fixtures/blueprint-picker.ts";
import { sceneAtRest } from "./fixtures/blueprint-scene.ts";
import { chooseKnot } from "./fixtures/blueprint-search.ts";
import { skip, startBrowser } from "./fixtures/host-page.ts";
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";

describe("The knots of one kind that are more than a page are a frame in pages", { skip }, () => {
  let started: Awaited<ReturnType<typeof startBrowser>>;
  before(async () => {
    started = await startBrowser();
  });
  after(() => started?.browser.close());

  const open = (t: Parameters<typeof openPage>[1], definitions: Definition[]) => openPage(started, t, { definitions });

  test("a frame of 12 knots has no pager, and one of 13 has 2 pages", async (t) => {
    for (const [count, pages] of [
      [12, 1],
      [13, 2],
    ] as const) {
      const opened = await open(t, exposures(count));
      await flow(opened);
      const [frame] = await framesOf(opened);
      assert.equal(frame!.label, `EXPOSURES ${count}`);
      assert.equal(frame!.pages, pages);
      assert.equal(await opened.studio.locator(".frame-pager").count(), pages > 1 ? 1 : 0);
      assert.equal((await knotsOf(opened)).length, 12);
      if (pages > 1) {
        await pagerOf(opened)
          .label.filter({ hasText: /^1 \/ 2$/ })
          .waitFor();
        await pagerOf(opened).next.click();
        await pagerOf(opened)
          .label.filter({ hasText: /^2 \/ 2$/ })
          .waitFor();
        await sceneAtRest(opened.studio);
        assert.equal((await knotsOf(opened)).length, 1);
      }
    }
  });

  test("a page is 12 knots in 3 columns and 4 rows, the last page fills row by row, and the frame is as big on every page", async (t) => {
    const opened = await open(t, exposures(40));
    await flow(opened);
    const first = (await framesOf(opened))[0]!;
    assert.equal(first.label, "EXPOSURES 40");
    assert.equal(first.pages, 4);
    assert.deepEqual(grid(await knotsOf(opened)), { columns: 3, rows: 4 });
    for (let page = 2; page <= 4; page++) {
      await pagerOf(opened).next.click();
      await pagerOf(opened)
        .label.filter({ hasText: new RegExp(`^${page} / 4$`) })
        .waitFor();
      const [frame] = await framesOf(opened);
      // The frame is where it was and as big, and says as many knots.
      assert.deepEqual([frame!.x, frame!.y, frame!.w, frame!.h], [first.x, first.y, first.w, first.h]);
      assert.equal(frame!.label, "EXPOSURES 40");
    }
    // 4 knots on the last page: 3 in the first row, 1 in the second, from the left.
    const last = await knotsOf(opened);
    assert.equal(last.length, 4);
    assert.deepEqual(grid(last), { columns: 3, rows: 2 });
    const [top, ...rest] = [...last].sort((a, b) => a.y - b.y || a.x - b.x);
    assert.ok(rest.slice(0, 2).every(({ y }) => Math.abs(y - top!.y) < 4));
    assert.ok(Math.abs(rest[2]!.x - top!.x) < 4 && rest[2]!.y > top!.y);
    await pagerOf(opened).next.waitFor();
    assert.equal(await pagerOf(opened).next.isDisabled(), true);
    await pagerOf(opened).previous.click();
    await pagerOf(opened)
      .label.filter({ hasText: /^3 \/ 4$/ })
      .waitFor();
  });

  test("the Application overview has its 106 exposures and its 33 listeners 12 at a time, each in its own frame", async (t) => {
    const listeners = Array.from({ length: 33 }, (_, i) => definition(200 + i, "listener", `on${i}`));
    const opened = await open(t, [...exposures(106), ...listeners]);
    const { studio } = opened;
    await studio.locator(".frame-pager").nth(1).waitFor();
    const frames = await framesOf(opened);
    assert.deepEqual(
      frames.map(({ label, pages, page, keys }) => [label, pages, page, keys.length]),
      [
        ["EXPOSURES 106", 9, 0, 12],
        ["LISTENERS 33", 3, 0, 12],
      ],
    );
    assert.equal(await pagerOf(opened, 0).label.innerText(), "1 / 9");
    assert.equal(await pagerOf(opened, 1).label.innerText(), "1 / 3");
    // Each frame holds 12 knots in 3 columns and 4 rows.
    const knots = await knotsOf(opened);
    for (const frame of frames) {
      const inside = knots.filter(
        ({ x, y }) => x >= frame.x && x <= frame.x + frame.w && y >= frame.y && y <= frame.y + frame.h,
      );
      assert.equal(inside.length, 12);
      assert.deepEqual(grid(inside), { columns: 3, rows: 4 });
    }

    // The pager of a frame turns that frame, and not the other.
    await pagerOf(opened, 1).next.click();
    await pagerOf(opened, 1)
      .label.filter({ hasText: /^2 \/ 3$/ })
      .waitFor();
    const turned = await framesOf(opened);
    assert.deepEqual(turned[0], frames[0]);
    assert.equal(turned[1]!.page, 1);
    assert.notDeepEqual(turned[1]!.keys, frames[1]!.keys);
    assert.equal(await pagerOf(opened, 0).label.innerText(), "1 / 9");
    assert.equal((await knotsOf(opened)).length, 24);
  });

  test("a knot that is searched on another page turns its frame to that page, and Back is to the page", async (t) => {
    const opened = await open(t, exposures(40));
    const { studio } = opened;
    await flow(opened);
    await chooseKnot(studio, "route30");
    await studio
      .locator("#headline")
      .filter({ hasText: /^route30$/ })
      .waitFor();
    await sceneAtRest(opened.studio);
    const selected = await studio.locator(".node.selected").evaluate((knot) => ({
      name: knot.querySelector(".node-name")?.textContent,
      opacity: Number(getComputedStyle(knot).opacity),
    }));
    assert.deepEqual(selected, { name: "route30", opacity: 1 });
    await studio.locator("#back").click();
    await studio
      .locator("#headline")
      .filter({ hasText: /^Flow$/ })
      .waitFor();
    await pagerOf(opened)
      .label.filter({ hasText: /^3 \/ 4$/ })
      .waitFor();
    assert.ok((await knotsOf(opened)).some(({ name }) => name === "route30"));
  });

  test("the knot that is open stays shown on its page: when the arrows are pressed, the view is read again or it is resized", async (t) => {
    const opened = await open(t, exposures(40));
    const { studio } = opened;
    await flow(opened);
    await chooseKnot(studio, "route37");
    await studio
      .locator("#headline")
      .filter({ hasText: /^route37$/ })
      .waitFor();
    const shown = async () => {
      await sceneAtRest(opened.studio);
      return studio.locator(".node.selected").evaluate((knot) => ({
        name: knot.querySelector(".node-name")?.textContent,
        opacity: Number(getComputedStyle(knot).opacity),
      }));
    };
    assert.deepEqual(await shown(), { name: "route37", opacity: 1 });
    await opened.page.keyboard.press("ArrowLeft");
    await opened.page.keyboard.press("ArrowRight");
    assert.deepEqual(await shown(), { name: "route37", opacity: 1 });
    await studio.locator("#refresh").click();
    await studio.locator('#stage[aria-busy="false"]').waitFor();
    await studio
      .locator("#headline")
      .filter({ hasText: /^route37$/ })
      .waitFor();
    assert.deepEqual(await shown(), { name: "route37", opacity: 1 });
    await resize(opened, 900);
    assert.deepEqual(await shown(), { name: "route37", opacity: 1 });
    await studio.locator("#back").click();
    await pagerOf(opened)
      .label.filter({ hasText: /^4 \/ 4$/ })
      .waitFor();
  });

  test("the arrows turn the pages of the frame that the pointer is over, and are the code's and the menu's where the user is in them", async (t) => {
    const operations = Array.from({ length: 40 }, (_, i) => definition(10 + i, "operation", `run${i}`));
    const ids = operations.map(({ id }) => id);
    const opened = await open(t, [
      declaring(definition(1, "command", "endpoint", ids), { requirements: ids }),
      ...operations,
    ]);
    const { studio, page } = opened;
    await flow(opened);
    await studio.locator(".node:not(.inactive)").filter({ hasText: "endpoint" }).first().click();
    await pagerOf(opened)
      .label.filter({ hasText: /^1 \/ 4$/ })
      .waitFor();
    // In the code the arrows move the caret and the selection.
    await studio.locator("#source-toggle").click();
    await studio.locator("#source-code .source-line").first().waitFor();
    await studio.locator("#source-pre").focus();
    await page.keyboard.press("ArrowRight");
    await pagerOf(opened)
      .label.filter({ hasText: /^1 \/ 4$/ })
      .waitFor();
    // Where the menu of a knot is open they are the menu's.
    await studio.locator(".node:not(.inactive)").filter({ hasText: "run0" }).first().click({ button: "right" });
    await studio.getByRole("menuitem").first().waitFor();
    await page.keyboard.press("ArrowRight");
    await pagerOf(opened)
      .label.filter({ hasText: /^1 \/ 4$/ })
      .waitFor();
    await page.keyboard.press("Escape");
    // On the stage they turn the pages of the frame that the pointer is over, and of no frame where it is not over one.
    await studio.locator("#headline").click();
    await page.frames()[1]!.evaluate(() => (document.activeElement as HTMLElement).blur());
    await studio.locator("#fit").hover();
    await page.keyboard.press("ArrowRight");
    await pagerOf(opened)
      .label.filter({ hasText: /^1 \/ 4$/ })
      .waitFor();
    await studio.locator(".node:not(.inactive)").filter({ hasText: "run1" }).first().hover();
    await page.keyboard.press("ArrowRight");
    await pagerOf(opened)
      .label.filter({ hasText: /^2 \/ 4$/ })
      .waitFor();
    await page.keyboard.press("ArrowLeft");
    await pagerOf(opened)
      .label.filter({ hasText: /^1 \/ 4$/ })
      .waitFor();
  });

  test("the knots around a knot that is open are in pages when they are more than 12 of a section, and the roots of the picker when they are of a kind", async (t) => {
    const commands = Array.from({ length: 40 }, (_, i) => definition(100 + i, "command", `run${i}`));
    const operations = Array.from({ length: 40 }, (_, i) => definition(10 + i, "operation", `op${i}`));
    const ids = operations.map(({ id }) => id);
    const opened = await open(t, [
      declaring(definition(1, "command", "endpoint", ids), { requirements: ids }),
      ...operations,
      ...commands,
    ]);
    const { studio } = opened;
    await flow(opened);
    await studio.locator(".node:not(.inactive)").filter({ hasText: "endpoint" }).first().click();
    await studio
      .locator("#headline")
      .filter({ hasText: /^endpoint$/ })
      .waitFor();
    const [below] = await framesOf(opened);
    assert.deepEqual([below!.label, below!.pages, below!.keys.length], ["OPERATIONS 40", 4, 12]);
    assert.equal((await knotsOf(opened)).filter(({ name }) => name.startsWith("op")).length, 12);
    await choosePick(studio, "command");
    await studio.locator("#headline").filter({ hasText: "Flow · Command" }).waitFor();
    const [roots] = await framesOf(opened);
    assert.deepEqual([roots!.label, roots!.pages, roots!.keys.length], ["COMMANDS 41", 4, 12]);
  });

  test("the Connected knots label is over the frame of the knots, and stays where it is on every page of a frame that is not full on the last", async (t) => {
    // The operations that have no model lie below the group of them in depth, which no section says, and so have the label of the knots.
    const operations = Array.from({ length: 14 }, (_, i) => definition(10 + i, "operation", `run${i}`));
    const opened = await open(t, operations);
    const { studio, page } = opened;
    await studio.locator("#graph-view").selectOption("behavior");
    await studio.locator("#headline").filter({ hasText: "Behavior · Operation" }).waitFor();
    await opened.studio.locator("#group-by-model").check();
    await studio.locator(".node:not(.inactive)").filter({ hasText: "No model" }).first().click();
    await pagerOf(opened)
      .label.filter({ hasText: /^1 \/ 2$/ })
      .waitFor();
    const label = async () => {
      await sceneAtRest(opened.studio);
      return page.frames()[1]!.evaluate(() => {
        const label = [...document.querySelectorAll<HTMLElement>(".floating-label")].find((candidate) =>
          candidate.textContent?.startsWith("Connected knots"),
        )!;
        const { left, top } = label.getBoundingClientRect();
        return { left, top };
      });
    };
    const first = await label();
    await pagerOf(opened).next.click();
    await pagerOf(opened)
      .label.filter({ hasText: /^2 \/ 2$/ })
      .waitFor();
    const second = await label();
    // The last page has 2 of its 12 cells filled, and the label does not move to what they are the middle of.
    assert.equal((await knotsOf(opened)).filter(({ name }) => name.startsWith("run")).length, 2);
    assert.ok(Math.abs(first.left - second.left) < 1, `${first.left} ${second.left}`);
    assert.ok(Math.abs(first.top - second.top) < 1, `${first.top} ${second.top}`);
  });
});
