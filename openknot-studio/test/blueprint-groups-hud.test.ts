import { knotBox, knotScale } from "../src/ui/knot-size.ts";
import {
  knotsOf,
  composition,
  exposures,
  flow,
  framesOf,
  pagerOf,
  resize,
  withListeners,
} from "./fixtures/blueprint-frames.ts";
import type { Definition, Opened } from "./fixtures/blueprint-frames.ts";
import { definition, openPage } from "./fixtures/blueprint-page.ts";
import { sceneAtRest } from "./fixtures/blueprint-scene.ts";
import { skip, startBrowser } from "./fixtures/host-page.ts";
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";

describe(
  "The knots of one kind that are more than a page are a frame in pages: below the HUD, and the zoom",
  { skip },
  () => {
    let started: Awaited<ReturnType<typeof startBrowser>>;
    before(async () => {
      started = await startBrowser();
    });
    after(() => started?.browser.close());

    const open = (t: Parameters<typeof openPage>[1], definitions: Definition[]) =>
      openPage(started, t, { definitions });

    test("the knots are below the HUD, at the inline size of the frame and at 900, in every view that has frames in pages", async (t) => {
      const listeners = Array.from({ length: 33 }, (_, i) => definition(200 + i, "listener", `on${i}`));
      const members = Array.from({ length: 14 }, (_, i) =>
        definition(i + 1, "expose", `route${String(i).padStart(2, "0")}`),
      );
      const views: [string, Definition[], (opened: Opened) => Promise<void>][] = [
        ["the Application overview", [...exposures(106), ...listeners], async () => {}],
        ["Flow", withListeners(40), flow],
        [
          "an opened composition",
          [
            ...members,
            composition(
              30,
              "routes",
              "expose",
              members.map(({ id }) => id),
            ),
          ],
          async (opened) => {
            await flow(opened);
            await opened.studio.locator(".node:not(.inactive)").filter({ hasText: "routes" }).click();
            await opened.studio
              .locator("#headline")
              .filter({ hasText: /^routes$/ })
              .waitFor();
          },
        ],
      ];
      for (const [name, definitions, show] of views) {
        const opened = await open(t, definitions);
        await show(opened);
        for (const height of [600, 900]) {
          await resize(opened, height);
          await sceneAtRest(opened.studio);
          for (let turned = 0; turned < 2; turned++) {
            const where = `${name}, ${height}px, ${turned ? "turned" : "page 1"}`;
            const hud = await opened.page
              .frames()[1]!
              .evaluate(
                () =>
                  document.getElementById("hud")!.getBoundingClientRect().bottom -
                  document.getElementById("canvas")!.getBoundingClientRect().top,
              );
            const knots = await knotsOf(opened);
            assert.ok(knots.length >= 1, `${where}: no knot`);
            assert.deepEqual(
              knots.filter(({ y }) => y < hud - 1).map(({ name }) => name),
              [],
              `${where}: the HUD ends at ${hud}px`,
            );
            const frames = await framesOf(opened);
            assert.deepEqual(
              frames.filter(({ y }) => y < hud - 1).map(({ label }) => label),
              [],
              `${where}: the frames are below the HUD`,
            );
            if ((await opened.studio.locator(".frame-pager").count()) === 0) {
              break;
            }
            // The first frame is turned to its next page, and back to its first.
            await (turned ? pagerOf(opened, 0).previous : pagerOf(opened, 0).next).click();
            await sceneAtRest(opened.studio);
          }
        }
      }
    });

    test("the knots are where Fit puts them after the pages are turned", async (t) => {
      const opened = await open(t, exposures(40));
      const { studio } = opened;
      await flow(opened);
      await pagerOf(opened).next.waitFor();
      const highest = async () => {
        await sceneAtRest(opened.studio);
        return (await knotsOf(opened)).reduce((top, { y }) => Math.min(top, y), Infinity);
      };
      while (await pagerOf(opened).next.isEnabled()) {
        await pagerOf(opened).next.click();
      }
      const turned = await highest();
      await studio.locator("#fit").click();
      const fitted = await highest();
      assert.ok(Math.abs(turned - fitted) <= 2, `the highest knot is at ${turned}px, and at ${fitted}px after Fit`);
    });

    test("the knots of a page do not overlap and are drawn whole, and the page that is turned to fades in", async (t) => {
      const opened = await openPage(started, t, { definitions: exposures(60), motion: true });
      const { studio } = opened;
      await flow(opened);
      await pagerOf(opened).next.waitFor();
      await sceneAtRest(opened.studio);
      const boxes = () =>
        studio.locator("#canvas").evaluate(() =>
          [...document.querySelectorAll<HTMLElement>(".node")]
            .filter((knot) => Number(getComputedStyle(knot).opacity) > 0.05)
            .map((knot) => {
              const { left, top, right, bottom } = knot.getBoundingClientRect();
              return {
                name: knot.querySelector(".node-name")?.textContent ?? "",
                left,
                top,
                right,
                bottom,
                contentBottom: Math.max(...[...knot.children].map((row) => row.getBoundingClientRect().bottom)),
              };
            }),
        );
      const shown = await boxes();
      assert.equal(shown.length, 12);
      const overlapping = shown.flatMap((a, i) =>
        shown
          .slice(i + 1)
          .filter((b) => a.left < b.right - 1 && b.left < a.right - 1 && a.top < b.bottom - 1 && b.top < a.bottom - 1)
          .map((b) => [a.name, b.name]),
      );
      assert.deepEqual(overlapping, []);
      assert.ok(shown.every(({ bottom, contentBottom }) => bottom >= contentBottom));

      await pagerOf(opened).next.click();
      await studio.locator("#nodes.moving").waitFor({ state: "attached" });
      assert.ok((await boxes()).length > 0);
      await sceneAtRest(studio);
    });

    test("the knots are framed below the HUD as it is: when a knot is opened, and when what the HUD says grows after they were framed", async (t) => {
      const commands = Array.from({ length: 8 }, (_, i) => definition(10 + i, "command", `run${i}`));
      const opened = await openPage(started, t, {
        definitions: [
          definition(
            1,
            "expose",
            "endpoint",
            commands.map(({ id }) => id),
          ),
          ...commands,
        ],
      });
      const { studio, state } = opened;
      await flow(opened);
      /** How far down the HUD reaches, and the knots that are shown above where it ends, once the scene is at rest. */
      const hudAndKnots = async () => {
        await sceneAtRest(opened.studio);
        return opened.page.frames()[1]!.evaluate(() => {
          const bottom = document.getElementById("hud")!.getBoundingClientRect().bottom;
          const knots = [...document.querySelectorAll<HTMLElement>(".node")]
            .filter((knot) => Number(getComputedStyle(knot).opacity) > 0.05)
            .map((knot) => ({
              name: knot.querySelector(".node-name")?.textContent,
              top: knot.getBoundingClientRect().top,
            }));
          return {
            bottom,
            shown: knots.length,
            above: knots.filter(({ top }) => top < bottom).map(({ name }) => name),
          };
        });
      };
      const clear = async (when: string) => {
        const found = await hudAndKnots();
        assert.ok(found.shown >= 1, `${when}: ${found.shown} knots`);
        assert.deepEqual(found.above, [], `${when}: the HUD ends at ${found.bottom}px`);
        return found.bottom;
      };
      await clear("the view");

      // Opening a knot changes what the HUD says, and the knots are framed below it as it is then.
      await studio.locator(".node:not(.inactive)").filter({ hasText: "endpoint" }).first().click();
      await studio
        .locator("#headline")
        .filter({ hasText: /^endpoint$/ })
        .waitFor();
      await clear("the knot open");
      await studio.locator("#fit").click();
      const before = await clear("after Fit");

      // A graph that cannot be read tells so in the HUD, in more lines than it had, after the knots were framed.
      state.definitions = null as never;
      await studio.locator("#refresh").click();
      await studio.locator("#notice").filter({ hasText: "showing the last successful graph" }).waitFor();
      const after = await clear("the notice");
      assert.ok(after > before, `the HUD grew from ${before}px to ${after}px`);
      await studio.locator("#fit").click();
      assert.equal(await clear("after Fit with the notice"), after);

      // And a knot that is opened and left with it there is framed below it too.
      await studio.locator("#back").click();
      await studio
        .locator("#headline")
        .filter({ hasText: /^Flow$/ })
        .waitFor();
      await clear("the view with the notice");
      await studio.locator(".node:not(.inactive)").filter({ hasText: "endpoint" }).first().click();
      await studio
        .locator("#headline")
        .filter({ hasText: /^endpoint$/ })
        .waitFor();
      await clear("the knot open with the notice");
    });

    /** The open knot with the commands that it requires, and how far down the HUD reaches. */
    const endpoint = () => {
      const commands = Array.from({ length: 8 }, (_, i) => definition(10 + i, "command", `run${i}`));
      return [
        definition(
          1,
          "expose",
          "endpoint",
          commands.map(({ id }) => id),
        ),
        ...commands,
      ];
    };
    const zoom = ({ studio }: Opened) => studio.locator("#zoom").innerText();
    const settledZoom = async (opened: Opened) => {
      await sceneAtRest(opened.studio);
      return zoom(opened);
    };

    test("the knot that is open beside its code is framed below the HUD when the HUD grows, and Fit leaves it there", async (t) => {
      const opened = await openPage(started, t, { definitions: endpoint() });
      const { studio, state } = opened;
      await flow(opened);
      await studio.locator(".node:not(.inactive)").filter({ hasText: "endpoint" }).first().click();
      await studio
        .locator("#headline")
        .filter({ hasText: /^endpoint$/ })
        .waitFor();
      await studio.locator("#source-toggle").click();
      await studio.locator("#source-code .source-line").first().waitFor();
      const open = async () => {
        await sceneAtRest(opened.studio);
        return opened.page.frames()[1]!.evaluate(() => ({
          hud: document.getElementById("hud")!.getBoundingClientRect().bottom,
          knot: document.querySelector(".node.selected")!.getBoundingClientRect().top,
        }));
      };
      let found = await open();
      assert.ok(found.knot >= found.hud, `before: the knot is at ${found.knot}px, the HUD ends at ${found.hud}px`);
      const before = found.hud;
      state.definitions = null as never;
      await studio.locator("#refresh").click();
      await studio.locator("#notice").filter({ hasText: "showing the last successful graph" }).waitFor();
      found = await open();
      assert.ok(found.hud > before, `the HUD grew from ${before}px to ${found.hud}px`);
      assert.ok(found.knot >= found.hud, `the knot is at ${found.knot}px, the HUD ends at ${found.hud}px`);
      await studio.locator("#fit").click();
      found = await open();
      assert.ok(found.knot >= found.hud, `after Fit: the knot is at ${found.knot}px, the HUD ends at ${found.hud}px`);
    });

    test("the zoom that the user has set is kept when only the HUD changes height", async (t) => {
      const opened = await openPage(started, t, { definitions: endpoint() });
      const { studio, state } = opened;
      for (let i = 0; i < 3; i++) {
        await studio.locator("#plus").click();
      }
      assert.equal(await settledZoom(opened), "147%");

      // A notice grows the HUD, and the zoom is what it was.
      state.definitions = null as never;
      await studio.locator("#refresh").click();
      await studio.locator("#notice").filter({ hasText: "showing the last successful graph" }).waitFor();
      assert.equal(await settledZoom(opened), "147%");
    });

    test("a zoom that is made while the camera is moving to a knot ends where the user put the camera", async (t) => {
      const open = async (zooms: number) => {
        const opened = await openPage(started, t, { definitions: endpoint(), motion: true });
        await flow(opened);
        await opened.studio.locator(".node:not(.inactive)").filter({ hasText: "endpoint" }).first().click();
        // The camera is moving to the knot that was opened when the zoom is made.
        for (let i = 0; i < zooms; i++) {
          await opened.studio.locator("#plus").click();
        }
        return parseInt(await settledZoom(opened));
      };
      const still = await open(0);
      assert.ok((await open(3)) > still);
    });

    test("the zoom that the user has set is kept when the notice of a failed Refresh crosses a quarter of the aspect of the view", async (t) => {
      const opened = await openPage(started, t, { definitions: endpoint() });
      const { studio, state } = opened;
      await resize(opened, 720);
      for (let i = 0; i < 3; i++) {
        await studio.locator("#plus").click();
      }
      assert.equal(await settledZoom(opened), "147%");
      state.definitions = null as never;
      await studio.locator("#refresh").click();
      await studio.locator("#notice").filter({ hasText: "showing the last successful graph" }).waitFor();
      assert.equal(await settledZoom(opened), "147%");
    });

    test("the zoom that the user has set in the Application is as it was when another view is left", async (t) => {
      const opened = await openPage(started, t, { definitions: endpoint() });
      const { studio } = opened;
      for (let i = 0; i < 3; i++) {
        await studio.locator("#plus").click();
      }
      assert.equal(await settledZoom(opened), "147%");
      await flow(opened);
      // The HUD is another height in the other view when the user comes back to the Application.
      opened.state.definitions = null as never;
      await studio.locator("#refresh").click();
      await studio.locator("#notice").filter({ hasText: "showing the last successful graph" }).waitFor();
      await studio.locator("#graph-view").selectOption("application");
      await studio
        .locator("#headline")
        .filter({ hasText: /^flow$/ })
        .waitFor();
      assert.equal(await settledZoom(opened), "147%");
    });
  },
);

