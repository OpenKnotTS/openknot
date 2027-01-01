import { VIEW_MARGIN } from "../src/ui/view-margin.ts";
import { definition, openPage, skip, startBrowser } from "./fixtures/blueprint-page.ts";
import { planOf, plannedKnot } from "./fixtures/chat.ts";
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";

type Frame = { x: number; y: number; w: number; h: number; label: string };

describe("The knots below an open knot follow the size of the view", { skip }, () => {
  let started: Awaited<ReturnType<typeof startBrowser>>;
  before(async () => {
    started = await startBrowser();
  });
  after(() => started?.browser.close());

  test("Plan leaves search and graph navigation accessible at each width", async (t) => {
    const { page, studio } = await openPage(started, t, {
      definitions: [definition(1, "command", "Checkout")],
      plan: planOf([plannedKnot("CheckBalance")]),
    });
    await studio.locator("#plan-changes > summary").waitFor();
    assert.equal(await studio.locator("#back").isHidden(), true);
    assert.equal(await studio.locator("#containers-control").isHidden(), true);
    for (const width of [1120, 740, 390]) {
      await page.setViewportSize({ width, height: 720 });
      await studio.locator("#search-query").click();
      const bounds = await studio.locator("#app").evaluate((app) => {
        const rect = (selector: string) => app.querySelector(selector)!.getBoundingClientRect();
        const plan = rect("#plan-dock"),
          graph = rect("#stage");
        return {
          overlap: plan.right > graph.left && plan.top < graph.bottom,
          headerFits: rect("#settings-toggle").right <= app.clientWidth,
          changesVisible: rect("#plan-changes > summary").bottom <= plan.bottom,
        };
      });
      assert.deepEqual(bounds, { overlap: false, headerFits: true, changesVisible: true }, String(width));
    }
    await studio.getByRole("button", { name: "Navigation help" }).click();
    await studio.locator("#navigation-help").waitFor();
    await page.keyboard.press("Escape");
    await studio.locator("#navigation-help").waitFor({ state: "hidden" });
    await studio.locator('#focus-view [data-view="normal"]').click();
    await studio.locator("#review-options-toggle").click();
    await studio.locator("#review-visibility").selectOption("hide");
    await page.keyboard.press("Escape");
    await studio.locator("#review-visibility").waitFor({ state: "hidden" });
    await page.setViewportSize({ width: 1120, height: 720 });
    await studio.locator("#review-visibility").waitFor();
    assert.equal(await studio.locator("#review-visibility").inputValue(), "hide");
  });

  test("the graph is drawn again for a screen of another resolution, also when no size changes", async (t) => {
    const { page, studio } = await openPage(started, t, {
      definitions: [definition(1, "command", "Checkout")],
      // A browser that emulates a resolution does not tell the queries of it, as one does whose window goes to another screen.
      init: () => {
        const query = window.matchMedia.bind(window);
        window.matchMedia = (text) => {
          const list = query(text);
          if (text.includes("resolution")) {
            window.addEventListener("other-screen", () => list.dispatchEvent(new Event("change")), { once: true });
          }
          return list;
        };
      },
    });
    const session = await page.context().newCDPSession(page);
    const { width, height } = page.viewportSize()!;
    const stage = await studio.locator("#stage").evaluate(({ clientWidth }) => clientWidth);
    for (const deviceScaleFactor of [1.5, 1]) {
      await session.send("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor, mobile: false });
      await studio.locator("#canvas").evaluate(() => window.dispatchEvent(new Event("other-screen")));
      // What moves is drawn at no more than one dot for each pixel, until it is at rest.
      await studio.locator(`#canvas[width="${Math.round(stage * deviceScaleFactor)}"]`).waitFor({ state: "attached" });
    }
  });

  type Opened = Awaited<ReturnType<typeof openPage>>;
  const knot = ({ studio }: Opened, name: string) =>
    studio.locator(".node:not(.inactive)").filter({ hasText: name }).first();

  /** What is on the canvas: the frames, and where the camera frames the front, which the zoom and front frame say. */
  const shown = ({ studio }: Opened) =>
    studio.locator("#canvas").evaluate((canvas) => {
      const world = JSON.parse(canvas.dataset.world || "{}") as {
        front?: { x: number; y: number; z: number; d: number };
      };
      return {
        frames: JSON.parse(canvas.dataset.frames || "[]") as Frame[],
        front: world.front ?? { x: 0, y: 0, z: 0, d: 0 },
        zoom: document.getElementById("zoom")!.textContent!,
      };
    });
  /** What is shown when the knots have come to their places, which is awaited. */
  const settled = async (opened: Opened) => {
    for (let previous = ""; ;) {
      const now = JSON.stringify(await shown(opened));
      if (now === previous) {
        return JSON.parse(now) as Awaited<ReturnType<typeof shown>>;
      }
      previous = now;
      await new Promise((resolve) => setTimeout(resolve, 300));
    }
  };
  const operations = (state: Awaited<ReturnType<typeof shown>>) => {
    const frame = state.frames.find(({ label }) => label === "OPERATIONS 8");
    assert.ok(frame, `the frames are ${state.frames.map(({ label }) => label)}`);
    return frame;
  };

  /** The share that the view is wider than high, as the knots are laid out for it: the stage, below the HUD, within its margins. */
  const aspectOf = ({ studio }: Opened) =>
    studio.locator("#stage").evaluate((stage, margin) => {
      const room = stage.getBoundingClientRect(),
        top = Math.ceil(document.getElementById("hud")!.getBoundingClientRect().bottom - room.top) + margin.gap;
      return { width: room.width, height: room.height, top };
    }, VIEW_MARGIN);
  /** Set the height of the view so that its knots are laid out for `aspect`. */
  const setAspect = async (opened: Opened, aspect: number) => {
    for (let attempt = 0; attempt < 3; attempt++) {
      const { width, height, top } = await aspectOf(opened);
      const wanted = (width - 2 * VIEW_MARGIN.side) / aspect + top + VIEW_MARGIN.bottom;
      await opened.page.evaluate((delta) => {
        const frame = document.querySelector("iframe")!;
        frame.style.height = `${frame.getBoundingClientRect().height + delta}px`;
      }, wanted - height);
      await opened.page.waitForTimeout(200);
    }
    const { width, height, top } = await aspectOf(opened);
    const reached = (width - 2 * VIEW_MARGIN.side) / (height - top - VIEW_MARGIN.bottom);
    assert.ok(Math.abs(reached - aspect) < 0.03, `the view has the aspect ${reached}, not ${aspect}`);
  };

  // Eight operations that have no model, which lie below the group of them in depth, which no section says.
  const behavior = () => Array.from({ length: 8 }, (_, i) => definition(i + 1, "operation", `g${i}`));
  const open = async (opened: Opened) => {
    await opened.studio.locator("#graph-view").selectOption("behavior");
    await opened.studio.locator("#headline").filter({ hasText: "Behavior · Operation" }).waitFor();
    await opened.studio.locator("#group-by-model").check();
    await settled(opened);
    await knot(opened, "No model").click();
    await opened.studio
      .locator("#headline")
      .filter({ hasText: /^No model$/ })
      .waitFor();
    await knot(opened, "g7").waitFor();
    return settled(opened);
  };

  test("the operations below an open knot, when the view is resized, lie as they do when the knot is opened at that size", async (t) => {
    const opened = await openPage(started, t, { definitions: behavior(), height: 1400 });
    await setAspect(opened, 2);
    await open(opened);
    await setAspect(opened, 2.6);
    await knot(opened, "g7").waitFor();
    const resized = await settled(opened);

    // Back, and the knot opened again, at the size that it has now.
    await opened.studio.locator("#back").click();
    await opened.studio.locator("#headline").filter({ hasText: "Behavior · Operation" }).waitFor();
    await opened.studio.locator("#group-by-model").check();
    await settled(opened);
    const reopened = await open(opened);

    const [was, now] = [operations(resized), operations(reopened)];
    for (const side of ["x", "y", "w", "h"] as const) {
      assert.ok(Math.abs(was[side] - now[side]) < 2, `${side}: ${was[side]} after the resize, ${now[side]} reopened`);
    }
    // Four operations across and two down.
    assert.ok(Math.abs(was.w / was.h - 3.67) < 0.3, `the frame is ${was.w / was.h} as wide as it is high`);
    assert.equal(resized.zoom, reopened.zoom);
    for (const axis of ["x", "y", "z", "d"] as const) {
      assert.ok(
        Math.abs(resized.front[axis] - reopened.front[axis]) < 0.05,
        `front.${axis}: ${resized.front[axis]} after the resize, ${reopened.front[axis]}`,
      );
    }
  });

  test("a scene that is applied after a resize does not move the camera", async (t) => {
    const opened = await openPage(started, t, { definitions: behavior(), height: 1400 });
    await setAspect(opened, 2);
    await open(opened);
    await setAspect(opened, 2.6);
    await knot(opened, "g7").waitFor();
    const resized = await settled(opened);

    // An operation is opened, and Back returns to the knot: the knots are laid out and framed again, as the knot has them.
    await knot(opened, "g7").click();
    await opened.studio.locator("#headline").filter({ hasText: /^g7$/ }).waitFor();
    await opened.studio.locator("#back").click();
    await opened.studio
      .locator("#headline")
      .filter({ hasText: /^No model$/ })
      .waitFor();
    const again = await settled(opened);

    const [was, now] = [operations(resized), operations(again)];
    for (const side of ["x", "y", "w", "h"] as const) {
      assert.ok(Math.abs(was[side] - now[side]) < 2, `${side}: ${was[side]} after the resize, ${now[side]} after Back`);
    }
    assert.equal(again.zoom, resized.zoom);
  });
});
