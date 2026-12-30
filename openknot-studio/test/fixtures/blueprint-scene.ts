import type { openPage } from "./blueprint-page.ts";
import type { Locator } from "playwright-core";

type Opened = Awaited<ReturnType<typeof openPage>>;

/**
 * The scene is at rest: the layer of the knots is `moving` while a transition is under way, and elements that leave and elements
 * that come are both there until it ends. What a drag moved is drawn in the frame that follows it, with no transition.
 */
export const sceneAtRest = async (studio: { locator(selector: string): Locator }) => {
  const atRest = studio.locator("#nodes:not(.moving)");
  await atRest.waitFor({ state: "attached" });
  await atRest.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
};
export type Rect = { x: number; y: number; w: number; h: number };
export type Scene = {
  frames: (Rect & { label: string; keys: string[] })[];
  knots: (Rect & { key: string; name: string; reference: boolean })[];
};

/** The knots that are shown, by the whole of their name. */
export const named = ({ studio }: Opened, name: string) =>
  studio
    .locator(".node:not(.inactive)")
    .filter({ has: studio.locator(".node-copy").getByText(name, { exact: true }).and(studio.locator(".node-name")) })
    .first();

/** The frames and the knots that are shown, in the coordinates of the canvas. */
const sceneOf = ({ studio }: Opened) =>
  studio.locator("#canvas").evaluate((canvas): Scene => {
    const origin = canvas.getBoundingClientRect();
    return {
      frames: JSON.parse(canvas.dataset.frames || "[]"),
      knots: [...document.querySelectorAll<HTMLElement>(".node:not(.inactive)")].map((el) => {
        const { x, y, width, height } = el.getBoundingClientRect();
        return {
          key: el.dataset.key!,
          name: el.querySelector(".node-name")!.textContent!,
          reference: el.classList.contains("template-reference"),
          x: x - origin.x,
          y: y - origin.y,
          w: width,
          h: height,
        };
      }),
    };
  });

/** What is shown when the knots have come to their places, which is awaited. */
export async function settled(opened: Opened) {
  for (let previous = ""; ;) {
    const now = JSON.stringify(await sceneOf(opened));
    if (now === previous) {
      return JSON.parse(now) as Scene;
    }
    previous = now;
    await new Promise((resolve) => setTimeout(resolve, 300));
  }
}

/** Whether two rectangles are clear of each other. */
export const apart = (a: Rect, b: Rect) => a.x + a.w <= b.x || b.x + b.w <= a.x || a.y + a.h <= b.y || b.y + b.h <= a.y;

/** The knot is open: its name is what the headline says. */
export const opens = (opened: Opened, name: string): Promise<void> =>
  opened.studio
    .locator("#headline")
    .filter({ hasText: new RegExp(`^${name}$`) })
    .waitFor();
