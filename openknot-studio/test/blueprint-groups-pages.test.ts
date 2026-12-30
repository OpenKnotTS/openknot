import {
  knotsOf,
  composition,
  exposures,
  flow,
  framesOf,
  pagerOf,
  resize,
  settle,
} from "./fixtures/blueprint-frames.ts";
import type { Definition, Opened } from "./fixtures/blueprint-frames.ts";
import { declaring, definition, openPage, skip, startBrowser } from "./fixtures/blueprint-page.ts";
import { choosePick } from "./fixtures/blueprint-picker.ts";
import { settled } from "./fixtures/blueprint-scene.ts";
import { chooseKnot } from "./fixtures/blueprint-search.ts";
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";

describe(
  "The knots of one kind that are more than a page are a frame in pages: the knots of the other pages",
  { skip },
  () => {
    let started: Awaited<ReturnType<typeof startBrowser>>;
    before(async () => {
      started = await startBrowser();
    });
    after(() => started?.browser.close());

    const open = (t: Parameters<typeof openPage>[1], definitions: Definition[]) =>
      openPage(started, t, { definitions });

    test("topics and broadcasts keep their pages when their consumers are on another page", async (t) => {
      const opened = await open(t, [
        ...Array.from({ length: 13 }, (_, i) =>
          declaring(definition(i + 1, "listener", "listener" + i), { requirements: i === 12 ? [50] : [] }),
        ),
        declaring(definition(50, "command", "publish"), {
          requirements: Array.from({ length: 21 }, (_, i) => 100 + i),
        }),
        ...Array.from({ length: 20 }, (_, i) => definition(100 + i, "topic", "topic" + i)),
        definition(120, "broadcast", "news"),
      ]);
      const check = async (start: number, count: number) => {
        const { frames, knots } = await settled(opened);
        assert.equal(frames.find((f) => f.label === "TOPICS 20")?.keys.length, count);
        assert.deepEqual(
          knots
            .filter((k) => k.name.startsWith("topic"))
            .map((k) => k.name)
            .sort(),
          Array.from({ length: count }, (_, i) => "topic" + (start + i)).sort(),
        );
        assert.ok(knots.some((k) => k.name === "news"));
      };
      await check(0, 12);
      await pagerOf(opened, 1).next.click();
      await check(12, 8);
      await pagerOf(opened, 0).next.click();
      await check(12, 8);
      await pagerOf(opened, 1).previous.click();
      await check(0, 12);
      await knot(opened, "listener12").click();
      await headline(opened, "listener12").waitFor();
      await knot(opened, "publish").click();
      await headline(opened, "publish").waitFor();
      await check(0, 12);
      await pagerOf(opened).next.click();
      await check(12, 8);
    });

    /** What is drawn behind the knots, as the sprites of those that are faded, is told of from the page itself, from now on. */
    const watchSprites = ({ page }: Opened) =>
      page.frames()[1]!.evaluate(() => {
        const canvas = document.getElementById("canvas") as HTMLCanvasElement;
        const behind = new Set<CanvasRenderingContext2D>();
        const seen = { sprites: 0 };
        const { clearRect, drawImage } = CanvasRenderingContext2D.prototype;
        CanvasRenderingContext2D.prototype.clearRect = function (
          this: CanvasRenderingContext2D,
          ...args: [number, number, number, number]
        ) {
          // The layer that has the whole stage, which is cleared before the faded knots are drawn on it.
          const expected = Math.max(1, Math.round(parseFloat(canvas.style.width) * 0.5));
          if (!this.canvas.isConnected && args[2] === expected) {
            behind.add(this);
            seen.sprites = 0;
          }
          return clearRect.apply(this, args);
        };
        CanvasRenderingContext2D.prototype.drawImage = function (this: CanvasRenderingContext2D, ...args: unknown[]) {
          if (behind.has(this) && args.length === 5 && this.globalAlpha > 0.018) {
            seen.sprites++;
          }
          return drawImage.apply(this, args as Parameters<typeof drawImage>);
        };
        Object.assign(window, { behind: seen });
      });
    /**
     * How many faded knots are drawn behind the knots, in the last time that the scene is drawn, once the frame has the height that it
     * is given and nothing moves: the count is read until it is the same twice, however long the scene takes to come to rest.
     */
    const spritesBehind = async (opened: Opened, height: number) => {
      type Seen = { behind: { sprites: number } };
      const frame = opened.page.frames()[1]!;
      await resize(opened, height);
      for (let before = -1; ;) {
        await new Promise((resolve) => setTimeout(resolve, 600));
        const now = await frame.evaluate(() => (window as unknown as Seen).behind.sprites);
        if (now === before) {
          return now;
        }
        before = now;
      }
    };
    const knot = ({ studio }: Opened, name: string) =>
      studio.locator(".node:not(.inactive)").filter({ hasText: name }).first();
    const headline = ({ studio }: Opened, text: string) =>
      studio.locator("#headline").filter({ hasText: new RegExp(`^${text}$`) });
    /** Exposures that each run a command of their own, which runs an operation of its own: the operations are what is behind. */
    const withCommands = (count: number) =>
      Array.from({ length: count }, (_, i) => [
        definition(200 + i, "operation", `op${String(i).padStart(2, "0")}`),
        declaring(definition(100 + i, "command", `run${String(i).padStart(2, "0")}`, [200 + i]), {
          requirements: [200 + i],
        }),
        declaring(definition(i + 1, "expose", `route${String(i).padStart(2, "0")}`, [100 + i]), { handler: [100 + i] }),
      ]).flat();

    test("the knots of the roots of the Application that are on other pages are not shown behind a knot that is open", async (t) => {
      const opened = await open(t, exposures(48));
      const { studio } = opened;
      await studio.locator(".frame-pager").first().waitFor();
      await settle();
      await watchSprites(opened);
      await knot(opened, "route00").click();
      await headline(opened, "route00").waitFor();
      await settle();
      const sprites = await spritesBehind(opened, 850);
      // Only the 11 other knots of the page of the open knot are behind it: the 36 that are on the other 3 pages are not.
      assert.ok(sprites <= 11, `${sprites} faded knots are drawn behind the open knot`);
    });

    test("the knots that are on other pages are not drawn behind the knots of the page that is shown", async (t) => {
      const shown: Record<string, number[]> = { overview: [], open: [] };
      for (const count of [12, 24, 48]) {
        const opened = await open(t, withCommands(count));
        await flow(opened);
        await knot(opened, "route00").waitFor();
        await watchSprites(opened);
        shown.overview!.push(await spritesBehind(opened, 850));
        await knot(opened, "route00").click();
        await headline(opened, "route00").waitFor();
        await settle();
        shown.open!.push(await spritesBehind(opened, 900));
      }
      // The knots of the other pages are not drawn: it is as if they were not there, however many pages there are.
      for (const [state, counts] of Object.entries(shown)) {
        assert.ok(counts[0]! > 0, `${state}: no knot is drawn behind the knots`);
        assert.deepEqual(counts.slice(1), [counts[1], counts[1]], `${state}: sprites at 24 and 48 exposures`);
      }
    });

    test("the knots on other pages of the overview are not drawn behind the implementation of a plug that is open", async (t) => {
      const counts: number[] = [];
      for (const count of [12, 48]) {
        const opened = await open(t, [
          ...exposures(count),
          { ...definition(500, "plug", "adapter"), references: [count] },
        ]);
        await settle();
        await watchSprites(opened);
        await chooseKnot(opened.studio, "adapter");
        await headline(opened, "adapter").waitFor();
        await settle();
        counts.push(await spritesBehind(opened, 850));
      }
      assert.ok(counts[0]! > 0, "no knot is drawn behind the implementation");
      assert.equal(counts[1], counts[0], `sprites at 12 and 48 exposures: ${counts}`);
    });

    test("the implementation of a plug shows all the knots of its ports, whichever pages of the overview they are on", async (t) => {
      /** The knots that are drawn whole, by name, in the implementation of the plug `transport`, which binds the ports of the ids. */
      const shownOf = async (ports: number[]) => {
        const opened = await open(t, [...exposures(30), definition(100, "unit", "transport", ports)]);
        await settle();
        await chooseKnot(opened.studio, "transport");
        await headline(opened, "transport").waitFor();
        await settle();
        return opened.page.frames()[1]!.evaluate(() => {
          const own = document.getElementById("canvas")!.getBoundingClientRect();
          const hud = document.getElementById("hud")!.getBoundingClientRect().bottom - own.top;
          const knots = [...document.querySelectorAll<HTMLElement>(".node:not(.inactive)")]
            .filter((el) => Number(getComputedStyle(el).opacity) > 0.9)
            .map((el) => {
              const box = el.getBoundingClientRect();
              return {
                name: el.querySelector(".node-name")?.textContent ?? "",
                inside:
                  box.left - own.left >= -1.5 &&
                  box.top - own.top >= hud - 1.5 &&
                  box.right - own.left <= own.width + 1.5 &&
                  box.bottom - own.top <= own.height + 1.5,
              };
            });
          return {
            names: knots.map(({ name }) => name).sort(),
            outside: knots.filter(({ inside }) => !inside).map(({ name }) => name),
          };
        });
      };
      // The ports `route00` and `route01` are on the first page of the column, `route00` and `route24` are on the first and the third.
      const near = await shownOf([1, 2]);
      const far = await shownOf([1, 25]);
      assert.deepEqual(near.outside, [], `near implementation knots outside viewport: ${near.outside}`);
      assert.deepEqual(far.outside, [], `far implementation knots outside viewport: ${far.outside}`);
      assert.ok(
        far.names.includes("route00") && far.names.includes("route24"),
        `the ports are not both shown: ${far.names}`,
      );
      assert.equal(
        far.names.length,
        near.names.length,
        `shown with the ports on the same page: ${near.names}, and on two: ${far.names}`,
      );
    });

    test("the knots below a knot that is open under a parent in pages are not drawn as ghosts of the parent's other pages", async (t) => {
      const shown: number[] = [];
      for (const count of [13, 24, 40]) {
        const commands = Array.from({ length: count }, (_, i) =>
          definition(10 + i, "command", `run${String(i).padStart(2, "0")}`),
        );
        const opened = await open(t, [
          definition(
            1,
            "expose",
            "endpoint",
            commands.map(({ id }) => id),
          ),
          ...commands,
        ]);
        await knot(opened, "endpoint").waitFor();
        await settle();
        await watchSprites(opened);
        await knot(opened, "endpoint").click();
        await headline(opened, "endpoint").waitFor();
        await knot(opened, "run00").click();
        await headline(opened, "run00").waitFor();
        await settle();
        shown.push(await spritesBehind(opened, 900));
      }
      // The commands on the other pages of the endpoint are not drawn, whatever their number: it is as if they were not there.
      assert.deepEqual(shown, [shown[0], shown[0], shown[0]], `sprites at 13, 24 and 40 commands`);
    });

    test("the Unit of Work that scopes the open knot is on a page that is shown, and is where it can be seen and used", async (t) => {
      const index = (i: number) => String(i).padStart(2, "0");
      const opened = await open(
        t,
        Array.from({ length: 13 }, (_, i) => [
          definition(200 + i, "unit-of-work", `uow${index(i)}`),
          definition(100 + i, "command", `cmd${index(i)}`, [200 + i]),
          definition(i + 1, "expose", `route${index(i)}`, [100 + i]),
        ]).flat(),
      );
      const { studio } = opened;
      await chooseKnot(studio, "route12");
      await headline(opened, "route12").waitFor();
      await settle();
      const scope = knot(opened, "uow12");
      await scope.waitFor();
      assert.ok(
        Number(await scope.evaluate((el) => getComputedStyle(el).opacity)) > 0.9,
        "the Unit of Work is not drawn",
      );
      // Nothing that can be used is out of sight.
      const unseen = await studio
        .locator(".node:not(.inactive)")
        .evaluateAll((els) =>
          els.filter((el) => Number(getComputedStyle(el).opacity) < 0.05).map((el) => el.textContent?.slice(0, 20)),
        );
      assert.deepEqual(unseen, []);
    });

    test("an opened composition of more than 12 members has them in pages", async (t) => {
      const members = Array.from({ length: 14 }, (_, i) =>
        definition(i + 1, "expose", `route${String(i).padStart(2, "0")}`),
      );
      const opened = await open(t, [
        ...members,
        definition(20, "expose", "alone"),
        composition(
          30,
          "routes",
          "expose",
          members.map(({ id }) => id),
        ),
      ]);
      const { studio } = opened;
      await flow(opened);
      await studio.locator(".node:not(.inactive)").filter({ hasText: "routes" }).click();
      await studio
        .locator("#headline")
        .filter({ hasText: /^routes$/ })
        .waitFor();
      const [frame] = await framesOf(opened);
      assert.deepEqual([frame!.label, frame!.pages, frame!.keys.length], ["EXPOSURES 14", 2, 12]);
      assert.equal(await pagerOf(opened).label.innerText(), "1 / 2");
      await pagerOf(opened).next.click();
      await pagerOf(opened)
        .label.filter({ hasText: /^2 \/ 2$/ })
        .waitFor();
      await settle();
      const names = (await knotsOf(opened)).map(({ name }) => name);
      assert.ok(names.includes("route12") && names.includes("route13") && !names.includes("route00"));
      await studio.locator("#back").click();
      await studio
        .locator("#headline")
        .filter({ hasText: /^Flow$/ })
        .waitFor();
    });

    test("Behavior · Error with many errors is a frame of its own, in pages, that counts all of them", async (t) => {
      const errors = Array.from({ length: 52 }, (_, i) =>
        definition(200 + i, "error", `Err${String(i).padStart(2, "0")}`),
      );
      const opened = await open(t, errors);
      const { studio } = opened;
      await studio.locator("#graph-view").selectOption("behavior");
      await choosePick(studio, "error");
      await studio.locator("#headline").filter({ hasText: "Behavior · Error" }).waitFor();
      const [frame] = await framesOf(opened);
      assert.deepEqual([frame!.label, frame!.pages, frame!.keys.length], ["ERRORS 52", 5, 12]);
      await studio.getByRole("group", { name: "ERRORS 52 · Pages" }).waitFor();
      assert.equal(await studio.locator(".floating-label", { hasText: "52" }).count(), 0);
      for (let i = 1; i < 5; i++) {
        await pagerOf(opened).next.click();
      }
      await pagerOf(opened)
        .label.filter({ hasText: /^5 \/ 5$/ })
        .waitFor();
      await settle();
      assert.deepEqual((await knotsOf(opened)).map(({ name }) => name).sort(), ["Err48", "Err49", "Err50", "Err51"]);
    });
  },
);
