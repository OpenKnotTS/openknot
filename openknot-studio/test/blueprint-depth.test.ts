import { texts } from "../src/texts/index.ts";
import { layerGap } from "../src/ui/knot-size.ts";
import { definition, openPage, skip, startBrowser } from "./fixtures/blueprint-page.ts";
import { choosePick } from "./fixtures/blueprint-picker.ts";
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";

type Definition = ReturnType<typeof definition>;
type Started = Awaited<ReturnType<typeof startBrowser>>;

/** How a dot behind the knots is made: the colour that it is filled with, and the filter that it is drawn into its sprite with. */
type Dot = { fill: string; filter: string };

/**
 * The page, with a record of every dot that is made for a knot behind the knots in front: the sprites are made on canvases that are
 * not in the page, from the canvas that the dot is filled on, and are told by the first colour that they are filled with.
 */
const recording = (started: Started): Started => ({
  ...started,
  browser: new Proxy(started.browser, {
    get: (browser, key) =>
      key === "newPage"
        ? async (...args: Parameters<typeof browser.newPage>) => {
            const page = await browser.newPage(...args);
            await page.addInitScript(() => {
              const dots: Dot[] = ((window as unknown as { dots: Dot[] }).dots = []);
              const filled = new WeakMap<HTMLCanvasElement, string>();
              const made = new WeakSet<HTMLCanvasElement>();
              const proto = CanvasRenderingContext2D.prototype;
              const fill = proto.fill as (this: CanvasRenderingContext2D, ...args: unknown[]) => void;
              proto.fill = function (this: CanvasRenderingContext2D, ...args: unknown[]) {
                if (!filled.has(this.canvas)) {
                  filled.set(this.canvas, String(this.fillStyle));
                }
                return fill.apply(this, args);
              } as typeof proto.fill;
              const drawImage = proto.drawImage as (this: CanvasRenderingContext2D, ...args: unknown[]) => void;
              proto.drawImage = function (this: CanvasRenderingContext2D, ...args: unknown[]) {
                const [source] = args;
                if (source instanceof HTMLCanvasElement && filled.has(source) && !this.canvas.isConnected) {
                  if (!made.has(this.canvas)) {
                    made.add(this.canvas);
                    dots.push({ fill: filled.get(source)!, filter: this.filter });
                  }
                }
                return drawImage.apply(this, args);
              } as typeof proto.drawImage;
            });
            return page;
          }
        : Reflect.get(browser, key).bind(browser),
  }),
});

