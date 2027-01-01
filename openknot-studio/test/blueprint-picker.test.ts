import { definition, openPage } from "./fixtures/blueprint-page.ts";
import { choosePick, pickLabels, pickerValue } from "./fixtures/blueprint-picker.ts";
import { sceneAtRest } from "./fixtures/blueprint-scene.ts";
import { skip, startBrowser } from "./fixtures/host-page.ts";
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";

type Definition = ReturnType<typeof definition>;

/** An operation that publishes an event and uses a model, and the model, for each of the names that are given. */
const inFolders = (pkg: string, dirs: string[]) =>
  dirs.flatMap((dir, i): Definition[] => {
    const at = (name: string) => ({
      file: `/${pkg}/src/${dir}/${name}.ts`,
      line: 1,
      uri: `file:///${pkg}/src/${dir}/${name}.ts#L1`,
      declaration: name,
      source: "",
    });
    const model = { ...definition(2 * i + 1, "model", `M${dir}`), location: at(`M${dir}`) };
    const operation = {
      ...definition(2 * i + 2, "operation", `op${dir}`),
      location: at(`op${dir}`),
      models: [{ name: `M${dir}`, id: 2 * i + 1 }],
      events: [{ type: `E${dir}` }],
    } as unknown as Definition;
    return [model, operation];
  });

