import { definition, openPage, skip, startBrowser } from "./fixtures/blueprint-page.ts";
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";

type Definition = ReturnType<typeof definition>;
const composition = (id: number, name: string, api: string, members: number[]) =>
  ({ ...definition(id, "composition", name), composition: api, members }) as unknown as Definition;

describe("A composition is a card that holds its members", { skip }, () => {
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
  const flow = async (opened: Opened) => {
    await opened.studio.locator("#graph-view").selectOption("flow");
    await opened.studio
      .locator("#headline")
      .filter({ hasText: /^Flow$/ })
      .waitFor();
  };

  test("in Flow it is one of three cards, and opening it lists its ten members in the panel of a group", async (t) => {
    const opened = await openPage(started, t, { definitions: exposures() });
    const { studio } = opened;
    await flow(opened);
    assert.deepEqual((await names(opened)).sort(), ["alone", "other", "routes"]);

    await studio.locator(".node:not(.inactive)").filter({ hasText: "routes" }).click();
    await studio.locator("#group-panel").waitFor();
    const members = studio.locator("#group-panel .member");
    assert.equal(await members.count(), 10);
    assert.equal((await members.first().boundingBox())!.width, 224);
    // A member is chosen as any card is, and the panel is shut for it.
    await members.filter({ hasText: "route03" }).click();
    await studio
      .locator("#headline")
      .filter({ hasText: /^route03$/ })
      .waitFor();
    await studio.locator("#group-panel").waitFor({ state: "hidden" });
    await studio.locator("#back").click();
    await studio.locator("#group-panel").waitFor();
  });

  test("a member that a composition names twice is one card of it, and Flow is drawn", async (t) => {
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
    await opened.studio.locator("#group-panel").waitFor();
    assert.equal(await opened.studio.locator("#group-panel .member").count(), 1);
    assert.deepEqual(errors, []);
  });

  test("the picker is as it was, and with a kind picked the members are the cards that they were", async (t) => {
    const opened = await openPage(started, t, { definitions: exposures() });
    const { studio } = opened;
    await flow(opened);
    assert.deepEqual(await studio.locator("#kind-picker option").allInnerTexts(), ["All", "Exposure"]);

    await studio.locator("#kind-picker").selectOption("expose");
    await studio.locator("#headline").filter({ hasText: "Flow · Exposure" }).waitFor();
    // The twelve exposures are there, composed or not, and the composition is not among them.
    await studio.locator(".node:not(.inactive)").nth(11).waitFor();
    const shown = await names(opened);
    assert.equal(shown.length, 12);
    assert.equal(shown.includes("routes"), false);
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
    await studio
      .locator("#headline")
      .filter({ hasText: /^Behavior$/ })
      .waitFor();
    await studio.locator(".node:not(.inactive)").filter({ hasText: "roleOperations" }).click();
    const member = studio.locator("#group-panel .member").filter({ hasText: "createRole" });
    await member.waitFor();
    // The menu of a card is the menu of a member.
    await member.click({ button: "right" });
    assert.deepEqual(await studio.getByRole("menuitem").allInnerTexts(), ["Comment", "Explain", "Analyze"]);
    await opened.page.keyboard.press("Escape");

    await member.click();
    await studio
      .locator("#headline")
      .filter({ hasText: /^createRole$/ })
      .waitFor();
    const rows = studio.locator(".node:not(.inactive) .card-sections .section-row[data-card-link]");
    assert.equal(await rows.count(), 2);
    await rows.filter({ hasText: "RoleCreated" }).click();
    await studio
      .locator("#headline")
      .filter({ hasText: /^RoleCreated$/ })
      .waitFor();
  });
});
