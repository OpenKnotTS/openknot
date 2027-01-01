import { flow } from "./fixtures/blueprint-frames.ts";
import { definition, openPage } from "./fixtures/blueprint-page.ts";
import { choosePick, pickLabels } from "./fixtures/blueprint-picker.ts";
import { skip, startBrowser } from "./fixtures/host-page.ts";
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";

type Definition = ReturnType<typeof definition>;
const composition = (id: number, name: string, api: string, members: number[]) =>
  ({ ...definition(id, "composition", name), composition: api, members }) as unknown as Definition;

describe("A composition is a knot that holds its members", { skip }, () => {
  let started: Awaited<ReturnType<typeof startBrowser>>;
  before(async () => {
    started = await startBrowser();
  });
  after(() => started?.browser.close());

  type Opened = Awaited<ReturnType<typeof openPage>>;
  const names = ({ studio }: Opened) => studio.locator(".node:not(.inactive) .node-name").allInnerTexts();

  // Ten exposures in a composition, and two that are not.
  const exposures = () => [
    ...Array.from({ length: 10 }, (_, i) => definition(i + 1, "expose", `route${String(i).padStart(2, "0")}`)),
    definition(11, "expose", "alone"),
    definition(12, "expose", "other"),
    composition(13, "routes", "expose", [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]),
  ];
  test("in Flow it is one of three knots, and opening it shows its ten members in the scene, below it", async (t) => {
    const opened = await openPage(started, t, { definitions: exposures() });
    const { studio } = opened;
    await flow(opened);
    assert.deepEqual((await names(opened)).sort(), ["alone", "other", "routes"]);

    await studio.locator(".node:not(.inactive)").filter({ hasText: "routes" }).click();
    await studio
      .locator("#headline")
      .filter({ hasText: /^routes$/ })
      .waitFor();
    await studio.locator(".node:not(.inactive)").filter({ hasText: "route09" }).waitFor();
    assert.equal(await studio.locator(".group-panel, #group-panel").count(), 0);
    assert.deepEqual((await names(opened)).sort(), [
      "route00",
      "route01",
      "route02",
      "route03",
      "route04",
      "route05",
      "route06",
      "route07",
      "route08",
      "route09",
      "routes",
    ]);
    // A member is chosen as any knot is, and Back returns to the composition.
    await studio.locator(".node:not(.inactive)").filter({ hasText: "route03" }).click();
    await studio
      .locator("#headline")
      .filter({ hasText: /^route03$/ })
      .waitFor();
    await studio.locator("#back").click();
    await studio
      .locator("#headline")
      .filter({ hasText: /^routes$/ })
      .waitFor();
  });

  test("a member that a composition names twice is one knot of it, and Flow is drawn", async (t) => {
    const opened = await openPage(started, t, {
      definitions: [
        definition(1, "expose", "route00"),
        definition(2, "expose", "route01"),
        composition(3, "routes", "expose", [1, 1]),
      ],
    });
    const errors: string[] = [];
    opened.page.on("pageerror", (error) => errors.push(error.message));
    await flow(opened);
    assert.deepEqual((await names(opened)).sort(), ["route01", "routes"]);
    await opened.studio.locator(".node:not(.inactive)").filter({ hasText: "routes" }).click();
    await opened.studio
      .locator("#headline")
      .filter({ hasText: /^routes$/ })
      .waitFor();
    await opened.studio.locator(".node:not(.inactive)").filter({ hasText: "route00" }).waitFor();
    assert.deepEqual((await names(opened)).sort(), ["route00", "routes"]);
    assert.deepEqual(errors, []);
  });

  test("Flow opens with the composition among the exposures, and it is no kind of the picker", async (t) => {
    const opened = await openPage(started, t, { definitions: exposures() });
    const { studio } = opened;
    await studio.locator("#graph-view").selectOption("flow");
    await studio.locator("#headline").filter({ hasText: "Flow · Exposure" }).waitFor();
    assert.deepEqual(await pickLabels(studio), ["All", "Exposure"]);
    assert.deepEqual((await names(opened)).sort(), ["alone", "other", "routes"]);

    await studio.locator(".node:not(.inactive)").filter({ hasText: "routes" }).click();
    await studio
      .locator("#headline")
      .filter({ hasText: /^routes$/ })
      .waitFor();
    await studio.locator(".node:not(.inactive)").filter({ hasText: "route09" }).waitFor();
    assert.equal((await names(opened)).length, 11);
  });

  test("the Application shows the composition, which opens to its members, and Back returns to it", async (t) => {
    const opened = await openPage(started, t, { definitions: exposures() });
    const { studio } = opened;
    const errors: string[] = [];
    opened.page.on("pageerror", (error) => errors.push(error.message));
    await studio.locator(".node:not(.inactive)").filter({ hasText: "routes" }).waitFor();
    assert.deepEqual((await names(opened)).sort(), ["alone", "other", "routes"]);

    await studio.locator(".node:not(.inactive)").filter({ hasText: "routes" }).click();
    await studio
      .locator("#headline")
      .filter({ hasText: /^routes$/ })
      .waitFor();
    const member = studio.locator(".node:not(.inactive)").filter({ hasText: "route03" });
    await member.waitFor();
    assert.equal((await names(opened)).length, 11);
    await member.click();
    await studio
      .locator("#headline")
      .filter({ hasText: /^route03$/ })
      .waitFor();
    await studio.locator("#back").click();
    await studio
      .locator("#headline")
      .filter({ hasText: /^routes$/ })
      .waitFor();
    assert.deepEqual(errors, []);
  });

  test("a composition without members is a knot among the exposures, and no kind of the picker", async (t) => {
    const opened = await openPage(started, t, {
      definitions: [definition(1, "expose", "alone"), composition(2, "nothing", "expose", [])],
    });
    const { studio } = opened;
    await studio.locator("#graph-view").selectOption("flow");
    await studio.locator("#headline").filter({ hasText: "Flow · Exposure" }).waitFor();
    assert.deepEqual(await pickLabels(studio), ["All", "Exposure"]);
    assert.deepEqual((await names(opened)).sort(), ["alone", "nothing"]);
  });

  test("a member is what it is without the composition: its sections, its links and its menu", async (t) => {
    const opened = await openPage(started, t, {
      definitions: [
        {
          ...definition(1, "operation", "createRole"),
          events: [{ type: "RoleCreated" }],
          raises: [{ type: "Gone", expected: true }],
        },
        definition(2, "operation", "plain"),
        composition(3, "roleOperations", "operation", [1, 2]),
      ] as unknown as Definition[],
    });
    const { studio } = opened;
    await studio.locator("#graph-view").selectOption("behavior");
    await studio.locator("#headline").filter({ hasText: "Behavior · Operation" }).waitFor();
    await choosePick(studio, "");
    await studio
      .locator("#headline")
      .filter({ hasText: /^Behavior$/ })
      .waitFor();
    await studio.locator(".node:not(.inactive)").filter({ hasText: "roleOperations" }).click();
    await studio
      .locator("#headline")
      .filter({ hasText: /^roleOperations$/ })
      .waitFor();
    const member = studio.locator(".node:not(.inactive)").filter({ hasText: "createRole" });
    await member.waitFor();
    // The menu of a knot is the menu of a member, which here publishes an event.
    await member.click({ button: "right" });
    assert.deepEqual(await studio.getByRole("menuitem").allInnerTexts(), ["Add to chat", "Ask", "Explain", "Narrate"]);
    await opened.page.keyboard.press("Escape");

    await member.click();
    await studio
      .locator("#headline")
      .filter({ hasText: /^createRole$/ })
      .waitFor();
    // What it says is the knots around it, and no list beside it.
    await studio.locator(".node:not(.inactive)").filter({ hasText: "RoleCreated" }).waitFor();
    assert.equal(await studio.locator(".knot-sections").count(), 0);
    await studio.locator(".node:not(.inactive)").filter({ hasText: "RoleCreated" }).click();
    await studio
      .locator("#headline")
      .filter({ hasText: /^RoleCreated$/ })
      .waitFor();
  });
});
