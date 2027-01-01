import { exposures } from "./fixtures/blueprint-frames.ts";
import { definition, openPage } from "./fixtures/blueprint-page.ts";
import { named, opens, sceneAtRest } from "./fixtures/blueprint-scene.ts";
import { skip, startBrowser } from "./fixtures/host-page.ts";
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import type { TestContext } from "node:test";

/** A finger, which is told from the others by its place among them unless it says which it is. */
type Point = { x: number; y: number; id?: number };
type Opened = Awaited<ReturnType<typeof openPage>>;

describe("The graph is navigated by touch", { skip }, () => {
  let started: Awaited<ReturnType<typeof startBrowser>>;
  before(async () => {
    started = await startBrowser();
  });
  after(() => started?.browser.close());

  /** The fingers on the page: a start and a move say where those that are down are, and an end which are lifted, or none for all. */
  async function touching(opened: Opened) {
    const session = await opened.page.context().newCDPSession(opened.page);
    const send = (type: "touchStart" | "touchMove" | "touchEnd", points: Point[]) =>
      session.send("Input.dispatchTouchEvent", { type, touchPoints: points.map((point, id) => ({ id, ...point })) });
    /** Move the fingers that are down from their places to others, in steps, as fingers do. */
    const move = async (from: Point[], to: Point[]) => {
      for (let step = 1; step <= 8; step++) {
        await send(
          "touchMove",
          from.map(({ x, y }, i) => ({ x: x + ((to[i]!.x - x) * step) / 8, y: y + ((to[i]!.y - y) * step) / 8 })),
        );
      }
    };
    return { send, move };
  }

  /** The page of six exposures in the Application, at rest. */
  async function open(t: TestContext) {
    const opened = await openPage(started, t, { definitions: exposures(6) });
    await named(opened, "route00").waitFor();
    await sceneAtRest(opened.studio);
    return { ...opened, ...(await touching(opened)) };
  }

  const middle = async (opened: Opened, name: string) => {
    const { x, y, width, height } = (await named(opened, name).boundingBox())!;
    return { x: x + width / 2, y: y + height / 2, width };
  };
  const corner = async ({ studio }: Opened) => {
    const { x, y, height } = (await studio.locator("#stage").boundingBox())!;
    return { x: x + 24, y: y + height - 24 };
  };
  const zoomOf = async ({ studio }: Opened) => parseInt(await studio.locator("#zoom").innerText(), 10);
  const near = (a: number, b: number, within: number, what: string) =>
    assert.ok(Math.abs(a - b) <= within, `${what}: ${a} and ${b}`);
  const around = ({ x, y }: Point, half: number) => [
    { x: x - half, y },
    { x: x + half, y },
  ];

  test("a pinch over a knot zooms by as much as the fingers part, and the knot stays between them", async (t) => {
    const opened = await open(t);
    const start = await middle(opened, "route01");
    const [from, to] = [around(start, 50), around(start, 75)];
    await opened.send("touchStart", from);
    await opened.move(from, to);
    await opened.send("touchEnd", []);
    await sceneAtRest(opened.studio);
    near(await zoomOf(opened), 150, 2, "the zoom");
    const end = await middle(opened, "route01");
    near(end.x, start.x, 12, "the knot across");
    near(end.y, start.y, 12, "the knot down");
    assert.equal(await opened.studio.locator(".node.selected").count(), 0, "no knot is opened");
  });

  test("two fingers that move together move the view, and do not zoom it", async (t) => {
    const opened = await open(t);
    const start = await middle(opened, "route01");
    const from = around(start, 50);
    await opened.send("touchStart", from);
    await opened.move(
      from,
      from.map(({ x, y }) => ({ x: x + 80, y: y + 40 })),
    );
    await opened.send("touchEnd", []);
    await sceneAtRest(opened.studio);
    const end = await middle(opened, "route01");
    near(end.x - start.x, 80, 10, "across");
    near(end.y - start.y, 40, 6, "down");
    near(await zoomOf(opened), 100, 1, "the zoom");
  });

  test("the finger that is left after a pinch goes on moving the view, without a jump", async (t) => {
    const opened = await open(t);
    const from = around(await middle(opened, "route01"), 50);
    const to = [from[0]!, { x: from[1]!.x + 50, y: from[1]!.y }];
    await opened.send("touchStart", from);
    await opened.move(from, to);
    await sceneAtRest(opened.studio);
    const pinched = await middle(opened, "route01");
    await opened.send("touchEnd", [{ ...to[1]!, id: 1 }]);
    await sceneAtRest(opened.studio);
    near((await middle(opened, "route01")).x, pinched.x, 1, "the knot when a finger is lifted");
    await opened.move([to[0]!], [{ x: to[0]!.x + 60, y: to[0]!.y }]);
    await opened.send("touchEnd", []);
    await sceneAtRest(opened.studio);
    near((await middle(opened, "route01")).x - pinched.x, 60, 10, "the knot after the drag");
  });

  test("one finger moves the view, from the stage and from a knot, and opens nothing", async (t) => {
    const opened = await open(t);
    for (const from of [await corner(opened), await middle(opened, "route01")]) {
      const start = await middle(opened, "route01");
      await opened.send("touchStart", [from]);
      await opened.move([from], [{ x: from.x + 60, y: from.y - 30 }]);
      await opened.send("touchEnd", []);
      await sceneAtRest(opened.studio);
      const end = await middle(opened, "route01");
      near(end.x - start.x, 60, 10, "across");
      near(end.y - start.y, -30, 6, "down");
    }
    assert.equal(await opened.studio.locator(".node.selected").count(), 0);
  });

  /** Drag a finger up on the list beside an open operation that emits so many events, and say how far the list moved. */
  async function dragList(t: TestContext, events: number) {
    const operation = {
      ...definition(1, "operation", "createRole"),
      events: Array.from({ length: events }, (_, i) => ({ type: `Event${i}` })),
    };
    const opened = await openPage(started, t, {
      definitions: [operation, definition(2, "command", "handler", [1]), definition(3, "expose", "endpoint", [2])],
    });
    for (const name of ["endpoint", "handler", "createRole"]) {
      await named(opened, name).click();
      await opens(opened, name);
    }
    await sceneAtRest(opened.studio);
    const list = opened.studio.locator(".node.selected .knot-sections");
    const box = (await list.boundingBox())!;
    const from = { x: box.x + box.width / 2, y: box.y + box.height / 2 };
    const { send, move } = await touching(opened);
    await send("touchStart", [from]);
    await move([from], [{ x: from.x, y: from.y - 60 }]);
    await send("touchEnd", []);
    await sceneAtRest(opened.studio);
    return { list, moved: (await list.boundingBox())!.y - box.y };
  }

  test("a finger on a list of a knot that shows all that it has moves the view", async (t) => {
    const { moved } = await dragList(t, 1);
    // The open knot lies further than the plane that follows the finger, so it moves less than the finger does.
    assert.ok(moved < -30, `the list follows the finger: ${moved}`);
  });

  test("a finger on a list of a knot that has more than it shows scrolls it, and the view stays", async (t) => {
    const { list, moved } = await dragList(t, 60);
    near(moved, 0, 1, "the list");
    assert.ok((await list.evaluate((element) => element.scrollTop)) > 0, "the list is scrolled");
  });

  test("a tap opens a knot, and a dot of the background when the finger is lifted", async (t) => {
    const opened = await openPage(started, t, {
      definitions: [
        definition(20, "writer", "store"),
        definition(2, "command", "handler", [20]),
        definition(3, "expose", "endpoint", [2]),
      ],
    });
    const { send } = await touching(opened);
    await named(opened, "endpoint").waitFor();
    await sceneAtRest(opened.studio);
    await send("touchStart", [await middle(opened, "endpoint")]);
    await send("touchEnd", []);
    await opens(opened, "endpoint");
    await sceneAtRest(opened.studio);
    const canvas = opened.studio.locator("#canvas");
    const origin = (await canvas.boundingBox())!;
    const dots = await canvas.evaluate((el) => JSON.parse(el.dataset.dots!) as Record<string, [number, number]>);
    const [x, y] = Object.entries(dots).find(([key]) => key.endsWith("n20"))![1];
    await send("touchStart", [{ x: origin.x + x, y: origin.y + y }]);
    await sceneAtRest(opened.studio);
    assert.equal(await opened.studio.locator("#headline").innerText(), "endpoint", "a press alone opens nothing");
    await send("touchEnd", []);
    await opens(opened, "store");
  });

  test("the pinch of a trackpad zooms by its scale", async (t) => {
    const opened = await open(t);
    const { x, y } = await middle(opened, "route01");
    await opened.page.mouse.move(x, y);
    await opened.page.keyboard.down("Control");
    await opened.page.mouse.wheel(0, -100 * Math.log(1.5));
    await opened.page.keyboard.up("Control");
    await sceneAtRest(opened.studio);
    near(await zoomOf(opened), 150, 2, "the zoom");
  });
});
