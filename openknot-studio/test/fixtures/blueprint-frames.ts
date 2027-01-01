import { definition } from "./blueprint-page.ts";
import type { openPage } from "./blueprint-page.ts";
import { choosePick } from "./blueprint-picker.ts";
import { sceneAtRest } from "./blueprint-scene.ts";

export type Definition = ReturnType<typeof definition>;
export type Opened = Awaited<ReturnType<typeof openPage>>;

/** A composition of the members that it is given, of the API that it is of. */
export const composition = (id: number, name: string, api: string, members: number[]) =>
  ({ ...definition(id, "composition", name), composition: api, members }) as unknown as Definition;
/** Exposures that nothing requires, so that each is a root of its view. */
export const exposures = (count: number) =>
  Array.from({ length: count }, (_, i) => definition(i + 1, "expose", `route${String(i).padStart(2, "0")}`));
/** The same, and two listeners, which are of another kind and are a frame of their own. */
export const withListeners = (count: number) => [
  ...exposures(count),
  definition(900, "listener", "onOne"),
  definition(901, "listener", "onTwo"),
];

/** An exposure with its guard and its command, a listener of the command, and a plug that serves the exposure. */
export const wired = () => [
  definition(1, "command", "handler"),
  definition(2, "guard", "access"),
  definition(3, "expose", "endpoint", [2, 1]),
  definition(4, "listener", "onEvent", [1]),
  { ...definition(5, "plug", "adapter"), references: [3] },
];

/** A frame, as it is drawn: what it says, the knots that it holds, which page of how many, and where it is on the canvas. */
export type Frame = {
  label: string;
  keys: string[];
  pages: number;
  page: number;
  x: number;
  y: number;
  w: number;
  h: number;
};

export const flow = async ({ studio }: Opened) => {
  await studio.locator("#graph-view").selectOption("flow");
  await choosePick(studio, "");
  await studio
    .locator("#headline")
    .filter({ hasText: /^Flow$/ })
    .waitFor();
};
/** The height of the frame that the page is shown in, which is what the view that fits the knots is of. */
export const resize = async ({ page }: Opened, height: number) => {
  await page.evaluate((value) => void (document.querySelector("iframe")!.style.height = `${value}px`), height);
  await page.frames()[1]!.waitForFunction((value) => innerHeight === value, height);
};
/** The frames that are drawn, once the scene is at rest. */
export const framesOf = async ({ page, studio }: Opened) => {
  await sceneAtRest(studio);
  return page
    .frames()[1]!
    .evaluate(() => JSON.parse(document.getElementById("canvas")!.dataset.frames || "[]") as Frame[]);
};
/** The knots that are shown, where they are on the canvas: their names, and the lefts and tops that they have. */
export const knotsOf = ({ page }: Opened) =>
  page.frames()[1]!.evaluate(() => {
    const canvas = document.getElementById("canvas")!.getBoundingClientRect();
    return [...document.querySelectorAll<HTMLElement>(".node")]
      .filter((knot) => Number(getComputedStyle(knot).opacity) > 0.05)
      .map((knot) => {
        const { left, top, width, height } = knot.getBoundingClientRect();
        return {
          name: knot.querySelector(".node-name")?.textContent ?? "",
          x: left - canvas.left,
          y: top - canvas.top,
          w: width,
          h: height,
        };
      });
  });
/** How many different places the knots are in across the canvas, and down it. */
export const grid = (knots: { x: number; y: number }[]) => ({
  columns: new Set(knots.map(({ x }) => Math.round(x / 6))).size,
  rows: new Set(knots.map(({ y }) => Math.round(y / 6))).size,
});
export const pagerOf = ({ studio }: Opened, index = 0) => {
  const pager = studio.locator(".frame-pager").nth(index);
  return {
    label: pager.locator("span"),
    previous: pager.locator("button").first(),
    next: pager.locator("button").last(),
  };
};