describe("The picker lists the kinds of a category, and the HUD holds it", { skip }, () => {
  let started: Awaited<ReturnType<typeof startBrowser>>;
  before(async () => {
    started = await startBrowser();
  });
  after(() => started?.browser.close());

  const open = async (t: Parameters<typeof openPage>[1]) => {
    const opened = await openPage(started, t, {
      definitions: inFolders("core", ["alpha", "beta"]),
    });
    await opened.studio.locator("#graph-view").selectOption("behavior");
    await opened.studio.locator("#headline").filter({ hasText: "Behavior · Operation" }).waitFor();
    return opened;
  };
  type Opened = Awaited<ReturnType<typeof open>>;
  const button = ({ studio }: Opened) => studio.locator("#kind-picker .picker-button");
  const popover = ({ studio }: Opened) => studio.locator("#kind-picker .picker-popover");
  const headline = ({ studio }: Opened, text: string) =>
    studio.locator("#headline").filter({ hasText: new RegExp(`^${text}$`) });

  test("the dropdown lists All and the kinds that the category has, and no model", async (t) => {
    const opened = await open(t);
    assert.deepEqual(await pickLabels(opened.studio), ["All", "Model", "Operation", "Event"]);
    assert.equal(await opened.studio.locator("#kind-picker .picker-pager, #kind-picker .picker-models").count(), 0);
  });

  test("choosing a kind opens it, and the dropdown says which is chosen", async (t) => {
    const opened = await open(t);
    assert.equal(await pickerValue(opened.studio), "operation");
    assert.equal(await button(opened).innerText(), "Operation");
    await choosePick(opened.studio, "model");
    await headline(opened, "Behavior · Model").waitFor();
    assert.equal(await pickerValue(opened.studio), "model");
    assert.equal(await button(opened).innerText(), "Model");
    assert.equal(await button(opened).getAttribute("title"), "Model");
    assert.equal(await popover(opened).isVisible(), false);
  });

  test("the keyboard opens the dropdown, moves over the kinds, chooses with Enter, and closes with Escape", async (t) => {
    const opened = await open(t);
    const { studio, page } = opened;
    const focused = () => studio.locator("#kind-picker [role=option]:focus").getAttribute("data-value");
    await button(opened).focus();
    await page.keyboard.press("ArrowDown");
    await popover(opened).waitFor();
    // The dropdown opens on the pick that is chosen, which is where Behavior opens: the operations.
    assert.equal(await focused(), "operation");
    await page.keyboard.press("ArrowDown");
    assert.equal(await focused(), "event");
    await page.keyboard.press("Home");
    assert.equal(await focused(), "");
    await page.keyboard.press("End");
    assert.equal(await focused(), "event");
    await page.keyboard.press("ArrowUp");
    await page.keyboard.press("ArrowUp");
    assert.equal(await focused(), "model");
    await page.keyboard.press("Enter");
    await headline(opened, "Behavior · Model").waitFor();
    assert.equal(await popover(opened).isVisible(), false);
    assert.equal(await studio.locator("#kind-picker .picker-button:focus").count(), 1);

    await page.keyboard.press("ArrowDown");
    await popover(opened).waitFor();
    await page.keyboard.press("Escape");
    assert.equal(await popover(opened).isVisible(), false);
    assert.equal(await studio.locator("#kind-picker .picker-button:focus").count(), 1);
    assert.equal(await pickerValue(studio), "model");
  });

  test("Escape closes the dropdown and does not go back from the knot that is open", async (t) => {
    const opened = await openPage(started, t, {
      definitions: [
        definition(1, "guard", "authenticated"),
        definition(2, "command", "handler"),
        definition(3, "expose", "endpoint", [1, 2]),
      ],
    });
    const { studio, page } = opened;
    await studio.locator("#graph-view").selectOption("flow");
    await headline(opened, "Flow · Exposure").waitFor();
    await studio.locator(".node:not(.inactive)").filter({ hasText: "endpoint" }).first().click();
    await headline(opened, "endpoint").waitFor();
    await button(opened).focus();
    await page.keyboard.press("ArrowDown");
    await popover(opened).waitFor();
    await page.keyboard.press("Escape");
    assert.equal(await popover(opened).isVisible(), false);
    assert.equal(await studio.locator("#kind-picker .picker-button:focus").count(), 1);
    // What Back would do is done at once: the knot is still open when it was not done.
    await sceneAtRest(studio);
    assert.equal(await studio.locator("#headline").innerText(), "endpoint");
  });

  test("Escape closes the dropdown wherever the focus is, and the options and the button say what they are", async (t) => {
    const opened = await open(t);
    const { studio, page } = opened;
    await button(opened).click();
    assert.equal(await button(opened).getAttribute("aria-expanded"), "true");
    assert.equal(await button(opened).getAttribute("aria-controls"), "kind-picker-popover");
    assert.equal(await studio.locator("#kind-picker .picker-kinds").getAttribute("role"), "listbox");
    const chosen = studio.locator('#kind-picker [role=option][data-value="operation"]');
    assert.equal(await chosen.getAttribute("aria-selected"), "true");
    // The focus is on the page, and Escape is not Back: it closes the dropdown that is open.
    await studio.locator("#stage").evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
    await page.keyboard.press("Escape");
    assert.equal(await popover(opened).isVisible(), false);
    assert.equal(await button(opened).getAttribute("aria-expanded"), "false");
    assert.equal(await studio.locator("#headline").innerText(), "Behavior · Operation");
  });

  for (const width of [600, 900]) {
    test(`the HUD, and the picker, are in the stage at a width of ${width}px, with a knot of a long name open, and the ▾ is seen`, async (t) => {
      const long = "notifications-preferences-and-settings";
      const opened = await openPage(started, t, {
        definitions: inFolders("modular-behavior", [long, "billing"]),
      });
      const { studio, page } = opened;
      await page.setViewportSize({ width, height: 900 });
      await studio.locator("#graph-view").selectOption("behavior");
      await headline(opened, "Behavior · Operation").waitFor();
      await studio.locator("#group-by-model").check();
      await studio.locator(".node:not(.inactive) .node-name").getByText(`M${long}`, { exact: true }).first().click();
      await headline(opened, `M${long}`).waitFor();
      await sceneAtRest(studio);
      const parts = await studio.locator("#stage").evaluate(() => {
        const rect = (selector: string) => {
          const { left, right } = document.querySelector(selector)!.getBoundingClientRect();
          return { left, right };
        };
        const button = document.querySelector<HTMLElement>(".picker-button")!;
        return {
          stage: rect("#stage"),
          hud: rect("#hud"),
          left: rect(".hud-left"),
          right: rect(".hud-right"),
          picker: rect("#kind-picker"),
          button: rect(".picker-button"),
          // The ▾ after the label is not cut: the button holds all of what it has.
          holds: button.scrollWidth <= button.clientWidth,
        };
      });
      for (const name of ["hud", "left", "right", "picker", "button"] as const) {
        assert.ok(
          parts[name].left >= parts.stage.left - 0.5 && parts[name].right <= parts.stage.right + 0.5,
          `${name} is at ${parts[name].left}–${parts[name].right}, and the stage at ${parts.stage.left}–${parts.stage.right}`,
        );
      }
      assert.ok(parts.left.right <= parts.right.left + 0.5, "the left of the HUD is over its right");
      assert.equal(parts.holds, true, "the ▾ is cut");
    });
  }
});