describe(
  "The knots that are behind the knots in focus recede as blurred dots, in the colours of the theme",
  { skip },
  () => {
    let started: Started;
    before(async () => {
      started = recording(await startBrowser());
    });
    after(() => started?.browser.close());

    // Operations, each with its model and the events that it publishes: the operations are under their models, and the
    // events lie behind the operations, which are behind the models.
    const operations = Array.from(
      { length: 6 },
      (_, i) =>
        ({
          ...definition(1 + i, "operation", `op${i}`),
          models: [{ name: `Model${i}` }],
          events: [{ type: `Started${i}` }, { type: `Finished${i}` }],
        }) as unknown as Definition,
    );

    /** The dots that are made for the knots behind, and the colours of the theme that they may have. */
    async function dotsOf(t: Parameters<typeof openPage>[1], theme: "light" | "dark") {
      const { studio, page } = await openPage(started, t, { definitions: operations, theme });
      await studio.locator("#graph-view").selectOption("behavior");
      await choosePick(studio, "");
      await studio
        .locator("#headline")
        .filter({ hasText: /^Behavior$/ })
        .waitFor();
      await studio.locator("html[data-theme]").waitFor();
      await new Promise((resolve) => setTimeout(resolve, 1500));
      const frame = page.frames().find((candidate) => candidate !== page.mainFrame())!;
      return frame.evaluate((statuses) => {
        const css = getComputedStyle(document.body);
        const tokens = ["--text", "--accent", ...statuses.map((status) => `--review-${status}-line`)];
        return {
          dots: (window as unknown as { dots: Dot[] }).dots,
          colours: tokens.map((token) => css.getPropertyValue(token).trim().toLowerCase()),
        };
      }, Object.keys(texts.engine.reviewFilter));
    }

    test("the layers behind the knots in front are each one level more blurred than the one before", async (t) => {
      // The handler is below the endpoint, and in front when the endpoint is open. What it requires lies in the layer behind it,
      // and what that requires lies in the layer behind that.
      const { studio, page } = await openPage(started, t, {
        definitions: [
          definition(40, "reader", "deep"),
          definition(20, "writer", "store", [40]),
          definition(2, "command", "handler", [20]),
          definition(3, "expose", "endpoint", [2]),
        ],
        theme: "dark",
      });
      await studio.locator(".node:not(.inactive)").filter({ hasText: "endpoint" }).first().click();
      await studio
        .locator("#headline")
        .filter({ hasText: /^endpoint$/ })
        .waitFor();
      await new Promise((resolve) => setTimeout(resolve, 1500));
      const frame = page.frames().find((candidate) => candidate !== page.mainFrame())!;
      const blurs = await frame.evaluate(() =>
        [
          ...new Set(
            (window as unknown as { dots: Dot[] }).dots.map(({ filter }) => Number(/[\d.]+/.exec(filter)?.[0])),
          ),
        ]
          .filter((blur) => blur > 0)
          .sort((a, b) => a - b),
      );
      assert.ok(blurs.length >= 2, `${blurs.length} levels of blur: ${blurs}`);
      // Each level is as much more blurred than the one before as the first is blurred.
      for (const [i, blur] of blurs.entries()) {
        assert.ok(
          Math.abs(blur - blurs[0]! * (i + 1)) < 0.01,
          `the level ${i + 1} is blurred by ${blur}px, of ${blurs}`,
        );
      }
    });

    test("the knots below an open knot and the Unit of Work that scopes it are in front: they are sharp and not spread", async (t) => {
      const { studio } = await openPage(started, t, {
        definitions: [
          definition(50, "unit-of-work", "txn"),
          definition(20, "writer", "store"),
          definition(2, "command", "handler", [20, 50]),
          definition(3, "expose", "endpoint", [2]),
        ],
        theme: "dark",
      });
      const node = (name: string) => studio.locator(".node:not(.inactive)").filter({ hasText: name }).first();
      await node("endpoint").click();
      await node("handler").click();
      await studio
        .locator("#headline")
        .filter({ hasText: /^handler$/ })
        .waitFor();
      await studio.locator(".node.uow", { hasText: "txn" }).waitFor();
      await new Promise((resolve) => setTimeout(resolve, 1500));
      const { knots, laid } = await studio.locator("#canvas").evaluate(
        (canvas) =>
          JSON.parse(canvas.dataset.world || "{}") as {
            knots: Record<string, number[]>;
            laid: Record<string, number[]>;
          },
      );
      const keyOf = (pattern: RegExp) => Object.keys(knots).find((key) => pattern.test(key))!;
      const open = knots[keyOf(/^n3\/n2$/)]!,
        child = keyOf(/\/n2\/n20$/),
        scope = keyOf(/^n50$/);
      for (const key of [child, scope]) {
        assert.deepEqual(knots[key], laid[key], `${key} is not spread`);
        assert.ok(Math.abs(knots[key]![2]! - open[2]!) < layerGap / 2, `${key} is in the band of the open knot`);
        // It is a sharp knot, in front: no dot is drawn for it.
        assert.equal(await studio.locator(`.node:not(.inactive)[data-key="${key}"]`).count(), 1, `${key} is a knot`);
      }
    });

    for (const theme of ["light", "dark"] as const) {
      test(`on the ${theme} theme the dots are in the colours of the theme and are only blurred: nothing darkens them into a smudge`, async (t) => {
        const { dots, colours } = await dotsOf(t, theme);
        assert.ok(dots.length > 0, "the knots behind are drawn as dots");
        for (const { fill, filter } of dots) {
          assert.ok(
            colours.includes(fill.toLowerCase()),
            `a dot is filled with ${fill}, which is no colour of the theme`,
          );
          assert.match(filter, /^blur\([\d.]+px\)$/, "a dot is blurred, and is not otherwise filtered");
        }
      });
    }
  },
);
