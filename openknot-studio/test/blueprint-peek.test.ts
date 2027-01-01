import { definition, openPage } from "./fixtures/blueprint-page.ts";
import { named, opens, sceneAtRest } from "./fixtures/blueprint-scene.ts";
import { skip, startBrowser } from "./fixtures/host-page.ts";
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import type { TestContext } from "node:test";

describe("A knot of the background says what it is under the pointer, with no proposal under review", { skip }, () => {
  let started: Awaited<ReturnType<typeof startBrowser>>;
  before(async () => {
    started = await startBrowser();
  });
  after(() => started?.browser.close());

  /** The endpoint is open and its handler beside it: what the handler requires is a dot behind them. */
  async function openEndpoint(t: TestContext) {
    const opened = await openPage(started, t, {
      definitions: [
        definition(20, "writer", "store"),
        definition(2, "command", "handler", [20]),
        definition(3, "expose", "endpoint", [2]),
      ],
    });
    const { studio, page } = opened;
    await named(opened, "endpoint").click();
    await opens(opened, "endpoint");
    await sceneAtRest(studio);
    const canvas = studio.locator("#canvas");
    const origin = (await canvas.boundingBox())!;
    const dots = await canvas.evaluate((el) => JSON.parse(el.dataset.dots!) as Record<string, [number, number]>);
    const key = Object.keys(dots).find((candidate) => candidate.endsWith("n20"))!;
    assert.ok(key, `the store is a dot, of ${Object.keys(dots)}`);
    const [x, y] = dots[key]!;
    const peeked = studio.locator(".node.peek");
    const move = (dx: number, dy: number) => page.mouse.move(origin.x + x + dx, origin.y + y + dy);
    return { ...opened, peeked, move };
  }

  test("the dot becomes its knot while the pointer is on it, and is a dot again after", async (t) => {
    const { studio, peeked, move } = await openEndpoint(t);
    assert.equal(await peeked.count(), 0);
    await move(0, 0);
    await studio.locator(".node.peek:not(.inactive)", { hasText: "store" }).waitFor();
    await studio.locator("#fit").hover();
    await peeked.waitFor({ state: "detached" });
    await sceneAtRest(studio);
    assert.equal(await studio.locator(".node:not(.inactive)", { hasText: "store" }).count(), 0);
  });

  test("the empty room around the dot is not the dot, though its knot would take it", async (t) => {
    const { studio, page, peeked, move } = await openEndpoint(t);
    await move(0, 0);
    await studio.locator(".node.peek:not(.inactive)").waitFor();
    const { width } = (await peeked.boundingBox())!;
    await studio.locator("#fit").hover();
    await peeked.waitFor({ state: "detached" });
    await sceneAtRest(studio);
    await move(width / 2 - 4, 0);
    await page.evaluate(() => new Promise(requestAnimationFrame));
    assert.equal(await peeked.count(), 0);
  });

  test("a click on it opens it, while it is still becoming its knot", async (t) => {
    const opened = await openEndpoint(t);
    await opened.move(0, 0);
    await opened.page.mouse.down();
    await opened.page.mouse.up();
    await opens(opened, "store");
  });
});
