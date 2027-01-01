import { texts } from "../src/texts/index.ts";
import { declaring, definition, openPage } from "./fixtures/blueprint-page.ts";
import { named, opens, settled } from "./fixtures/blueprint-scene.ts";
import { skip, startBrowser } from "./fixtures/host-page.ts";
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";

type Definition = ReturnType<typeof definition>;
type Started = Awaited<ReturnType<typeof startBrowser>>;

const operation = (id: number, name: string, raises: { type: string; expected?: boolean }[]) =>
  ({ ...definition(id, "operation", name), raises }) as unknown as Definition;

/** An operation that raises two errors, and the commands and the exposure that lead to it. */
const definitions = () => [
  definition(1, "model", "Role"),
  {
    ...operation(2, "save", [{ type: "NameTaken", expected: true }, { type: "RoleLocked" }]),
    models: [{ name: "Role", id: 1 }],
    events: [{ type: "Created" }],
  } as unknown as Definition,
  definition(3, "command", "createRole", [2]),
  definition(4, "expose", "endpoint", [3]),
];

describe("The errors of a knot are said when that knot is open, and as the knots of any other kind", { skip }, () => {
  let started: Started;
  before(async () => {
    started = await startBrowser();
  });
  after(() => started?.browser.close());

  type Opened = Awaited<ReturnType<typeof openPage>>;
  /** Keys of knots currently presented in S1/S3 (`dataset.world`) or transitioning (`dataset.motion`). */
  const presentedKeys = ({ studio }: Opened) =>
    studio.locator("#canvas").evaluate((canvas) => {
      const world = JSON.parse(canvas.dataset.world || "{}") as { knots?: Record<string, unknown> };
      const motion = JSON.parse(canvas.dataset.motion || "{}") as { knots?: Record<string, unknown> };
      return [...new Set([...Object.keys(world.knots ?? {}), ...Object.keys(motion.knots ?? {})])];
    });
  const behavior = async (opened: Opened) => {
    await opened.studio.locator("#graph-view").selectOption("behavior");
    await opened.studio.locator("#headline").filter({ hasText: "Behavior · Operation" }).waitFor();
    await opened.studio.locator("#group-by-model").check();
    for (const name of ["Role"]) {
      await settled(opened);
      await named(opened, name).click();
      await opens(opened, name);
    }
    return settled(opened);
  };
  const errorNames = ["NameTaken", "RoleLocked"];
  const isErrorKey = (key: string) => /(?:^|\/)(?:error:(?:NameTaken|RoleLocked)|errors:)/.test(key);

  test("a query says the errors that it may return, as a command does, and a model that has the operation does not", async (t) => {
    const errors = errorNames.map((name, i) => definition(10 + i, "error", name));
    const save = {
      ...declaring(definition(2, "operation", "save"), { errors: errors.map(({ id }) => id) }),
      raises: errors.map(({ id, names }) => ({ type: names[0]!, id })),
      models: [{ name: "Role", id: 1 }],
    } as unknown as Definition;
    const others = definitions().filter(({ id }) => id !== 2);
    const opened = await openPage(started, t, {
      definitions: [
        ...others,
        save,
        ...errors,
        definition(5, "query", "roles", [2]),
        definition(6, "expose", "list", [5]),
      ],
    });
    const { studio } = opened;
    const returned = async (path: string[]) => {
      for (const name of path) {
        await settled(opened);
        await named(opened, name).click();
        await opens(opened, name);
      }
      await settled(opened);
      return studio
        .locator(".node.selected .section-group", { hasText: texts.engine.mayReturn })
        .locator("xpath=following-sibling::*")
        .allInnerTexts();
    };
    assert.deepEqual(await returned(["endpoint", "createRole"]), errorNames);
    await studio.locator("#overview").click();
    assert.deepEqual(await returned(["list", "roles"]), errorNames);
    await studio.locator("#graph-view").selectOption("behavior");
    await studio.locator("#group-by-model").check();
    assert.deepEqual(await returned(["Role"]), []);
  });

  test("no error is a knot or presented in the background while the knot that it is of is not open", async (t) => {
    const opened = await openPage(started, t, { definitions: definitions() });
    const scene = await behavior(opened);

    assert.ok(scene.knots.some(({ name }) => name === "save"));
    assert.deepEqual(
      scene.knots.filter(({ name }) => errorNames.includes(name)),
      [],
    );
    // The knot that counts the errors is said as they are: absent from DOM and presentation while its knot is not open.
    assert.deepEqual(
      scene.knots.filter(({ name }) => name.startsWith("Errors")),
      [],
    );
    assert.deepEqual((await presentedKeys(opened)).filter(isErrorKey), []);
  });

  test("an error that is the only one of an operation is a knot of its own, which has the look of the errors as the knot of them has", async (t) => {
    const opened = await openPage(started, t, {
      definitions: [
        operation(1, "single", [{ type: "OnlyOne", expected: true }]),
        definition(2, "command", "run", [1]),
      ],
    });
    await opened.studio.locator("#graph-view").selectOption("behavior");
    await opened.studio.locator("#headline").filter({ hasText: "Behavior · Operation" }).waitFor();
    await opened.studio.locator("#group-by-model").check();
    await named(opened, "No model").click();
    await opens(opened, "No model");
    await named(opened, "single").click();
    await opens(opened, "single");
    await settled(opened);

    assert.match((await named(opened, "OnlyOne").getAttribute("class")) ?? "", /\bstyle-errors\b/);
    // What uses the operation is a knot of no such look.
    assert.doesNotMatch((await named(opened, "run").getAttribute("class")) ?? "", /\bstyle-errors\b/);
  });

  test("no error is presented behind a closed operation in the Application either", async (t) => {
    const opened = await openPage(started, t, { definitions: definitions() });
    await named(opened, "endpoint").click();
    await opens(opened, "endpoint");
    await named(opened, "createRole").click();
    await opens(opened, "createRole");
    await settled(opened);

    assert.deepEqual((await presentedKeys(opened)).filter(isErrorKey), []);
  });

  test("the errors are one knot when the operation is open, which lists them, and no knot says that it is at fault", async (t) => {
    const opened = await openPage(started, t, { definitions: definitions() });
    await behavior(opened);
    await named(opened, "save").click();
    await opens(opened, "save");
    const scene = await settled(opened);

    // The two errors are one knot, which counts them, and is where the errors are listed, and no individual error knot is presented.
    assert.equal(scene.knots.filter(({ name }) => name === "Errors (2)").length, 1);
    assert.deepEqual(
      scene.knots.filter(({ name }) => errorNames.includes(name)),
      [],
    );
    const errors = named(opened, "Errors (2)");
    const looks = (name: string) =>
      named(opened, name).evaluate((knot) => {
        const style = getComputedStyle(knot);
        return {
          border: style.borderTopColor,
          name: getComputedStyle(knot.querySelector(".node-name")!).color,
          marked: !!knot.querySelector(".node-icon circle"),
        };
      });
    const error = await looks("Errors (2)");
    const event = await looks("Created");
    assert.equal(error.marked, false);
    assert.equal(error.border, event.border);
    assert.equal(error.name, event.name);
    // The list opens in the knot, which the pointer is over then, as it is over the knot that it is on.
    await errors.locator("[data-expand]").click();
    assert.deepEqual(await errors.locator(".node-list-row strong").allInnerTexts(), errorNames);
    const keys = await presentedKeys(opened);
    assert.ok(
      keys.some((key) => /(?:^|\/)errors:n2$/.test(key)),
      `the summary errors knot is presented: ${keys}`,
    );
    assert.deepEqual(
      keys.filter((key) => /(?:^|\/)error:(?:NameTaken|RoleLocked)$/.test(key)),
      [],
    );
  });
});