describe(
  "The camera: the wheel zooms towards the pointer, a drag moves it across, Fit fits, and Back returns",
  { skip },
  () => {
    let started: Awaited<ReturnType<typeof startBrowser>>;
    before(async () => {
      started = await startBrowser();
    });
    after(() => started?.browser.close());

    /** The page of six exposures in the Application, at rest. */
    const opened = async (t: Parameters<typeof openPage>[1]) => {
      const shown = await openPage(started, t, { definitions: exposures(6) });
      await shown.studio.locator(".node:not(.inactive)").first().waitFor();
      await sceneAtRest(shown.studio);
      return shown;
    };
    /** Where the knots are on the page, by their names, once the camera is at rest. */
    const placed = async (shown: Opened) => {
      await sceneAtRest(shown.studio);
      return new Map((await knotsOf(shown)).map((knot) => [knot.name, knot]));
    };
    /** Where a knot is on the page, in the coordinates of the page that the pointer is moved in. */
    const onPage = async ({ studio }: Opened, name: string) =>
      (await studio
        .locator(".node:not(.inactive)")
        .filter({ has: studio.locator(".node-name", { hasText: new RegExp(`^${name}$`) }) })
        .boundingBox())!;
    const near = (a: number, b: number, within: number) => Math.abs(a - b) <= within;
    /** Drag the stage from `from`, a point of the page where there is no knot, by `dx` and `dy`. */
    const drag = async ({ page }: Opened, from: { x: number; y: number }, dx: number, dy: number) => {
      await page.mouse.move(from.x, from.y);
      await page.mouse.down();
      await page.mouse.move(from.x + dx, from.y + dy, { steps: 12 });
      await page.mouse.up();
    };
    /** The bottom left of the stage, where there is no knot when the knots are fitted. */
    const corner = async ({ studio }: Opened) => {
      const stage = (await studio.locator("#stage").boundingBox())!;
      return { x: stage.x + 24, y: stage.y + stage.height - 24 };
    };

    test("the wheel over a knot brings it nearer, and it stays under the pointer", async (t) => {
      const shown = await opened(t);
      const before = await onPage(shown, "route00");
      const pointer = { x: before.x + before.width / 2, y: before.y + before.height / 2 };
      await shown.page.mouse.move(pointer.x, pointer.y);
      for (let i = 0; i < 4; i++) {
        await shown.page.mouse.wheel(0, -240);
      }
      await sceneAtRest(shown.studio);
      const after = await onPage(shown, "route00");
      assert.ok(after.width > before.width * 1.2, `the knot is bigger: ${before.width} and then ${after.width}`);
      assert.ok(
        pointer.x >= after.x &&
          pointer.x <= after.x + after.width &&
          pointer.y >= after.y &&
          pointer.y <= after.y + after.height,
        "the knot is under the pointer",
      );
    });

    test("a drag moves what is shown with the pointer, and does not turn it", async (t) => {
      const shown = await opened(t);
      const before = await placed(shown);
      const dx = 120;
      await drag(shown, await corner(shown), dx, 0);
      const after = await placed(shown);
      for (const [name, knot] of before) {
        const moved = after.get(name)!;
        // A knot moves as far as the pointer does, or a little further when it lies nearer than the plane that the camera looks at.
        assert.ok(moved.x - knot.x >= dx * 0.9 && moved.x - knot.x <= dx * 1.2, `${name} follows the pointer`);
        assert.ok(near(moved.y, knot.y, 1.5) && near(moved.w, knot.w, 1.5), `${name} is not turned`);
      }
    });

    test("zoom reaches the maximum knot scale", async (t) => {
      const shown = await opened(t);
      const knot = await onPage(shown, "route02");
      await shown.page.mouse.move(knot.x + knot.width / 2, knot.y + knot.height / 2);
      for (let i = 0; i < 24; i++) {
        await shown.page.mouse.wheel(0, -240);
      }
      await sceneAtRest(shown.studio);
      const { width } = await onPage(shown, "route02");
      assert.ok(near(width, knotBox(false).width * knotScale.max, 1), `maximum width was ${width}px`);
    });

    test("near enough that a knot is off the stage, a drag brings it into view, and does not turn the camera", async (t) => {
      const shown = await opened(t);
      const first = await onPage(shown, "route00");
      await shown.page.mouse.move(first.x + first.width / 2, first.y + first.height / 2);
      for (let i = 0; i < 8; i++) {
        await shown.page.mouse.wheel(0, -240);
      }
      const zoomed = await placed(shown);
      const stage = (await shown.studio.locator("#stage").boundingBox())!;
      const canvas = (await shown.studio.locator("#canvas").boundingBox())!;
      // A knot is off the stage when the stage does not show the whole of it.
      const outside = ({ x, y, w, h }: { x: number; y: number; w: number; h: number }) =>
        x < 0 || y < 0 || x + w > stage.width || y + h > stage.height;
      const off = [...zoomed].find(([, knot]) => outside(knot));
      assert.ok(off, `a knot is off the stage: ${JSON.stringify([...zoomed.values()])} in ${JSON.stringify(stage)}`);
      const [name, knot] = off;
      // The drag starts where there is no knot, and takes the knot to the middle of the stage.
      const dx = canvas.width / 2 - (knot.x + knot.w / 2),
        dy = canvas.height / 2 - (knot.y + knot.h / 2);
      const from = await shown.studio.locator("#stage").evaluate(
        (element, move) => {
          const box = element.getBoundingClientRect();
          for (let y = box.bottom - 24; y > box.top + 24; y -= 16) {
            for (let x = box.left + 24; x < box.right - 24; x += 16) {
              const at = document.elementFromPoint(x, y);
              const end = { x: x + move.dx, y: y + move.dy };
              if (
                at &&
                element.contains(at) &&
                !at.closest(".node, .frame-pager") &&
                end.x > 0 &&
                end.x < innerWidth &&
                end.y > 0 &&
                end.y < innerHeight
              ) {
                return { x: x - box.left, y: y - box.top };
              }
            }
          }
          return null;
        },
        { dx, dy },
      );
      assert.ok(from, "the stage has a place where there is no knot");
      await drag(shown, { x: stage.x + from.x, y: stage.y + from.y }, dx, dy);
      const moved = await placed(shown);
      const seen = moved.get(name)!;
      assert.ok(!outside(seen), `${name} is on the stage`);
      for (const [other, before] of zoomed) {
        const after = moved.get(other)!;
        assert.ok(Math.abs(after.w - before.w) <= 1.5, `${other} is as near as it was: the camera is not turned`);
      }
    });

    test("Fit takes the camera back to what fits, after a zoom and a move", async (t) => {
      const shown = await opened(t);
      const fitted = await placed(shown);
      const box = await onPage(shown, "route00");
      await shown.page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
      await shown.page.mouse.wheel(0, -480);
      await drag(shown, await corner(shown), 90, 40);
      await shown.studio.locator("#fit").click();
      const again = await placed(shown);
      for (const [name, knot] of fitted) {
        const back = again.get(name)!;
        assert.ok(
          near(back.x, knot.x, 1) && near(back.y, knot.y, 1) && near(back.w, knot.w, 1),
          `${name} is where Fit puts it`,
        );
      }
      assert.equal(await shown.studio.locator("#zoom").innerText(), "100%");
    });

    test("after a move, a knot that is opened and closed with Back leaves the camera as it was", async (t) => {
      const shown = await opened(t);
      await drag(shown, await corner(shown), 100, -30);
      const moved = await placed(shown);
      await shown.studio
        .locator(".node:not(.inactive)")
        .filter({ has: shown.studio.locator(".node-name", { hasText: /^route02$/ }) })
        .click();
      await shown.studio
        .locator("#headline")
        .filter({ hasText: /^route02$/ })
        .waitFor();
      await sceneAtRest(shown.studio);
      await shown.studio.locator("#back").click();
      const returned = await placed(shown);
      for (const [name, knot] of moved) {
        const back = returned.get(name)!;
        assert.ok(near(back.x, knot.x, 1) && near(back.y, knot.y, 1), `${name} is where the move left it`);
      }
    });

    test("Back restores the panned frame after opening and orbiting a knot", async (t) => {
      const shown = await openPage(started, t, { definitions: withListeners(106) });
      await flow(shown);
      const { studio, page } = shown;
      const frame = (await framesOf(shown)).find(({ pages }) => pages > 1)!;
      assert.ok(frame);
      const canvas = (await studio.locator("#canvas").boundingBox())!;
      await page.mouse.click(canvas.x + frame.x + 5, canvas.y + frame.y + frame.h / 2);
      await studio.locator(".frame-pager.focused").waitFor();
      await sceneAtRest(studio);
      const before = await placed(shown);
      await drag(shown, await corner(shown), 45, -20);
      const moved = await placed(shown);
      assert.notDeepEqual(moved, before);
      const zoom = await studio.locator("#zoom").innerText();
      await studio.locator(".node:not(.inactive)").first().click();
      await studio.locator(".node.selected").waitFor();
      await sceneAtRest(studio);
      await page.keyboard.down("Shift");
      await drag(shown, await corner(shown), 90, 45);
      await page.keyboard.up("Shift");
      await studio.locator("#back").click();
      const returned = await placed(shown);
      assert.equal(await studio.locator(".frame-pager.focused").count(), 1);
      assert.equal(await studio.locator("#zoom").innerText(), zoom);
      assert.deepEqual([...returned.keys()].sort(), [...moved.keys()].sort());
      for (const [name, knot] of moved) {
        const back = returned.get(name)!;
        assert.ok(
          near(back.x, knot.x, 1) && near(back.y, knot.y, 1) && near(back.w, knot.w, 1),
          `${name} is where the move left it`,
        );
      }
    });
  },
);
