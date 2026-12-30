import { definition, openPage, skip, startBrowser } from "./fixtures/blueprint-page.ts";
import { apart, named, opens, settled } from "./fixtures/blueprint-scene.ts";
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";

type Definition = ReturnType<typeof definition>;
type Relations = { events?: { type: string }[]; listens?: { type: string }[] };
/** A declaration that says the events that it publishes or listens to, as the graph of a host does. */
const relating = (id: number, kind: string, name: string, relations: Relations) =>
  ({ ...definition(id, kind, name), ...relations }) as unknown as Definition;

describe(
  "An event knot says, around it, which publishers publish it and which listeners listen to it",
  { skip },
  () => {
    let started: Awaited<ReturnType<typeof startBrowser>>;
    before(async () => {
      started = await startBrowser();
    });
    after(() => started?.browser.close());

    type Opened = Awaited<ReturnType<typeof openPage>>;

    // Two publishers publish `Opened`, and a third `Renamed`; one listener listens to `Opened`, another to `Renamed`, and one says
    // no event. Two operations emit them too, which are not what publishes an event: the publishers are.
    const definitions = () => [
      relating(1, "operation", "open", { events: [{ type: "Opened" }] }),
      relating(2, "operation", "reopen", { events: [{ type: "Opened" }, { type: "Renamed" }] }),
      relating(3, "listener", "onOpened", { listens: [{ type: "Opened" }] }),
      relating(4, "listener", "onRenamed", { listens: [{ type: "Renamed" }] }),
      relating(5, "listener", "onNothing", {}),
      relating(6, "publisher", "store", { events: [{ type: "Opened" }] }),
      relating(7, "publisher", "audit", { events: [{ type: "Opened" }] }),
      relating(8, "publisher", "archive", { events: [{ type: "Renamed" }] }),
    ];
    const selected = async (opened: Opened, event: string) => {
      await opened.studio.locator("#graph-view").selectOption("behavior");
      await named(opened, "reopen").click();
      await opens(opened, "reopen");
      await settled(opened);
      assert.equal(await opened.studio.locator(".node:not(.inactive) [data-expand]").count(), 0);
      await named(opened, event).click();
      await opens(opened, event);
      return settled(opened);
    };
    const names = (scene: Awaited<ReturnType<typeof settled>>, side: "left" | "right", event: string) => {
      const middle = scene.knots.find(({ name }) => name === event)!;
      return scene.knots
        .filter(({ key }) => key.startsWith(`${middle.key}/`))
        .filter(({ x, w }) => (side === "left" ? x + w <= middle.x : x >= middle.x + middle.w))
        .map(({ name }) => name)
        .sort();
    };

    test("the publishers that publish it are at its left, and the listeners that listen to it are at its right", async (t) => {
      const opened = await openPage(started, t, { definitions: definitions() });
      const scene = await selected(opened, "Opened");

      assert.deepEqual(names(scene, "left", "Opened"), ["audit", "store"]);
      assert.deepEqual(names(scene, "right", "Opened"), ["onOpened"]);
      assert.deepEqual(scene.frames.map(({ label }) => label).sort(), ["PUBLISHED BY 2"]);
      // The event is the knot that is open, and what lies around it is all that is shown: no knot is over another.
      // No operation is among them, though two emit the event.
      assert.deepEqual(scene.knots.map(({ name }) => name).sort(), ["Opened", "audit", "onOpened", "store"]);
      for (const [i, a] of scene.knots.entries()) {
        for (const b of scene.knots.slice(i + 1)) {
          assert.ok(apart(a, b), `${a.name} and ${b.name} cover each other`);
        }
      }
      for (const frame of scene.frames) {
        for (const foreign of scene.knots.filter(({ key }) => !frame.keys.includes(key))) {
          assert.ok(apart(frame, foreign), `${frame.label} is over ${foreign.name}`);
        }
      }
      assert.equal(await opened.studio.locator(".knot-sections").count(), 0);
    });

    test("each event shows its own: the publisher that publishes it alone, and the listener that listens to it", async (t) => {
      const opened = await openPage(started, t, { definitions: definitions() });
      const scene = await selected(opened, "Renamed");

      assert.deepEqual(names(scene, "left", "Renamed"), ["archive"]);
      assert.deepEqual(names(scene, "right", "Renamed"), ["onRenamed"]);
    });

    test("Back returns from a listener to the event and its preceding knot", async (t) => {
      const opened = await openPage(started, t, { definitions: definitions() });
      await selected(opened, "Opened");
      await opened.studio.locator("#plus").click();
      await new Promise((resolve) => setTimeout(resolve, 1500));
      const zoom = await opened.studio.locator("#zoom").innerText();
      await named(opened, "onOpened").click();
      await opens(opened, "onOpened");
      await opened.studio.locator("#back").click();
      await opens(opened, "Opened");
      assert.equal(await opened.studio.locator("#graph-view").inputValue(), "behavior");
      await new Promise((resolve) => setTimeout(resolve, 1500));
      assert.equal(await opened.studio.locator("#zoom").innerText(), zoom);
      await opened.studio.locator("#back").click();
      await opens(opened, "reopen");
    });

    test("a breadcrumb returns to the event with its camera across views", async (t) => {
      const opened = await openPage(started, t, { definitions: definitions() });
      await selected(opened, "Opened");
      const original = await settled(opened);
      const stage = (await opened.studio.locator("#stage").boundingBox())!;
      await opened.page.mouse.move(stage.x + 24, stage.y + stage.height - 24);
      await opened.page.mouse.down();
      await opened.page.mouse.move(stage.x + 104, stage.y + stage.height - 64, { steps: 12 });
      await opened.page.mouse.up();
      await opened.studio.locator("#plus").click();
      const before = await settled(opened);
      const zoom = await opened.studio.locator("#zoom").innerText();
      assert.ok(
        Math.abs(
          before.knots.find((k) => k.name === "Opened")!.x - original.knots.find((k) => k.name === "Opened")!.x,
        ) > 10,
      );
      await named(opened, "onOpened").click();
      await opens(opened, "onOpened");
      await opened.studio.locator("#crumbs button", { hasText: /^Opened$/ }).click();
      await opens(opened, "Opened");
      assert.equal(await opened.studio.locator("#graph-view").inputValue(), "behavior");
      const after = await settled(opened);
      assert.equal(await opened.studio.locator("#zoom").innerText(), zoom);
      for (const name of ["Opened", "onOpened", "store"]) {
        const a = before.knots.find((knot) => knot.name === name)!;
        const b = after.knots.find((knot) => knot.name === name)!;
        for (const dimension of ["x", "y", "w", "h"] as const) {
          assert.ok(Math.abs(a[dimension] - b[dimension]) < 1, `${name} ${dimension}: ${a[dimension]} ${b[dimension]}`);
        }
      }
    });

    test("regroup keeps the event in the way back from its listener", async (t) => {
      const opened = await openPage(started, t, {
        definitions: [
          ...definitions(),
          ...Array.from({ length: 28 }, (_, i) => definition(100 + i, "listener", `extra${i}`)),
        ],
      });
      await opened.page.evaluate(() => void (document.querySelector("iframe")!.style.height = "1400px"));
      await selected(opened, "Opened");
      await named(opened, "onOpened").click();
      await opens(opened, "onOpened");
      await opened.page.evaluate(() => void (document.querySelector("iframe")!.style.height = "600px"));
      await settled(opened);
      await opened.studio.locator("#back").click();
      await opens(opened, "Opened");
      assert.equal(await opened.studio.locator("#graph-view").inputValue(), "behavior");
    });

    for (const [name, neighbour] of [
      ["publisher", "store"],
      ["listener", "onOpened"],
    ] as const) {
      test(`a ${name} opens in Flow, where it is`, async (t) => {
        const opened = await openPage(started, t, { definitions: definitions() });
        await selected(opened, "Opened");

        await named(opened, neighbour).click();
        await opens(opened, neighbour);
        assert.equal(await opened.studio.locator("#graph-view").inputValue(), "flow");
      });
    }
  },
);
