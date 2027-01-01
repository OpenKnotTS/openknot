import { texts } from "../src/texts/index.ts";
import { resize } from "./fixtures/blueprint-frames.ts";
import { declaring, definition, openPage } from "./fixtures/blueprint-page.ts";
import { sceneAtRest } from "./fixtures/blueprint-scene.ts";
import { skip, startBrowser } from "./fixtures/host-page.ts";
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";

// An exposure that requires a guard and a command, with the lines of the declaration that the preview shows.
const definitions = [
  declaring(definition(1, "expose", "endpoint", [], 5), { guards: [2], handler: [3] }),
  definition(2, "guard", "access"),
  definition(3, "command", "handler"),
];

describe("What the menu asks the chat", { skip }, () => {
  let started: Awaited<ReturnType<typeof startBrowser>>;
  before(async () => {
    started = await startBrowser();
  });
  after(() => started?.browser.close());

  const open = (t: Parameters<typeof openPage>[1], options: Partial<Parameters<typeof openPage>[2]> = {}) =>
    openPage(started, t, { definitions, ...options });
  type Studio = Awaited<ReturnType<typeof open>>["studio"];
  const knot = (studio: Studio, name: string) =>
    studio.locator(".node:not(.inactive)").filter({ has: studio.locator(".node-name", { hasText: name }) });
  /** Waits for what a test of the page cannot await: the host answers, and the page shows it. */
  const until = async (done: () => boolean) => {
    for (let waited = 0; waited < 8000 && !done(); waited += 50) {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    assert.ok(done(), "not done in time");
  };
  /** The messages that the host was sent, as the blocks of each. */
  const sent = (state: Awaited<ReturnType<typeof open>>["state"]) => state.messages.map(({ content }) => content);
  /** Select the lines of the declaration that are in the preview, from the first to the second. */
  const select = (studio: Studio) =>
    studio.locator("#source-code").evaluate((code) => {
      const [first, second] = code.querySelectorAll(".source-line-text");
      const range = document.createRange();
      range.setStart(first!.firstChild!, 0);
      range.setEnd(second!.firstChild!, 3);
      getSelection()!.removeAllRanges();
      getSelection()!.addRange(range);
    });

  const ask = async (studio: Studio, name: string, action: string) => {
    await knot(studio, name).first().click({ button: "right" });
    await studio.getByRole("menuitem", { name: action }).click();
  };
  /** Write a question in the field of the menu, and take it to the chat. */
  const write = async (studio: Studio, question: string) => {
    await studio.locator("#ask-question").fill(question);
    await studio.locator("#ask-question").press("Enter");
  };
  /** Open the menu on lines of the preview, which is open. */
  const openCodeMenu = async (studio: Studio) => {
    await select(studio);
    await studio.locator("#source-code .source-line-text").first().click({ button: "right" });
  };
  const openCode = async (studio: Studio) => {
    await knot(studio, "endpoint").click();
    await studio.locator("#source-toggle").click();
    await studio.locator("#source-code .source-line").first().waitFor();
    await openCodeMenu(studio);
  };

  test("a knot, one that a flow goes on from, and selected code have what the chat can be asked of them", async (t) => {
    const { studio, page } = await open(t);
    const items = () => studio.getByRole("menuitem").allInnerTexts();
    await knot(studio, "endpoint").click({ button: "right" });
    assert.deepEqual(await items(), ["Add to chat", "Ask", "Explain", "Narrate"]);
    await page.keyboard.press("Escape");
    await openCode(studio);
    assert.deepEqual(await items(), ["Add to chat", "Ask", "Explain"]);
    await page.keyboard.press("Escape");
    // The code has the focus that the menu took.
    await studio.locator("#source-pre:focus").waitFor();
    await knot(studio, "access").click({ button: "right" });
    assert.deepEqual(await items(), ["Add to chat", "Ask", "Explain"]);
  });

  test("what is asked of a knot, of its flow and of code is said in the chat, by what the chat finds them by", async (t) => {
    const { studio, state } = await open(t);
    const text = async (count: number) => {
      await until(() => state.messages.length === count);
      const { role, content } = state.messages.at(-1)!;
      assert.equal(role, "user");
      return content.map((block) => (block.type === "text" ? block.text : "")).join("");
    };
    await ask(studio, "endpoint", "Explain");
    assert.match(await text(1), /^Explain what this does .*Exposure endpoint \(app\.ts:5\)$/);
    await ask(studio, "endpoint", "Ask");
    await write(studio, " Who may call it? ");
    assert.equal(await text(2), "Who may call it?\n\nAbout the Exposure endpoint (app.ts:5)\n");
    await ask(studio, "endpoint", "Narrate");
    assert.equal(await text(3), "Narrate on the graph the flow from the Exposure endpoint (app.ts:5)");
    await openCode(studio);
    await studio.getByRole("menuitem", { name: "Explain" }).click();
    assert.equal((await text(4)).split(": ").at(-1), "code in app.ts:5-6\n```\nconst endpoint = expose({\n  r\n```");
  });

  test("a host that takes files is sent the request as a file, with no more than a word beside it", async (t) => {
    const { studio, state } = await open(t, { capabilities: { message: { text: {}, resource: {} } } });
    const file = (name: string, text: string) => ({
      type: "resource",
      resource: { uri: `openknot-studio://chat/${name}.md`, mimeType: "text/markdown", text },
    });
    const { words } = texts.attachments;
    const endpoint = "Exposure endpoint (app.ts:5)";
    await ask(studio, "endpoint", "Narrate");
    await until(() => state.messages.length === 1);
    await ask(studio, "endpoint", "Ask");
    await write(studio, "Who may call it?");
    await until(() => state.messages.length === 2);
    await ask(studio, "endpoint", "Ask");
    await studio.getByRole("button", { name: texts.attachments.add }).click();
    await until(() => state.messages.length === 3);
    await openCode(studio);
    await studio.getByRole("menuitem", { name: "Explain" }).click();
    await until(() => state.messages.length === 4);
    await openCodeMenu(studio);
    await studio.getByRole("menuitem", { name: "Add to chat" }).click();
    await until(() => state.messages.length === 5);
    await ask(studio, "access", "Add to chat");
    await until(() => state.messages.length === 6);
    const code = texts.attachments.code("app.ts", 5, 6, "const endpoint = expose({\n  r");
    assert.deepEqual(sent(state), [
      [{ type: "text", text: "Narrate" }, file("endpoint", words.narrate(endpoint))],
      [{ type: "text", text: "Ask" }, file("endpoint", words.ask(endpoint, "Who may call it?"))],
      // With nothing written only the knot goes, for the user to write in the chat.
      [file("endpoint", words.ask(endpoint, ""))],
      [{ type: "text", text: "Explain" }, file("app.ts", words.explain(code))],
      // Add to chat takes the code, or the knot, there at once.
      [file("app.ts", words.ask(code, ""))],
      [file("access", words.ask("Guard access (app.ts:2)", ""))],
    ]);
  });

  test("a question is written where the menu is, of what it was opened on, and nothing is said until it is taken to the chat", async (t) => {
    const { studio, page, state } = await open(t);
    const form = studio.getByRole("dialog", { name: "Ask about endpoint" });
    const field = studio.getByRole("textbox", { name: "Ask about endpoint" });
    await ask(studio, "endpoint", "Ask");
    await form.waitFor();
    assert.equal(await studio.getByRole("menuitem").count(), 0);
    // The keys are of the text: a new line, the start of it, and none of the shortcuts of the graph.
    await page.keyboard.type("b+");
    await page.keyboard.press("Shift+Enter");
    await page.keyboard.type("c");
    await page.keyboard.press("ArrowUp");
    await page.keyboard.press("Home");
    await page.keyboard.type("a");
    assert.equal(await field.inputValue(), "ab+\nc");
    // It is whole on the page, however near to its edge the menu was opened.
    const inside = await form.evaluate((box) => {
      const { left, top, right, bottom } = box.getBoundingClientRect();
      return left >= 0 && top >= 0 && right <= innerWidth && bottom <= innerHeight;
    });
    assert.ok(inside);

    await page.keyboard.press("Escape");
    await form.waitFor({ state: "hidden" });
    assert.deepEqual(sent(state), []);
    // The next one starts empty, and the menu has its actions again.
    await ask(studio, "endpoint", "Ask");
    assert.equal(await field.inputValue(), "");
    await page.keyboard.press("Escape");
    await openCode(studio);
    await studio.getByRole("menuitem", { name: "Ask" }).click();
    await studio.getByRole("textbox", { name: "Ask about app.ts:5" }).waitFor();
  });

  test("the chat is told of the knot that is open, once for each, and of none when it is left", async (t) => {
    const { studio, state } = await open(t, { capabilities: { updateModelContext: { text: {} } } });
    const last = () => state.contexts.at(-1)?.content?.map((block) => (block.type === "text" ? block.text : ""));
    await knot(studio, "endpoint").click();
    await until(() => state.contexts.length === 1);
    assert.deepEqual(last(), [texts.attachments.selected("Exposure endpoint (app.ts:5)")]);
    await studio.locator("#back").click();
    await until(() => state.contexts.length === 2);
    assert.deepEqual(last(), []);
  });

  test("the menu is closed when the graph is read again, and what it was opened on is not sent from the graph that replaced it", async (t) => {
    const { studio, page, state } = await open(t);
    const refresh = async () => {
      await studio.locator("#refresh").focus();
      await page.keyboard.press("Enter");
      await studio.locator('#stage[aria-busy="false"]').waitFor();
    };
    // A knot, with the host answering without it when the graph is read again.
    await knot(studio, "endpoint").click({ button: "right" });
    await studio.locator("#node-menu").waitFor();
    state.definitions = [definition(2, "guard", "access"), definition(3, "command", "handler")];
    await refresh();
    await studio.locator("#node-menu").waitFor({ state: "hidden" });
    assert.deepEqual(sent(state), []);

    // Code that is selected in the preview, in the same way.
    state.definitions = definitions;
    await refresh();
    await openCode(studio);
    await studio.locator("#node-menu").waitFor();
    state.definitions = [definition(2, "guard", "access"), definition(3, "command", "handler")];
    await refresh();
    await studio.locator("#node-menu").waitFor({ state: "hidden" });
    assert.deepEqual(sent(state), []);
  });

  test("nothing is asked of a knot while the graph is read, and the menu says why", async (t) => {
    const { studio, page, state } = await open(t);
    let release!: () => void;
    state.gate = new Promise((resolve) => (release = resolve));
    await page.frames()[1]!.evaluate(() => document.querySelector<HTMLButtonElement>("#refresh")!.click());
    await studio.locator('#stage[aria-busy="true"]').waitFor();
    await knot(studio, "endpoint").click({ button: "right" });
    for (const name of ["Add to chat", "Ask", "Explain", "Narrate"]) {
      const item = studio.getByRole("menuitem", { name });
      assert.equal(await item.isDisabled(), true);
      assert.equal(await item.getAttribute("title"), "The graph isn’t ready yet.");
    }
    await page.keyboard.press("Escape");
    release();
    await studio.locator('#stage[aria-busy="false"]').waitFor();
    await knot(studio, "endpoint").click({ button: "right" });
    for (const item of await studio.getByRole("menuitem").all()) {
      assert.equal(await item.isDisabled(), false);
    }
  });

  /** A message that the chat does not take places a notice in the HUD. */
  const declined = async ({ studio, state }: Awaited<ReturnType<typeof open>>) => {
    state.messageAnswer = { isError: true };
    await ask(studio, "endpoint", "Explain");
    await studio.locator("#notice.error").filter({ hasText: texts.problems.notSaid }).waitFor();
  };

  test("the notice in the HUD does not change the zoom that the user has set", async (t) => {
    const opened = await open(t);
    const { studio, page } = opened;
    for (let i = 0; i < 3; i++) {
      await studio.locator("#plus").click();
    }
    const zoom = async () => {
      await sceneAtRest(studio);
      return studio.locator("#zoom").innerText();
    };
    const set = await zoom();
    const hud = () => page.frames()[1]!.evaluate(() => document.getElementById("hud")!.getBoundingClientRect().bottom);
    const before = await hud();
    await declined(opened);
    assert.ok((await hud()) > before, "the notice made the HUD higher");
    assert.equal(await zoom(), set);
  });

  test("the zoom that the user has set is kept when the notice crosses a quarter of the aspect of the view", async (t) => {
    const opened = await open(t);
    const { studio } = opened;
    await resize(opened, 720);
    for (let i = 0; i < 3; i++) {
      await studio.locator("#plus").click();
    }
    const zoom = async () => {
      await sceneAtRest(studio);
      return studio.locator("#zoom").innerText();
    };
    const set = await zoom();
    await declined(opened);
    assert.equal(await zoom(), set);
  });

  test("a host that takes no message is asked nothing, and the menu says why", async (t) => {
    const { studio } = await open(t, { exactly: { serverTools: {} } });
    await knot(studio, "endpoint").click({ button: "right" });
    const items = await studio.getByRole("menuitem").all();
    assert.equal(items.length, 4);
    for (const item of items) {
      assert.equal(await item.isDisabled(), true);
      assert.equal(await item.getAttribute("title"), texts.problems.noMessages);
    }
  });
});
