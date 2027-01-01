import { texts } from "../src/texts/index.ts";
import { PAGE_SIZE } from "../src/ui/layout-grid.ts";
import { flow, pagerOf, withListeners } from "./fixtures/blueprint-frames.ts";
import type { Opened } from "./fixtures/blueprint-frames.ts";
import { openPage } from "./fixtures/blueprint-page.ts";
import { sceneAtRest } from "./fixtures/blueprint-scene.ts";
import { chooseKnot } from "./fixtures/blueprint-search.ts";
import { skip, startBrowser } from "./fixtures/host-page.ts";
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";

type Opacity = { key: string; opacity: number };
type Drawing = { frames: (Opacity & { keys: string[]; pages: number })[]; pagers: Opacity[] };

const exposureCount = 40;
const pageCount = Math.ceil(exposureCount / PAGE_SIZE);

/** The opacity from which a frame that is gone from one drawing to the next has been cut, and from which one that comes is abrupt. */
const cutAbove = 0.1;
const abruptAbove = 0.5;

describe("A frame comes and goes with a presence of its own, and its pager with it", { skip }, () => {
  let started: Awaited<ReturnType<typeof startBrowser>>;
  before(async () => {
    started = await startBrowser();
  });
  after(() => started?.browser.close());

  /** The Application overview, with a paged frame of exposures and a single-page frame of listeners. */
  const open = async (t: Parameters<typeof openPage>[1]) => {
    const opened = await openPage(started, t, { definitions: withListeners(exposureCount), motion: true });
    await opened.studio.locator(".frame-pager").first().waitFor();
    await atRest(opened);
    return opened;
  };

  /** Read the drawing at rest, or sample it at each animation frame until stopped. */
  const readFrames = ({ page }: Opened, watch = false) =>
    page.frames()[1]!.evaluate((watch) => {
      const canvas = document.getElementById("canvas")!;
      const read = (): Drawing => ({
        frames: JSON.parse(canvas.dataset.frames || "[]"),
        pagers: [...document.querySelectorAll<HTMLElement>(".frame-pager")].map((pager) => {
          const { display, opacity, visibility } = getComputedStyle(pager);
          return {
            key: pager.dataset.frame!,
            opacity: pager.hidden || display === "none" || visibility !== "visible" ? 0 : Number(opacity),
          };
        }),
      });
      if (watch) {
        const samples: Drawing[] = [];
        let request = 0;
        const sample = () => {
          samples.push(read());
          request = requestAnimationFrame(sample);
        };
        sample();
        Object.assign(window, {
          stopWatching: () => {
            cancelAnimationFrame(request);
            return samples;
          },
        });
        return;
      }
      const knots = document.querySelectorAll<HTMLElement>(".node[data-key]");
      const knotOpacities = Object.fromEntries(
        [...knots].map((knot) => [knot.dataset.key!, Number(knot.style.opacity)]),
      );
      return { ...read(), knotOpacities };
    }, watch);
  const stopWatching = ({ page }: Opened) =>
    page.frames()[1]!.evaluate(() => (window as unknown as { stopWatching(): Drawing[] }).stopWatching());

  /** At rest each frame is as visible as its most visible knot, and each visible paged frame has one visible pager. */
  const atRest = async (opened: Opened) => {
    await sceneAtRest(opened.studio);
    const { frames, pagers, knotOpacities } = (await readFrames(opened))!;
    for (const { key, keys, opacity } of frames) {
      const mostVisible = Math.max(0, ...keys.map((member) => knotOpacities[member] ?? 0));
      assert.equal(opacity, mostVisible, `frame ${key} is as visible as its most visible knot`);
    }
    const paged = frames.filter(({ pages, opacity }) => pages > 1 && opacity > 0).map(({ key }) => key);
    const visiblePagers = pagers.filter(({ opacity }) => opacity > 0).map(({ key }) => key);
    assert.deepEqual(
      visiblePagers.toSorted(),
      paged.toSorted(),
      "each visible pager belongs to a visible paged frame, and each such frame has one",
    );
    return { pagers: visiblePagers, paged };
  };

  /** Where the opacity of something that was drawn is cut: it was more than `cutAbove` and is zero, or not drawn, in the next drawing. */
  const cuts = (drawings: Record<string, number>[]) =>
    drawings.slice(1).flatMap((now, i) =>
      Object.entries(drawings[i]!)
        .filter(([key, opacity]) => opacity > cutAbove && !((now[key] ?? 0) > 0))
        .map(([key, opacity]) => `${key} had ${opacity} and has ${now[key] ?? "nothing"} at drawing ${i + 1}`),
    );
  /** Where opacity goes from zero or absent to more than `abruptAbove` in the next drawing. */
  const abrupt = (drawings: Record<string, number>[]) =>
    drawings.slice(1).flatMap((now, i) =>
      Object.entries(now)
        .filter(([key, opacity]) => opacity > abruptAbove && !((drawings[i]![key] ?? 0) > 0))
        .map(([key, opacity]) => `${key} comes with ${opacity} at drawing ${i + 1}`),
    );

  /**
   * Does what a person does while the frames are read at each animation frame, checks that none of them, nor any pager, is cut or
   * comes abruptly, and that the scene comes to rest as `atRest` has it.
   */
  async function seen(opened: Opened, act: () => Promise<unknown>) {
    await readFrames(opened, true);
    await act();
    const rest = await atRest(opened);
    const samples = await stopWatching(opened);
    assert.ok(samples.length > 3, `the page was read ${samples.length} times`);
    for (const shown of ["frames", "pagers"] as const) {
      const drawings = samples.map((sample) =>
        Object.fromEntries(sample[shown].map(({ key, opacity }) => [key, opacity])),
      );
      assert.deepEqual(cuts(drawings), [], `a ${shown} is cut`);
      assert.deepEqual(abrupt(drawings), [], `a ${shown} comes abruptly`);
    }
    return { samples, rest };
  }

  const headline = ({ studio }: Opened, name: string) =>
    studio
      .locator("#headline")
      .filter({ hasText: new RegExp(`^${name}$`) })
      .waitFor();

  const pageLabel = (opened: Opened, pageNumber: number) =>
    pagerOf(opened).label.and(opened.studio.getByText(texts.engine.pager.page(pageNumber, pageCount), { exact: true }));

  test("the page that is turned goes out and comes in with the frame in its place, present all the while", async (t) => {
    const opened = await open(t);
    const { samples, rest } = await seen(opened, async () => {
      await pagerOf(opened).next.click();
      await pageLabel(opened, 2).waitFor();
    });
    const { paged } = rest;
    assert.equal(paged.length, 1);
    assert.equal(rest.pagers.length, 1);
    // Both pages are in the frame while they cross, which is more than half of it, and it is not more than that where they cross.
    const opacities = samples.map(({ frames }) => frames.find(({ key }) => key === paged[0])?.opacity);
    assert.ok(
      opacities.every((opacity) => opacity !== undefined && opacity >= 0.5),
      `${opacities}`,
    );
    assert.ok(
      opacities.some((opacity) => opacity! < 1),
      "the crossing is seen",
    );
  });

  test("Application to Flow Exposures brings and takes away the frames and their pagers with their presence", async (t) => {
    const opened = await open(t);
    const { rest } = await seen(opened, async () => {
      await opened.studio.locator("#graph-view").selectOption("flow");
      await headline(opened, "Flow · Exposure");
    });
    assert.equal(rest.pagers.length, 1);
  });

  test("a route that is opened from the search is opened with the frames as present as they are", async (t) => {
    const opened = await open(t);
    await flow(opened);
    await atRest(opened);
    // A route of the page that is shown, which does not turn the page of the frame.
    await seen(opened, async () => {
      await chooseKnot(opened.studio, "route00");
      await headline(opened, "route00");
    });
    await opened.studio.locator("#back").click();
    await headline(opened, "Flow");
    await pageLabel(opened, 1).waitFor();
    await atRest(opened);
    // And a route of another page, which turns it.
    await seen(opened, async () => {
      await chooseKnot(opened.studio, "route30");
      await headline(opened, "route30");
    });
  });

  test("Back from the route that is open is to the frames, and none is cut", async (t) => {
    const opened = await open(t);
    await flow(opened);
    await chooseKnot(opened.studio, "route30");
    await headline(opened, "route30");
    await atRest(opened);
    const { rest } = await seen(opened, async () => {
      await opened.studio.locator("#back").click();
      await headline(opened, "Flow");
      await pageLabel(opened, 3).waitFor();
    });
    assert.equal(rest.pagers.length, 1);
  });
});
