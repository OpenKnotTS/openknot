import { definition, openPage } from "./fixtures/blueprint-page.ts";
import { pickerValue } from "./fixtures/blueprint-picker.ts";
import { chooseKnot, searchField, searchFor } from "./fixtures/blueprint-search.ts";
import { skip, startBrowser } from "./fixtures/host-page.ts";
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";

type Definition = ReturnType<typeof definition>;
const operation = (id: number, name: string, extra: object = {}) =>
  ({ ...definition(id, "operation", name), ...extra }) as unknown as Definition;

describe("The search is in the graph, and finds the knots of the view that is shown", { skip }, () => {
  let started: Awaited<ReturnType<typeof startBrowser>>;
  before(async () => {
    started = await startBrowser();
  });
  after(() => started?.browser.close());

  type Opened = Awaited<ReturnType<typeof openPage>>;

  // A model and three operations that use it, an exposure of a command, and a guard of the exposure.
  const definitions = () => [
    definition(1, "model", "Activity"),
    operation(2, "create", { models: [{ name: "Activity", id: 1 }], events: [{ type: "Created" }] }),
    operation(3, "rename", {
      models: [{ name: "Activity", id: 1 }],
      raises: [{ type: "Taken", expected: true }, { type: "Gone" }],
    }),
    operation(4, "remove", { models: [{ name: "Activity", id: 1 }] }),
    definition(5, "command", "handler", [2]),
    definition(6, "guard", "access"),
    definition(7, "expose", "endpoint", [6, 5]),
  ];

  const headline = (opened: Opened, name: string) =>
    opened.studio
      .locator("#headline")
      .filter({ hasText: new RegExp(`^${name}$`) })
      .waitFor();

  test("the page has no sidebar of components, and its search is over the graph", async (t) => {
    const opened = await openPage(started, t, { definitions: definitions() });
    const { studio } = opened;
    assert.equal(await studio.locator("#arch-nav").count(), 0);
    assert.equal(await studio.locator("#nav-toggle").count(), 0);
    assert.equal(await studio.getByText("Components", { exact: true }).count(), 0);
    assert.equal(await studio.locator("#workspace #search-query").count(), 1);
    // The graph takes the width of the page, left of nothing but the panel of the Plan when it is open.
    const [body, workspace] = await Promise.all([
      studio.locator("#studio-body").boundingBox(),
      studio.locator("#workspace").boundingBox(),
    ]);
    assert.equal(workspace!.x, body!.x);
    assert.equal(workspace!.width, body!.width);
  });

  test("a port is found by the name of the plug that serves it", async (t) => {
    const plug = { ...definition(8, "plug", "adapter"), references: [7] };
    const { studio } = await openPage(started, t, { definitions: [...definitions(), plug] });
    const names = await searchFor(studio, "adapter");
    assert.ok((await names.allInnerTexts()).includes("endpoint"));
  });

  test("a knot that is typed in the search and chosen is focused where it is, in the view that is shown, and the view stays", async (t) => {
    const opened = await openPage(started, t, { definitions: definitions() });
    const { studio } = opened;
    await studio.locator("#graph-view").selectOption("behavior");
    await headline(opened, "Behavior · Operation");

    await chooseKnot(studio, "rename");
    await headline(opened, "rename");
    await studio.locator(".node.selected .node-name", { hasText: "rename" }).waitFor();
    assert.equal(await studio.locator("#graph-view").inputValue(), "behavior");
    assert.equal(await pickerValue(studio), "operation");
    // The search is done: it is empty, and its results are closed.
    assert.equal(await searchField(studio).inputValue(), "");
    assert.equal(await studio.locator("#search-results").isHidden(), true);
  });

  test("the results are the knots that match, the knots that start with the words lead, and Enter chooses the first", async (t) => {
    const opened = await openPage(started, t, { definitions: definitions() });
    const { studio } = opened;
    await studio.locator("#graph-view").selectOption("behavior");
    await headline(opened, "Behavior · Operation");

    assert.equal((await (await searchFor(studio, "rem")).allInnerTexts())[0], "remove");
    assert.deepEqual(await (await searchFor(studio, "nothing like it")).allInnerTexts(), []);
    assert.equal(await studio.locator("#search-results .result-note").innerText(), "No matching knots");

    await searchField(studio).fill("rem");
    await searchField(studio).press("Enter");
    await headline(opened, "remove");
    assert.equal(await searchField(studio).inputValue(), "");
  });

  test("Escape empties the search and closes its results, and so does its clear button", async (t) => {
    const opened = await openPage(started, t, { definitions: definitions() });
    const { studio } = opened;
    const results = studio.locator("#search-results");

    await searchFor(studio, "rem");
    assert.equal(await results.isHidden(), false);
    await searchField(studio).press("Escape");
    assert.equal(await searchField(studio).inputValue(), "");
    assert.equal(await results.isHidden(), true);

    await searchFor(studio, "rem");
    await studio.locator("#search-clear").click();
    assert.equal(await searchField(studio).inputValue(), "");
    assert.equal(await results.isHidden(), true);
  });

  test("matching names show their source and the kind appears once", async (t) => {
    const { studio } = await openPage(started, t, {
      definitions: [definition(1, "error", "Unavailable", [], 12), definition(2, "error", "Unavailable", [], 27)],
    });
    await studio.locator("#graph-view").selectOption("behavior");
    await searchFor(studio, "Unavailable");
    const details = await studio.locator(".search-item span").allInnerTexts();
    assert.equal(details.length, 2);
    assert.ok(details.every((detail) => detail.startsWith("Error · Behavior · ")));
    assert.deepEqual(details.map((detail) => detail.split(":").at(-1)).sort(), ["12", "27"]);
  });

  test("search can be dismissed, resumed and continued beyond the first 40 matches", async (t) => {
    const opened = await openPage(started, t, {
      definitions: Array.from({ length: 45 }, (_, i) => definition(i + 1, "expose", `endpoint${i}`)),
    });
    const { studio } = opened;
    const results = studio.locator("#search-results");
    const names = await searchFor(studio, "endpoint");
    assert.equal(await names.count(), 40);
    await studio.locator("#stage").click({ position: { x: 400, y: 140 } });
    assert.equal(await results.isHidden(), true);
    await searchField(studio).focus();
    await results.getByText("Show more results").click();
    assert.equal(await names.count(), 45);
    await names.last().click();
    await headline(opened, "endpoint9");
  });

  test("Back from a knot that is found by the search returns to the knot that holds it", async (t) => {
    const opened = await openPage(started, t, { definitions: definitions() });
    const { studio } = opened;
    await studio.locator("#graph-view").selectOption("behavior");
    await headline(opened, "Behavior · Operation");

    await studio.locator("#group-by-model").check();
    await chooseKnot(studio, "remove");
    await headline(opened, "remove");
    await studio.locator("#back").click();
    await headline(opened, "Activity");

    // In the Application the knots below an exposure are found by the search, and are chosen with the exposure behind them.
    await studio.locator("#graph-view").selectOption("application");
    await studio.locator("#headline").filter({ hasText: "flow" }).waitFor();
    await chooseKnot(studio, "handler");
    await headline(opened, "handler");
    await studio.locator("#back").click();
    await headline(opened, "endpoint");
  });

  test("a knot of another page of its frame is found, and its frame is turned to that page", async (t) => {
    const exposures = Array.from({ length: 40 }, (_, i) =>
      definition(i + 1, "expose", `route${String(i).padStart(2, "0")}`),
    );
    const opened = await openPage(started, t, {
      definitions: [...exposures, definition(900, "listener", "onOne"), definition(901, "listener", "onTwo")],
    });
    const { studio } = opened;
    await studio.locator("#graph-view").selectOption("flow");
    await headline(opened, "Flow · Exposure");
    await studio.locator(".node:not(.inactive)", { hasText: "route11" }).waitFor();

    await chooseKnot(studio, "route30");
    await headline(opened, "route30");
    assert.equal(await studio.locator("#graph-view").inputValue(), "flow");
    await studio.locator(".node.selected .node-name", { hasText: "route30" }).waitFor();
  });
});
