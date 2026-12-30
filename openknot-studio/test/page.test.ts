import { definition, openPage, skip, startBrowser } from "./fixtures/blueprint-page.ts";
import { choosePick } from "./fixtures/blueprint-picker.ts";
import { chooseKnot, searchFor } from "./fixtures/blueprint-search.ts";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { after, before, describe, test } from "node:test";

test("the page template is the Blueprint, with the picker and Refresh of the host among its controls", async () => {
  const shell = await readFile(new URL("../src/ui/studio.html", import.meta.url), "utf8");
  const partials = await Promise.all(
    [...shell.matchAll(/<!-- include (\S+) -->/g)].map(([, path]) =>
      readFile(new URL(`../src/ui/${path}`, import.meta.url), "utf8"),
    ),
  );
  const template = [shell, ...partials].join("\n");

  // The categories and the kinds of a category are filled in by the page, from its texts, so the template has no option of them.
  assert.doesNotMatch(template, /<select id="(graph-view|kind-picker)"[^>]*>\s*<option/);
  for (const id of [
    "application",
    "refresh",
    "graph-view",
    "kind-picker",
    "back",
    "overview",
    "source-preview",
    "plan-toggle",
    "review-visibility",
    "review-status-filters",
    "node-menu",
  ]) {
    assert.equal(template.split(`id="${id}"`).length, 2, id);
  }
  // Plan is the entry point in the header.
  assert.doesNotMatch(template, /change-toggle/);
  assert.match(template, /<!-- script -->/);
  assert.doesNotMatch(template, /User Management|DEMO DATA|DEMO FILE/);
});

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
