import { flow } from "./fixtures/blueprint-frames.ts";
import { definition, openPage, skip, startBrowser } from "./fixtures/blueprint-page.ts";
import { pickerValue } from "./fixtures/blueprint-picker.ts";
import { chooseKnot } from "./fixtures/blueprint-search.ts";
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";

/** Exposures that nothing requires, so that each is a root of its view. */
const exposures = (count: number) =>
  Array.from({ length: count }, (_, i) => definition(i + 1, "expose", `route${String(i).padStart(2, "0")}`));
/** The same, and two listeners, which are a frame of their own. */
const withListeners = (count: number) => [
  ...exposures(count),
  definition(900, "listener", "onOne"),
  definition(901, "listener", "onTwo"),
];

describe("What is open stays open when the view is built again", { skip }, () => {
  let started: Awaited<ReturnType<typeof startBrowser>>;
  before(async () => {
    started = await startBrowser();
  });
  after(() => started?.browser.close());

  const open = (t: Parameters<typeof openPage>[1], definitions: ReturnType<typeof exposures>) =>
    openPage(started, t, { definitions });
  type Opened = Awaited<ReturnType<typeof open>>;
  const headline = ({ studio }: Opened, name: string | RegExp) =>
    studio
      .locator("#headline")
      .filter({ hasText: typeof name === "string" ? new RegExp(`^${name.replace(/[()]/g, "\\$&")}$`) : name });
  const knot = ({ studio }: Opened, name: string) =>
    studio.locator(".node:not(.inactive)").filter({ has: studio.locator(".node-name", { hasText: name }) });
  /** The height of the frame that the page is shown in, which is what the view that fits the knots is of. */
  const resize = ({ page }: Opened, height: number) =>
    page.evaluate((value) => void (document.querySelector("iframe")!.style.height = `${value}px`), height);
  const refresh = async ({ studio }: Opened) => {
    await studio.locator("#refresh").click();
    await studio.locator('#stage[aria-busy="false"]').waitFor();
  };

  // A command that an exposure requires.
  const flowing = () => [definition(1, "command", "handler"), definition(2, "expose", "endpoint", [1])];

  test("turning the page of a frame beside the code leaves the zoom and where the camera looks as they were", async (t) => {
    const commands = Array.from({ length: 20 }, (_, i) =>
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
    const { studio } = opened;
    await knot(opened, "endpoint").click();
    await headline(opened, "endpoint").waitFor();
    await studio.locator("#source-toggle").click();
    await studio.locator("#source-code .source-line").first().waitFor();
    for (let i = 0; i < 3; i++) {
      await studio.locator("#plus").click();
    }
    const settled = async () => {
      await new Promise((resolve) => setTimeout(resolve, 1500));
      // A frame is the same size on each of its pages, so it is where it was when the camera is.
      return {
        zoom: await studio.locator("#zoom").innerText(),
        frame: await studio.locator(".frame-pager").boundingBox(),
      };
    };
    const before = await settled();
    assert.equal(before.zoom, "147%");
    await studio.locator(".frame-pager button").last().click();
    await studio
      .locator(".frame-pager span")
      .filter({ hasText: /^2 \/ 2$/ })
      .waitFor();
    const after = await settled();
    assert.equal(after.zoom, "147%");
    // The pan that the code leaves of the stage is chased until it is 0.05px from where it goes (`scene.js`), and a turn of the page
    // ends it where it goes, so that the frame is where it was but for what is less than a tenth of a pixel.
    for (const side of ["x", "y", "width", "height"] as const) {
      assert.ok(
        Math.abs(after.frame![side] - before.frame![side]) < 0.1,
        `${side}: ${after.frame![side]} ${before.frame![side]}`,
      );
    }
  });

  test("Refresh keeps the category that is shown, and the knot that is selected in it", async (t) => {
    const opened = await open(t, flowing());
    await flow(opened);
    await knot(opened, "endpoint").click();
    await headline(opened, "endpoint").waitFor();
    await refresh(opened);
    await headline(opened, "endpoint").waitFor();
    assert.equal(await opened.studio.locator("#graph-view").inputValue(), "flow");
    // The way back is the one that it was: the overview of the category.
    await opened.studio.locator("#back").click();
    await headline(opened, "Flow").waitFor();
  });

  test("Refresh keeps the kind that is picked, and a knot that the view has lost leaves nothing selected there", async (t) => {
    const opened = await open(t, flowing());
    await opened.studio.locator("#graph-view").selectOption("flow");
    await knot(opened, "endpoint").click();
    await headline(opened, "endpoint").waitFor();
    // The exposure is another declaration now, and the one that was selected is not in the graph.
    opened.state.definitions = [definition(1, "command", "handler"), definition(2, "expose", "renamed", [1])];
    await refresh(opened);
    await headline(opened, "Flow · Exposure").waitFor();
    assert.equal(await opened.studio.locator("#graph-view").inputValue(), "flow");
    assert.equal(await pickerValue(opened.studio), "expose");
    assert.equal(await opened.studio.locator("#back").isDisabled(), true);
  });

  test("Refresh keeps a knot that was chosen on another page of its frame, and Back is to that page", async (t) => {
    const opened = await open(t, withListeners(40));
    const { studio } = opened;
    await flow(opened);
    await chooseKnot(studio, "route30");
    await headline(opened, "route30").waitFor();
    await refresh(opened);
    await headline(opened, "route30").waitFor();
    assert.equal(await studio.locator("#graph-view").inputValue(), "flow");
    await studio.locator("#back").click();
    await headline(opened, "Flow").waitFor();
    await studio
      .locator(".frame-pager span")
      .filter({ hasText: /^3 \/ 4$/ })
      .waitFor();
  });

  test("a knot that was chosen among knots is still chosen when the frame is another size, and the way back is the knots that were opened", async (t) => {
    const opened = await open(t, withListeners(16));
    const { studio } = opened;
    await flow(opened);
    await resize(opened, 1400);
    await knot(opened, "route11").waitFor();
    await knot(opened, "route03").click();
    await headline(opened, "route03").waitFor();
    // The knots that are not open are not in reach: the search finds the next one.
    await chooseKnot(studio, "route07");
    await headline(opened, "route07").waitFor();
    await resize(opened, 600);
    await studio
      .locator("#headline")
      .filter({ hasText: /^route07$/ })
      .waitFor();
    await studio.locator("#node-menu").waitFor({ state: "hidden" });
    // The way back is the knots that were opened before it.
    await studio.locator("#back").click();
    await headline(opened, "route03").waitFor();
    await studio.locator("#back").click();
    await headline(opened, "Flow").waitFor();
  });
});

describe("The rows of the sections of a knot lead to the knot that they name", { skip }, () => {
  let started: Awaited<ReturnType<typeof startBrowser>>;
  before(async () => {
    started = await startBrowser();
  });
  after(() => started?.browser.close());

  // An operation that emits an event and raises an error, a command that requires it, and an exposure that requires that.
  const operating = () => [
    {
      ...definition(1, "operation", "createRole"),
      events: [{ type: "RoleCreated" }],
      raises: [{ type: "Gone", expected: true }],
    },
    definition(2, "command", "handler", [1]),
    definition(3, "expose", "endpoint", [2]),
  ];
  const knot = (studio: Awaited<ReturnType<typeof openPage>>["studio"], name: string) =>
    studio.locator(".node:not(.inactive)").filter({ has: studio.locator(".node-name", { hasText: name }) });

  async function opened(t: Parameters<typeof openPage>[1]) {
    const page = await openPage(started, t, { definitions: operating() as ReturnType<typeof exposures> });
    const { studio } = page;
    await knot(studio, "endpoint").click();
    await knot(studio, "handler").click();
    await knot(studio, "createRole").click();
    await studio
      .locator("#headline")
      .filter({ hasText: /^createRole$/ })
      .waitFor();
    assert.equal(await studio.locator("#graph-view").inputValue(), "application");
    return studio;
  }

  for (const [name, view] of [
    ["RoleCreated", "behavior"],
    ["Gone", "behavior"],
  ] as const) {
    test(`${name}, a row of an operation in the Application, opens its knot in the ${view} view`, async (t) => {
      const studio = await opened(t);
      await studio.locator(`.node:not(.inactive) .section-row[data-knot-link] strong`, { hasText: name }).click();
      await studio
        .locator("#headline")
        .filter({ hasText: new RegExp(`^${name}$`) })
        .waitFor();
      assert.equal(await studio.locator("#graph-view").inputValue(), view);
      await studio.locator("#back").click();
      await studio
        .locator("#headline")
        .filter({ hasText: /^createRole$/ })
        .waitFor();
      assert.equal(await studio.locator("#graph-view").inputValue(), "application");
      await studio.locator("#back").click();
      await studio
        .locator("#headline")
        .filter({ hasText: /^handler$/ })
        .waitFor();
    });
  }

  test("Back restores the architecture knot and its camera from another view", async (t) => {
    const opened = await openPage(started, t, { definitions: operating() as ReturnType<typeof exposures> });
    const { studio, page } = opened;
    await knot(studio, "endpoint").click();
    await knot(studio, "handler").click();
    await knot(studio, "createRole").click();
    await studio
      .locator("#headline")
      .filter({ hasText: /^createRole$/ })
      .waitFor();
    await new Promise((resolve) => setTimeout(resolve, 1500));
    const original = (await knot(studio, "createRole").boundingBox())!;
    const stage = (await studio.locator("#stage").boundingBox())!;
    await page.mouse.move(stage.x + 24, stage.y + stage.height - 24);
    await page.mouse.down();
    await page.mouse.move(stage.x + 104, stage.y + stage.height - 64, { steps: 12 });
    await page.mouse.up();
    await studio.locator("#plus").click();
    await new Promise((resolve) => setTimeout(resolve, 1500));
    const before = (await knot(studio, "createRole").boundingBox())!;
    const zoom = await studio.locator("#zoom").innerText();
    assert.ok(Math.abs(before.x - original.x) > 10);
    await studio
      .locator(".node:not(.inactive) .section-row[data-knot-link] strong", { hasText: "RoleCreated" })
      .click();
    await studio
      .locator("#headline")
      .filter({ hasText: /^RoleCreated$/ })
      .waitFor();
    await studio.locator("#back").click();
    await studio
      .locator("#headline")
      .filter({ hasText: /^createRole$/ })
      .waitFor();
    await new Promise((resolve) => setTimeout(resolve, 1500));
    assert.equal(await studio.locator("#graph-view").inputValue(), "application");
    assert.equal(await studio.locator("#zoom").innerText(), zoom);
    const after = (await knot(studio, "createRole").boundingBox())!;
    for (const dimension of ["x", "y", "width", "height"] as const) {
      assert.ok(
        Math.abs(before[dimension] - after[dimension]) < 1,
        `${dimension}: ${before[dimension]} ${after[dimension]}`,
      );
    }
  });

  test("a row of a model that a node declares is a link to the knot of that node", async (t) => {
    const { studio } = await openPage(started, t, {
      definitions: [
        definition(1, "model", "Role"),
        { ...definition(2, "operation", "createRole"), models: [{ name: "Role", id: 1 }] },
        definition(3, "expose", "endpoint", [2]),
      ] as ReturnType<typeof exposures>,
    });
    await knot(studio, "endpoint").click();
    await knot(studio, "createRole").click();
    await studio
      .locator("#headline")
      .filter({ hasText: /^createRole$/ })
      .waitFor();
    const row = studio.locator(".node:not(.inactive) .section-row", { hasText: "Role" });
    assert.equal(await row.first().getAttribute("data-knot-link"), "n1");
    await row.first().click();
    await studio
      .locator("#headline")
      .filter({ hasText: /^Role$/ })
      .waitFor();
    // A model is no knot of the architecture: nothing starts a flow at it, so that the view that has its knot is Behavior's.
    assert.equal(await studio.locator("#graph-view").inputValue(), "behavior");
  });
});
