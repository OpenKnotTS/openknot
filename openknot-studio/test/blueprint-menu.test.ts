import { definition, openPage, skip, startBrowser } from "./fixtures/blueprint-page.ts";
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";

// An exposure that requires a guard and a command, with the lines of the declaration that the preview shows.
const definitions = [
  definition(1, "expose", "endpoint", [2, 3], 5),
  definition(2, "guard", "access"),
  definition(3, "command", "handler"),
];

describe("What the user attaches in the menu", { skip }, () => {
  let started: Awaited<ReturnType<typeof startBrowser>>;
  before(async () => {
    started = await startBrowser();
  });
  after(() => started?.browser.close());

  const open = (t: Parameters<typeof openPage>[1], options: Partial<Parameters<typeof openPage>[2]> = {}) =>
    openPage(started, t, { definitions, ...options });
  const card = (studio: Awaited<ReturnType<typeof open>>["studio"], name: string) =>
    studio.locator(".node:not(.inactive)").filter({ has: studio.locator(".node-name", { hasText: name }) });
  /** The text that the host has of the last context, and the attachments that it says. */
  const told = (state: Awaited<ReturnType<typeof open>>["state"]) => {
    const last = state.contexts.at(-1);
    return {
      text: last?.content?.map((block) => (block.type === "text" ? block.text : "")).join("\n") ?? "",
      attachments: (last?.structuredContent?.attachments ?? []) as Record<string, unknown>[],
    };
  };
  /** Select the lines of the declaration that are in the preview, from the first to the second. */
  const select = (studio: Awaited<ReturnType<typeof open>>["studio"]) =>
    studio.locator("#source-code").evaluate((code) => {
      const [first, second] = code.querySelectorAll(".source-line-text");
      const range = document.createRange();
      range.setStart(first!.firstChild!, 0);
      range.setEnd(second!.firstChild!, 3);
      getSelection()!.removeAllRanges();
      getSelection()!.addRange(range);
    });

  test("a card has Comment, Explain and Analyze, and selected code has Comment and Explain", async (t) => {
    const { studio, page } = await open(t);
    await card(studio, "endpoint").click({ button: "right" });
    assert.deepEqual(await studio.getByRole("menuitem").allInnerTexts(), ["Comment", "Explain", "Analyze"]);
    await page.keyboard.press("Escape");
    await card(studio, "endpoint").click();
    await studio.locator("#source-toggle").click();
    await studio.locator("#source-code .source-line").first().waitFor();
    await select(studio);
    await studio.locator("#source-code .source-line-text").first().click({ button: "right" });
    assert.deepEqual(await studio.getByRole("menuitem").allInnerTexts(), ["Comment", "Explain"]);
  });

  test("a comment is written in the menu, and is added with the card that it is about", async (t) => {
    const { studio, state } = await open(t);
    await card(studio, "endpoint").click({ button: "right" });
    await studio.getByRole("menuitem", { name: "Comment" }).click();
    await studio.locator("#menu-comment-input").fill("Rename this exposure.");
    await studio.locator("#menu-comment-input").press("Enter");
    await studio.locator("#attachments-badge").filter({ hasText: "1 attachment" }).waitFor();
    assert.equal(await studio.locator("#node-menu").isHidden(), true);
    assert.equal(state.contexts.length, 1);
    assert.match(told(state).text, /Comment on Exposure endpoint \(app\.ts:5\): Rename this exposure\./);
    assert.deepEqual(told(state).attachments, [
      {
        action: "comment",
        subject: { kind: "card", type: "Exposure", name: "endpoint", place: "app.ts:5" },
        comment: "Rename this exposure.",
      },
    ]);
    // A comment that says nothing is not added.
    await card(studio, "endpoint").click({ button: "right" });
    await studio.getByRole("menuitem", { name: "Comment" }).click();
    await studio.locator("#menu-comment-input").press("Enter");
    assert.equal(state.contexts.length, 1);
  });

  test("the keys that move among the items leave the caret of the comment field its own", async (t) => {
    const { studio } = await open(t);
    await card(studio, "endpoint").click({ button: "right" });
    await studio.getByRole("menuitem", { name: "Comment" }).click();
    const field = studio.locator("#menu-comment-input");
    await field.fill("ward");
    await field.press("Home");
    await field.pressSequentially("up");
    assert.equal(await field.inputValue(), "upward");
    await field.press("End");
    await field.pressSequentially("s");
    assert.equal(await field.inputValue(), "upwards");
    // The menu is still where it was: its items are not moved to.
    assert.equal(await studio.locator("#node-menu").isVisible(), true);
  });

  test("Explain and Analyze add what is asked, and every update is the whole list", async (t) => {
    const { studio, state } = await open(t);
    await card(studio, "endpoint").click({ button: "right" });
    await studio.getByRole("menuitem", { name: "Explain" }).click();
    await studio.locator("#attachments-badge").filter({ hasText: "1 attachment" }).waitFor();
    assert.match(told(state).text, /Explain Exposure endpoint \(app\.ts:5\)\nExplain what this unit does/);
    await card(studio, "endpoint").click({ button: "right" });
    await studio.getByRole("menuitem", { name: "Analyze" }).click();
    await studio.locator("#attachments-badge").filter({ hasText: "2 attachments" }).waitFor();
    assert.equal(state.contexts.length, 2);
    assert.deepEqual(
      told(state).attachments.map(({ action }) => action),
      ["explain", "analyze"],
    );
    assert.match(told(state).text, /Attachments pending in Studio \(2\)/);
    assert.match(told(state).text, /Analyze Exposure endpoint \(app\.ts:5\)\nAnalyze this unit/);
    // The context is not a message: nothing is sent to the conversation.
    assert.equal(state.messages.length, 0);
  });

  test("selected code is explained or commented with its file and lines", async (t) => {
    const { studio, state } = await open(t);
    await card(studio, "endpoint").click();
    await studio.locator("#source-toggle").click();
    await studio.locator("#source-code .source-line").first().waitFor();
    await select(studio);
    await studio.locator("#source-code .source-line-text").first().click({ button: "right" });
    await studio.getByRole("menuitem", { name: "Explain" }).click();
    await studio.locator("#attachments-badge").filter({ hasText: "1 attachment" }).waitFor();
    const [explained] = told(state).attachments;
    assert.deepEqual(explained?.subject, {
      kind: "code",
      path: "app.ts",
      line: 5,
      endLine: 6,
      text: "const endpoint = expose({\n  r",
    });
    assert.match(told(state).text, /Explain code in app\.ts:5-6\nExplain what this code does/);
    await select(studio);
    await studio.locator("#source-code .source-line-text").first().click({ button: "right" });
    await studio.getByRole("menuitem", { name: "Comment" }).click();
    await studio.locator("#menu-comment-input").fill("Why a block?");
    await studio.locator("#menu-comment-input").press("Enter");
    await studio.locator("#attachments-badge").filter({ hasText: "2 attachments" }).waitFor();
    assert.match(told(state).text, /Comment on code in app\.ts:5-6: Why a block\?/);
  });

  test("the badge lists what waits, each can be removed, and Clear all empties it, each told to the host", async (t) => {
    const { studio, state } = await open(t);
    for (const name of ["Explain", "Analyze"]) {
      await card(studio, "endpoint").click({ button: "right" });
      await studio.getByRole("menuitem", { name }).click();
    }
    await studio.locator("#attachments-badge").filter({ hasText: "2 attachments" }).waitFor();
    assert.equal(await studio.locator("#attachments-list").isHidden(), true);
    await studio.locator("#attachments-badge").click();
    assert.equal(await studio.locator("#attachments-list .attachment").count(), 2);
    await studio.getByRole("button", { name: /^Remove Explain/ }).click();
    await studio.locator("#attachments-badge").filter({ hasText: "1 attachment" }).waitFor();
    assert.equal(state.contexts.length, 3);
    assert.deepEqual(
      told(state).attachments.map(({ action }) => action),
      ["analyze"],
    );
    await studio.getByRole("button", { name: "Clear all" }).click();
    await studio.locator("#attachments-badge").waitFor({ state: "hidden" });
    assert.equal(state.contexts.length, 4);
    assert.deepEqual(told(state).attachments, []);
    assert.equal(told(state).text, "");
  });

  test("a host that takes no context leaves the items disabled, with the reason, and is told nothing", async (t) => {
    for (const exactly of [
      { serverTools: {}, message: { text: {} } },
      { serverTools: {}, updateModelContext: {} },
    ]) {
      const { studio, state } = await open(t, { exactly });
      await card(studio, "endpoint").click({ button: "right" });
      for (const item of await studio.getByRole("menuitem").all()) {
        assert.equal(await item.isDisabled(), true);
        assert.equal(await item.getAttribute("title"), "The host does not take context from the page.");
      }
      assert.equal(state.contexts.length, 0);
    }
  });

  test("a host that does not take the context says why, and the attachment waits", async (t) => {
    const { studio } = await open(t, { contextError: "the context is full" });
    await card(studio, "endpoint").click({ button: "right" });
    await studio.getByRole("menuitem", { name: "Explain" }).click();
    await studio
      .locator("#notice")
      .filter({ hasText: "The host did not take the attachments as context: " })
      .filter({ hasText: "the context is full" })
      .waitFor();
    await studio.locator("#attachments-badge").filter({ hasText: "1 attachment" }).waitFor();
  });
});
