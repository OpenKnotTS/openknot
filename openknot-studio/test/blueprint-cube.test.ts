import { definition, openPage, skip, startBrowser } from "./fixtures/blueprint-page.ts";
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";

// A command and a guard that an exposure requires, a listener of the command, and a plug that serves the exposure.
const wired = () => [
  definition(1, "command", "handler"),
  definition(2, "guard", "access"),
  definition(3, "expose", "endpoint", [2, 1]),
  definition(4, "listener", "onEvent", [1]),
  { ...definition(5, "plug", "adapter"), references: [3] },
];
// A model that forty operations use, and an error that none of them raises.
const behaving = () => [
  definition(1, "model", "Role"),
  ...Array.from({ length: 40 }, (_, i) => ({
    ...definition(10 + i, "operation", `op${String(i).padStart(2, "0")}`),
    models: [{ name: "Role", id: 1 }],
  })),
  definition(60, "error", "Orphan"),
];

describe("The cards are inside the cube", { skip }, () => {
  let started: Awaited<ReturnType<typeof startBrowser>>;
  before(async () => {
    started = await startBrowser();
  });
  after(() => started?.browser.close());

  const open = (t: Parameters<typeof openPage>[1], definitions: ReturnType<typeof wired>) =>
    openPage(started, t, { definitions });
  type Opened = Awaited<ReturnType<typeof open>>;
  const card = ({ studio }: Opened, name: string) =>
    studio.locator(".node:not(.inactive)").filter({ has: studio.locator(".node-name", { hasText: name }) });

  /** Where the cube and the cards are on the screen, once the scene has come to rest. */
  async function measured({ studio }: Opened) {
    const read = () =>
      studio.locator("#canvas").evaluate((canvas) => {
        const own = canvas.getBoundingClientRect();
        const [x0, y0, x1, y1] = (canvas.dataset.cube ?? "").split(" ").map(Number) as [number, number, number, number];
        const cards = [...document.querySelectorAll<HTMLElement>(".node")]
          .filter((node) => Number(getComputedStyle(node).opacity) > 0.05)
          .map((node) => {
            const box = node.getBoundingClientRect();
            return {
              name: node.querySelector(".node-name")?.textContent ?? "",
              left: box.left - own.left,
              top: box.top - own.top,
              right: box.right - own.left,
              bottom: box.bottom - own.top,
            };
          });
        return { cube: { x0, y0, x1, y1 }, known: !!canvas.dataset.cube, cards };
      });
    let last = JSON.stringify(await read());
    for (let stable = 0; stable < 4;) {
      await new Promise((resolve) => setTimeout(resolve, 250));
      const now = JSON.stringify(await read());
      stable = now === last ? stable + 1 : 0;
      last = now;
    }
    return JSON.parse(last) as Awaited<ReturnType<typeof read>>;
  }
  /** Every card that is shown is inside the cube, and there are some. */
  async function covered(opened: Opened, minimum = 1) {
    const { cube, known, cards } = await measured(opened);
    assert.equal(known, true, "the cube is on the screen");
    assert.ok(cards.length >= minimum, `${cards.length} cards`);
    const tolerance = 0.6;
    const outside = cards.filter(
      ({ left, top, right, bottom }) =>
        left < cube.x0 - tolerance ||
        top < cube.y0 - tolerance ||
        right > cube.x1 + tolerance ||
        bottom > cube.y1 + tolerance,
    );
    assert.deepEqual(
      outside.map(({ name }) => name),
      [],
    );
  }
  const category = async ({ studio }: Opened, name: string) => {
    await studio.locator("#graph-view").selectOption(name);
    await studio
      .locator("#headline")
      .filter({ hasText: new RegExp(`^${name}$`, "i") })
      .waitFor();
  };
  const resize = ({ page }: Opened, height: number) =>
    page.evaluate((value) => void (document.querySelector("iframe")!.style.height = `${value}px`), height);

  test("the default category: the overview, with its plugs in their bays, and an open card", async (t) => {
    const opened = await open(t, wired());
    await card(opened, "endpoint").waitFor();
    await covered(opened, 2);
    await card(opened, "endpoint").click();
    await opened.studio
      .locator("#headline")
      .filter({ hasText: /^endpoint$/ })
      .waitFor();
    await covered(opened, 2);
  });

  test("the Behavior category: its roots, the group that an open model holds, and the open group", async (t) => {
    const opened = await open(t, behaving());
    await category(opened, "behavior");
    await covered(opened, 2);
    await card(opened, "Role").click();
    await card(opened, "Operations (40)").waitFor();
    await covered(opened);
    await card(opened, "Operations (40)").click();
    await opened.studio.locator("#group-panel").waitFor();
    await covered(opened);
  });

  test("after a layout change: another kind, a frame of another height, and the graph read again", async (t) => {
    const opened = await open(t, behaving());
    await category(opened, "behavior");
    await covered(opened, 2);
    await resize(opened, 1400);
    await covered(opened, 2);
    await opened.studio.locator("#kind-picker").selectOption("operation");
    await opened.studio.locator("#headline").filter({ hasText: "Behavior · Operation" }).waitFor();
    await covered(opened, 1);
    await resize(opened, 600);
    await covered(opened, 1);
    await opened.studio.locator("#refresh").click();
    await opened.studio.locator("#refresh:enabled").waitFor();
    await covered(opened, 1);
  });
});
