import { definition, openPage, skip, startBrowser } from "./fixtures/blueprint-page.ts";
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";

/** Exposures that nothing requires, so that each is a root of its view. */
const exposures = (count: number) =>
  Array.from({ length: count }, (_, i) => definition(i + 1, "expose", `route${String(i).padStart(2, "0")}`));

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
    studio.locator("#headline").filter({ hasText: typeof name === "string" ? new RegExp(`^${name}$`) : name });
  const card = ({ studio }: Opened, name: string) =>
    studio.locator(".node:not(.inactive)").filter({ has: studio.locator(".node-name", { hasText: name }) });
  const flow = async (opened: Opened) => {
    await opened.studio.locator("#graph-view").selectOption("flow");
    await headline(opened, "Flow").waitFor();
  };
  /** The height of the frame that the page is shown in, which is what the view that fits the cards is of. */
  const resize = ({ page }: Opened, height: number) =>
    page.evaluate((value) => void (document.querySelector("iframe")!.style.height = `${value}px`), height);
  const refresh = async ({ studio }: Opened) => {
    await studio.locator("#refresh").click();
    await studio.locator("#refresh:enabled").waitFor();
  };

  // A command that an exposure requires.
  const flowing = () => [definition(1, "command", "handler"), definition(2, "expose", "endpoint", [1])];

  test("Refresh keeps the category that is shown, and the card that is selected in it", async (t) => {
    const opened = await open(t, flowing());
    await flow(opened);
    await card(opened, "endpoint").click();
    await headline(opened, "endpoint").waitFor();
    await refresh(opened);
    await headline(opened, "endpoint").waitFor();
    assert.equal(await opened.studio.locator("#graph-view").inputValue(), "flow");
    // The way back is the one that it was: the overview of the category.
    await opened.studio.locator("#back").click();
    await headline(opened, "Flow").waitFor();
  });

  test("Refresh keeps the kind that is picked, and a card that the view has lost leaves nothing selected there", async (t) => {
    const opened = await open(t, flowing());
    await flow(opened);
    await opened.studio.locator("#kind-picker").selectOption("expose");
    await card(opened, "endpoint").click();
    await headline(opened, "endpoint").waitFor();
    // The exposure is another declaration now, and the one that was selected is not in the graph.
    opened.state.definitions = [definition(1, "command", "handler"), definition(2, "expose", "renamed", [1])];
    await refresh(opened);
    await headline(opened, "Flow · Exposure").waitFor();
    assert.equal(await opened.studio.locator("#graph-view").inputValue(), "flow");
    assert.equal(await opened.studio.locator("#kind-picker").inputValue(), "expose");
    assert.equal(await opened.studio.locator("#back").isDisabled(), true);
  });

  test("Refresh keeps a card that was chosen in an open group, with the group to go back to", async (t) => {
    const opened = await open(t, exposures(40));
    const { studio } = opened;
    await flow(opened);
    await card(opened, "Exposures (40)").click();
    await studio.locator("#group-panel .member").filter({ hasText: "route37" }).click();
    await headline(opened, "route37").waitFor();
    await refresh(opened);
    await headline(opened, "route37").waitFor();
    assert.equal(await studio.locator("#graph-view").inputValue(), "flow");
    await studio.locator("#back").click();
    await studio.locator("#group-panel").waitFor();
    assert.equal(await studio.locator("#headline").innerText(), "Exposures (40)");
  });

  test("a card that was chosen in a group is still chosen when the group goes away", async (t) => {
    const opened = await open(t, exposures(16));
    const { studio } = opened;
    await flow(opened);
    await card(opened, "Exposures (16)").click();
    await studio.locator("#group-panel .member").filter({ hasText: "route05" }).click();
    await headline(opened, "route05").waitFor();
    await resize(opened, 1400);
    await card(opened, "route05").waitFor();
    await headline(opened, "route05").waitFor();
    assert.equal(await studio.locator("#group-panel").isHidden(), true);
    // What was the group is not on the way back any more, which is to the overview of the category.
    await studio.locator("#back").click();
    await headline(opened, "Flow").waitFor();
    assert.equal(await studio.locator("#back").isDisabled(), true);
  });

  test("a card that was chosen among cards is still chosen when they become a group, and the group is on the way back", async (t) => {
    const opened = await open(t, exposures(16));
    const { studio } = opened;
    await flow(opened);
    await resize(opened, 1400);
    await card(opened, "route15").waitFor();
    await card(opened, "route03").click();
    await headline(opened, "route03").waitFor();
    // The cards that are not open are not in reach: the navigator finds the next one.
    await studio.locator("#components-query").fill("route07");
    await studio
      .locator("#components-results")
      .getByRole("button", { name: /route07/ })
      .click();
    await headline(opened, "route07").waitFor();
    await resize(opened, 600);
    await studio
      .locator("#headline")
      .filter({ hasText: /^route07$/ })
      .waitFor();
    await studio.locator("#node-menu").waitFor({ state: "hidden" });
    // The way back is the cards that were opened before it, and the group that holds them now.
    await studio.locator("#back").click();
    await headline(opened, "route03").waitFor();
    await studio.locator("#back").click();
    await studio.locator("#group-panel").waitFor();
    assert.equal(await studio.locator("#headline").innerText(), "Exposures (16)");
    assert.equal(await studio.locator("#group-panel .member").count(), 16);
    await studio.locator("#back").click();
    await headline(opened, "Flow").waitFor();
  });
});

describe("The rows of the sections of a card lead to the card that they name", { skip }, () => {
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
  const card = (studio: Awaited<ReturnType<typeof openPage>>["studio"], name: string) =>
    studio.locator(".node:not(.inactive)").filter({ has: studio.locator(".node-name", { hasText: name }) });

  async function opened(t: Parameters<typeof openPage>[1]) {
    const page = await openPage(started, t, { definitions: operating() as ReturnType<typeof exposures> });
    const { studio } = page;
    await card(studio, "endpoint").click();
    await card(studio, "handler").click();
    await card(studio, "createRole").click();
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
    test(`${name}, a row of an operation in the Application, opens its card in the ${view} view`, async (t) => {
      const studio = await opened(t);
      await studio.locator(`.node:not(.inactive) .section-row[data-card-link] strong`, { hasText: name }).click();
      await studio
        .locator("#headline")
        .filter({ hasText: new RegExp(`^${name}$`) })
        .waitFor();
      assert.equal(await studio.locator("#graph-view").inputValue(), view);
    });
  }

  test("a row of a model that a node declares is a link to the card of that node", async (t) => {
    const { studio } = await openPage(started, t, {
      definitions: [
        definition(1, "model", "Role"),
        { ...definition(2, "operation", "createRole"), models: [{ name: "Role", id: 1 }] },
        definition(3, "expose", "endpoint", [2]),
      ] as ReturnType<typeof exposures>,
    });
    await card(studio, "endpoint").click();
    await card(studio, "createRole").click();
    await studio
      .locator("#headline")
      .filter({ hasText: /^createRole$/ })
      .waitFor();
    const row = studio.locator(".node:not(.inactive) .section-row", { hasText: "Role" });
    assert.equal(await row.first().getAttribute("data-card-link"), "n1");
    await row.first().click();
    await studio
      .locator("#headline")
      .filter({ hasText: /^Role$/ })
      .waitFor();
    // The card of a node is in the architecture, which is preferred to the other views: the view stays.
    assert.equal(await studio.locator("#graph-view").inputValue(), "application");
  });
});
