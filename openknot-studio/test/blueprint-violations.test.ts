import { declaring, definition, openPage } from "./fixtures/blueprint-page.ts";
import { opens } from "./fixtures/blueprint-scene.ts";
import { skip, startBrowser } from "./fixtures/host-page.ts";
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";

// A command that throws an error, as the analyzer records it, in a section of its own, and one that throws nothing.
const locked = definition(1, "error", "Locked");
const closing = declaring(definition(2, "command", "closing"), { throws: [1] });
const quiet = definition(3, "command", "quiet");
// A command that runs an operation and publishes nothing of it, and saves nothing.
const opening = {
  ...definition(4, "operation", "openAccount"),
  events: [{ type: "Opened" }],
  changes: true,
} as unknown as ReturnType<typeof definition>;
const dropping = declaring(definition(5, "command", "dropping"), { requirements: [4] });

describe("Violations in the graph", { skip }, () => {
  let started: Awaited<ReturnType<typeof startBrowser>>;
  before(async () => {
    started = await startBrowser();
  });
  after(() => started?.browser.close());

  test("it is not there when nothing is thrown", async (t) => {
    const { studio } = await openPage(started, t, { definitions: [locked, quiet] });
    await studio.locator("#headline").waitFor();
    assert.equal(await studio.locator("#violations").isHidden(), true);
  });

  test("the list stays beside the graph heading when the view changes", async (t) => {
    const { studio } = await openPage(started, t, { definitions: [locked, closing, quiet] });
    const panel = studio.locator("#violations");
    await panel.waitFor();
    assert.equal(await studio.locator("#violations-title").textContent(), "Violations 1");
    assert.deepEqual(await studio.locator("#violations-list .violation").allInnerTexts(), ["closing throws Locked"]);
    const [violations, layer] = await Promise.all([panel.boundingBox(), studio.locator(".hud-left").boundingBox()]);
    assert.ok(violations && layer);
    assert.ok(layer.x + layer.width <= violations.x);

    await studio.locator("#graph-view").selectOption("flow");
    await studio.locator("#headline").filter({ hasText: "Flow" }).waitFor();
    assert.equal(await panel.isVisible(), true);
    const [again, flow] = await Promise.all([panel.boundingBox(), studio.locator(".hud-left").boundingBox()]);
    assert.ok(again && flow);
    assert.ok(flow.x + flow.width <= again.x);
  });

  test("what a handler leaves unhandled is a section of its own, before what is thrown, and a row opens the handler", async (t) => {
    const opened = await openPage(started, t, { definitions: [locked, closing, opening, dropping] });
    const panel = opened.studio.locator("#violations");
    await panel.waitFor();
    assert.equal(await opened.studio.locator("#violations-title").textContent(), "Violations 3");
    assert.deepEqual(await panel.locator("h3").allInnerTexts(), ["Unhandled 2", "Thrown 1"]);
    assert.deepEqual(await panel.locator(".violation").allInnerTexts(), [
      "dropping does not publish Opened",
      "dropping does not persist openAccount",
      "closing throws Locked",
    ]);
    await panel.locator(".violation").first().click();
    await opens(opened, "dropping");
  });

  test("a row opens its knot over a file that is open, also the knot that the file was opened from", async (t) => {
    const opened = await openPage(started, t, { definitions: [locked, closing, quiet] });
    const { studio } = opened;
    const row = studio.locator("#violations .violation");
    const file = studio.locator("#file-view");
    await row.click();
    await opens(opened, "closing");
    await studio.locator("#source-toggle").click();
    await studio.locator("#source-code .source-line").first().click();
    await file.waitFor();
    await row.click();
    await file.waitFor({ state: "hidden" });
    await opens(opened, "closing");
  });

  test("a row opens the node that throws", async (t) => {
    const opened = await openPage(started, t, { definitions: [locked, closing, quiet] });
    await opened.studio.locator("#violations .violation").click();
    await opens(opened, "closing");
  });
});
