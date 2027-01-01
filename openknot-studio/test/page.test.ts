import { definition, openPage } from "./fixtures/blueprint-page.ts";
import { choosePick } from "./fixtures/blueprint-picker.ts";
import { chooseKnot, searchFor } from "./fixtures/blueprint-search.ts";
import { skip, startBrowser } from "./fixtures/host-page.ts";
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";

describe("A declaration that nothing connects is a knot of the page", { skip }, () => {
  let started: Awaited<ReturnType<typeof startBrowser>>;
  before(async () => {
    started = await startBrowser();
  });
  after(() => started?.browser.close());

  test("it is drawn in Behavior, under Models, and the search finds it and focuses it", async (t) => {
    // A model that no operation uses, and an operation that has no model.
    const opened = await openPage(started, t, {
      definitions: [definition(1, "model", "Organization"), definition(2, "operation", "create")],
    });
    const { studio } = opened;
    await studio.locator("#graph-view").selectOption("behavior");
    await choosePick(studio, "model");
    await studio
      .locator("#headline")
      .filter({ hasText: /^Behavior · Model$/ })
      .waitFor();
    await studio
      .locator(".node .node-name", { hasText: /^Organization$/ })
      .first()
      .waitFor();
    assert.deepEqual(await (await searchFor(studio, "organi")).allInnerTexts(), ["Organization"]);
    await chooseKnot(studio, "Organization");
    await studio
      .locator(".node.selected .node-name", { hasText: /^Organization$/ })
      .first()
      .waitFor();
  });
});
