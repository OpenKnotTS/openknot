import { nodeIdentity } from "../src/identity.ts";
import { blueprintData } from "../src/ui/blueprint-data.ts";
import { markerWorld, rowPitch } from "../src/ui/knot-size.ts";
import { recordDraws } from "./fixtures/blueprint-draws.ts";
import type { Recorded } from "./fixtures/blueprint-draws.ts";
import { pagerOf, wired } from "./fixtures/blueprint-frames.ts";
import { declaring, definition, openPage } from "./fixtures/blueprint-page.ts";
import { choosePick, pickerValue } from "./fixtures/blueprint-picker.ts";
import { apart, named, opens, sceneAtRest, settled } from "./fixtures/blueprint-scene.ts";
import type { Scene } from "./fixtures/blueprint-scene.ts";
import { planOf, plannedKnot } from "./fixtures/chat.ts";
import { skip, startBrowser } from "./fixtures/host-page.ts";
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";

type Definition = ReturnType<typeof definition>;
type Shown = Parameters<typeof settled>[0];

/** From now on the page keeps what its canvas draws. */
const watchDraws = ({ studio }: Shown) => studio.locator("#canvas").evaluate(recordDraws);

/** Link segments are stroked individually, with a colour or a gradient. A frame has a multi-segment contour. */
const dashesIn = ({ studio }: Shown, colour: string) =>
  studio.locator("#canvas").evaluate((_, property) => {
    const ink = getComputedStyle(document.body).getPropertyValue(property).trim().toLowerCase();
    if (!ink) {
      throw new Error(`The page has no colour ${property}`);
    }
    return (window as unknown as { draws: Recorded }).draws.last
      .filter(
        ({ segments, colours }) =>
          segments === 1 && colours.length > 0 && colours.every((stop) => stop.toLowerCase().startsWith(ink)),
      )
      .map(({ dashed }) => dashed);
  }, colour);

const linesOf = async (shown: Shown) => {
  const lines = await dashesIn(shown, "--muted");
  const dashed = lines.filter(Boolean).length;
  return { solid: lines.length - dashed, dashed };
};

/** The kinds of the links that are drawn, once each. */
const kindsOf = ({ studio }: Shown) =>
  studio.locator("#canvas").evaluate((canvas) => {
    const links = JSON.parse(canvas.dataset.links || "[]") as { kind: string }[];
    return [...new Set(links.map(({ kind }) => kind))].sort();
  });
type Relations = {
  events?: { type: string }[];
  raises?: { type: string; expected?: boolean }[];
  models?: { name: string; id: number }[];
  returns?: { name: string; id: number }[];
};
const operation = (id: number, name: string, relations: Relations = {}) =>
  ({ ...definition(id, "operation", name), ...relations }) as unknown as Definition;

describe(
  "An operation says, around it, what uses it, its model, what it publishes and what it raises; the lines are solid, but a plug's",
  { skip },
  () => {
    let started: Awaited<ReturnType<typeof startBrowser>>;
    before(async () => {
      started = await startBrowser();
    });
    after(() => started?.browser.close());

    type Opened = Awaited<ReturnType<typeof openPage>>;
    const errors = (count: number) =>
      Array.from({ length: count }, (_, i) => ({ type: `Failure${i}`, expected: i % 2 === 0 }));
    // Two commands use `save`, which has the model Role, publishes two events and raises as many errors as are asked.
    const definitions = (raised: number) => [
      definition(1, "model", "Role"),
      operation(2, "save", {
        models: [{ name: "Role", id: 1 }],
        events: [{ type: "Created" }, { type: "Renamed" }],
        raises: errors(raised),
      }),
      definition(3, "command", "createRole", [2]),
      definition(4, "command", "importRole", [2]),
      definition(5, "expose", "endpoint", [3]),
      definition(6, "expose", "feed", [4]),
    ];
    const behavior = async (opened: Opened, open: string[]) => {
      await opened.studio.locator("#graph-view").selectOption("behavior");
      await opened.studio.locator("#headline").filter({ hasText: "Behavior · Operation" }).waitFor();
      await opened.studio.locator("#group-by-model").check();
      for (const name of open) {
        await settled(opened);
        await named(opened, name).click();
        await opens(opened, name);
      }
      return settled(opened);
    };
    const knot = ({ knots }: Scene, name: string) => knots.find((candidate) => candidate.name === name)!;

    test("callers appear on the left and individual events and grouped errors on the right", async (t) => {
      const opened = await openPage(started, t, { definitions: definitions(3) });
      const scene = await behavior(opened, ["Role", "save"]);

      const save = knot(scene, "save");
      for (const caller of ["createRole", "importRole"]) {
        assert.ok(knot(scene, caller).x + knot(scene, caller).w <= save.x, `${caller} is at the left`);
      }
      // The operation is opened from its model, which is behind it: the model is not a second knot of it.
      assert.ok(!scene.knots.some(({ name }) => name === "Role"), "the model is not shown again in front");
      for (const name of ["Created", "Renamed", "Errors (3)"]) {
        assert.ok(knot(scene, name).x >= save.x + save.w, `${name} is at the right`);
      }
      assert.ok(apart(knot(scene, "Created"), knot(scene, "Renamed")));
      assert.deepEqual(
        scene.frames.map(({ label }) => label),
        ["USED BY 2", "PUBLISHES 2"],
      );
      assert.equal(scene.knots.filter(({ name }) => /^(Failure\d)$/.test(name)).length, 0);
      assert.equal(await opened.studio.locator(".knot-sections").count(), 0);
      assert.equal(await opened.studio.locator(".floating-label").filter({ hasText: "Connected knots" }).count(), 0);
    });

    test("the model that an operation is opened from is one knot: no knot of the view is below a knot of itself", async (t) => {
      const opened = await openPage(started, t, { definitions: definitions(1) });
      await behavior(opened, ["Role", "save"]);
      const keys = await opened.studio
        .locator(".node")
        .evaluateAll((all) =>
          all.map((node) => ({ key: node.getAttribute("data-key")!, id: node.getAttribute("data-id")! })),
        );
      // The operation says its model around it, and is below it: the model is there once, as the knot that it is opened from.
      assert.equal(keys.filter(({ id }) => id === "n1").length, 1);
      for (const { key } of keys) {
        const way = key.split("/").slice(1);
        assert.equal(new Set(way).size, way.length, `${key} repeats a knot of the way down to it`);
      }
    });

    test("no knot covers another, and every frame holds its knots and no other", async (t) => {
      const opened = await openPage(started, t, { definitions: definitions(3) });
      const { knots, frames } = await behavior(opened, ["Role", "save"]);

      for (const [i, a] of knots.entries()) {
        for (const b of knots.slice(i + 1)) {
          assert.ok(apart(a, b), `${a.name} and ${b.name} cover each other`);
        }
      }
      for (const frame of frames) {
        for (const own of knots.filter(({ key }) => frame.keys.includes(key))) {
          assert.ok(own.x > frame.x && own.x + own.w < frame.x + frame.w, `${frame.label} holds ${own.name} across`);
          assert.ok(own.y > frame.y && own.y + own.h < frame.y + frame.h, `${frame.label} holds ${own.name} down`);
        }
        for (const foreign of knots.filter(({ key }) => !frame.keys.includes(key))) {
          assert.ok(apart(frame, foreign), `${frame.label} is over ${foreign.name}`);
        }
      }
      for (const [i, a] of frames.entries()) {
        for (const b of frames.slice(i + 1)) {
          assert.ok(apart(a, b), `${a.label} is over ${b.label}`);
        }
      }
    });

    test("what uses it is shown wherever it is: a command of Flow is a reference that opens in Flow", async (t) => {
      const opened = await openPage(started, t, { definitions: definitions(1) });
      await behavior(opened, ["Role", "save"]);

      const caller = named(opened, "createRole");
      assert.match((await caller.getAttribute("class")) ?? "", /template-reference/);
      // The relation that the command has to the operation is the name of the line between them.
      await caller.click();
      await opens(opened, "createRole");
      assert.equal(await opened.studio.locator("#graph-view").inputValue(), "flow");
    });

    test("a model of the operation that it is not opened from leads to its knot in Behavior, as the other knots that are only referred to do", async (t) => {
      // The operation has a second model, Token: opened from Role, it says Token around it, as a knot that is only referred to.
      const twoModels = definitions(1).map((node) =>
        node.names[0] === "save"
          ? ({
              ...node,
              models: [
                { name: "Role", id: 1 },
                { name: "Token", id: 7 },
              ],
            } as unknown as Definition)
          : node,
      );
      const opened = await openPage(started, t, { definitions: [...twoModels, definition(7, "model", "Token")] });
      await behavior(opened, ["Role", "save"]);
      await named(opened, "Token").click();
      await opens(opened, "Token");
      assert.equal(await opened.studio.locator("#graph-view").inputValue(), "behavior");
      assert.equal(
        await named(opened, "Token")
          .getAttribute("class")
          .then((c) => /template-reference/.test(c ?? "")),
        false,
      );
    });

    test("opening or closing requirements only changes the chosen knot", async (t) => {
      const opened = await openPage(started, t, {
        definitions: definitions(1).map((node) =>
          node.kind === "command" ? declaring(node, { requirements: [2] }) : node,
        ),
      });
      await opened.studio.locator("#graph-view").selectOption("flow");
      await choosePick(opened.studio, "command");
      await settled(opened);
      const create = named(opened, "createRole");
      const importRole = named(opened, "importRole");
      await create.locator("[data-expand]").click();
      assert.deepEqual(await create.locator(".node-list-row").allInnerTexts(), ["save"]);
      assert.equal(await importRole.locator(".node-list-row").count(), 0);
      await importRole.press("Alt+ArrowDown");
      assert.deepEqual(await importRole.locator(".node-list-row").allInnerTexts(), ["save"]);
      assert.equal(await create.locator(".node-list-row").count(), 1);
      await create.locator("[data-expand]").click();
      assert.equal(await create.locator(".node-list-row").count(), 0);
      assert.equal(await importRole.locator(".node-list-row").count(), 1);
    });

    test("a knot that a plug serves and that publishes says the keys of both, and each opens what it says", async (t) => {
      const opened = await openPage(started, t, {
        definitions: [
          definition(1, "publisher", "roleEvents"),
          definition(2, "listener", "onRole", [1]),
          { ...definition(3, "plug", "broker"), references: [2] },
        ],
      });
      const listener = named(opened, "onRole");
      await listener.waitFor();
      assert.equal(await listener.getAttribute("aria-keyshortcuts"), "Alt+Enter Alt+E");
      await listener.press("Alt+e");
      await opens(opened, "roleEvents");
      await opened.studio.locator("#back").click();
      await sceneAtRest(opened.studio);
      await opened.studio.locator("#overview").click();
      await sceneAtRest(opened.studio);
      await named(opened, "onRole").press("Alt+Enter");
      await opened.studio.locator("#headline").filter({ hasText: "broker" }).waitFor();
    });

    test("the errors of an operation are one knot that counts them, which lists them in place, and one error is a knot of its own", async (t) => {
      const opened = await openPage(started, t, { definitions: definitions(5) });
      const scene = await behavior(opened, ["Role", "save"]);

      assert.deepEqual(
        scene.frames.map(({ label }) => label),
        ["USED BY 2", "PUBLISHES 2"],
      );
      const save = knot(scene, "save");
      assert.ok(knot(scene, "Errors (5)").x >= save.x + save.w, "the knot of the errors is at the right");
      assert.equal(scene.knots.filter(({ name }) => name.startsWith("Failure")).length, 0);

      // The knot lists the errors by a link that opens them in the knot, and closes them again, and a row leads to its error.
      const errors = named(opened, "Errors (5)");
      const link = errors.locator("[data-expand]");
      assert.equal(await errors.getAttribute("aria-expanded"), "false");
      assert.equal(await errors.locator(".node-list-row").count(), 0);
      await link.click();
      assert.equal(await errors.getAttribute("aria-expanded"), "true");
      assert.equal(await errors.locator(".node-list-row").count(), 5);
      // The list has room for three rows, and is scrolled for the others: the knot is no taller than a knot that has a list can be.
      assert.ok((await errors.locator(".node-list").evaluate((list) => list.clientHeight)) <= 3 * 14);
      await link.click();
      assert.equal(await errors.locator(".node-list-row").count(), 0);
      await link.click();
      await errors.locator(".node-list-row", { hasText: "Failure1" }).click();
      await opens(opened, "Failure1");

      const one = await openPage(started, t, { definitions: definitions(1) });
      const single = await behavior(one, ["Role", "save"]);
      assert.deepEqual(
        single.frames.map(({ label }) => label),
        ["USED BY 2", "PUBLISHES 2"],
      );
      assert.equal(single.knots.filter(({ name }) => name === "Failure0").length, 1);
      assert.equal(single.knots.filter(({ name }) => name.startsWith("Errors")).length, 0);
    });

    test("a single caller has a Used by label on the left", async (t) => {
      const opened = await openPage(started, t, {
        definitions: [operation(1, "save"), definition(2, "command", "createRole", [1])],
      });
      await opened.studio.locator("#graph-view").selectOption("behavior");
      await opened.studio.locator("#headline").filter({ hasText: "Behavior · Operation" }).waitFor();
      await opened.studio.locator("#group-by-model").check();
      await named(opened, "No model").click();
      await opens(opened, "No model");
      await named(opened, "save").click();
      await opens(opened, "save");
      const scene = await settled(opened);
      assert.deepEqual(
        scene.frames.map(({ label }) => label),
        ["USED BY 1"],
      );
      const [save, caller] = [knot(scene, "save"), knot(scene, "createRole")];
      assert.ok(caller.x + caller.w <= save.x, "the caller is at the left");
      const data = blueprintData(
        { root: "/", problems: [], definitions: [operation(1, "save"), definition(2, "command", "createRole", [1])] },
        { kind: "app", name: "app", file: "app.ts", line: 1 },
      );
      const [used] = data.graphLayouts["behavior:operation"]!.roots[0]!.children;
      assert.equal(used!.section, "usedBy");
    });

    test("an operation that is used by no one, and has no model, says no more than it has", async (t) => {
      const opened = await openPage(started, t, {
        definitions: [operation(1, "alone", { events: [{ type: "Done" }] })],
      });
      await opened.studio.locator("#graph-view").selectOption("behavior");
      await opened.studio.locator("#headline").filter({ hasText: "Behavior · Operation" }).waitFor();
      await opened.studio.locator("#group-by-model").check();
      await named(opened, "No model").click();
      await opens(opened, "No model");
      await named(opened, "alone").click();
      await opens(opened, "alone");
      const scene = await settled(opened);
      // A section of one knot is that knot, shown as it is: no frame is around it.
      assert.deepEqual(scene.frames, []);
      assert.deepEqual(scene.knots.map(({ name }) => name).sort(), ["Done", "alone"]);
    });

    test("in the Application the panel of an operation says what uses it, each with its relation, and leaves its tree as it is", async (t) => {
      const opened = await openPage(started, t, { definitions: definitions(1) });
      await named(opened, "endpoint").click();
      await opens(opened, "endpoint");
      await named(opened, "createRole").click();
      await opens(opened, "createRole");
      await named(opened, "save").click();
      await opens(opened, "save");

      const sections = opened.studio.locator(".node:not(.inactive) .knot-sections");
      await sections.waitFor();
      assert.match(
        (await sections.innerText()).replace(/\s+/g, " "),
        /^Used by createRole requires importRole requires/i,
      );
      // The operation is where it was, and no knot is added around it: the panel says what uses it.
      const scene = await settled(opened);
      assert.deepEqual(
        scene.knots.map(({ name }) => name),
        ["save"],
      );
      assert.deepEqual(scene.frames, []);
      await sections.locator("[data-knot-link]", { hasText: "importRole" }).click();
      await opens(opened, "importRole");
    });

    test("an operation that returns its model says no list of what it returns, and nothing lies over the knots that use it", async (t) => {
      const opened = await openPage(started, t, {
        definitions: [
          definition(1, "model", "Role"),
          operation(2, "save", { models: [{ name: "Role", id: 1 }], returns: [{ name: "Role", id: 1 }] }),
          definition(3, "command", "createRole", [2]),
        ],
      });
      const { knots } = await behavior(opened, ["Role", "save"]);

      assert.equal(await opened.studio.locator(".knot-sections").count(), 0);
      // The model is the knot that the operation is opened from, behind it, and not a knot in front of it.
      assert.deepEqual(knots.map(({ name }) => name).sort(), ["createRole", "save"]);
      for (const [i, a] of knots.entries()) {
        for (const b of knots.slice(i + 1)) {
          assert.ok(apart(a, b), `${a.name} and ${b.name} cover each other`);
        }
      }
    });

    test("the publisher that publishes an event, from the knot of the event, is opened in Publishers", async (t) => {
      const store = { ...definition(9, "publisher", "store"), events: [{ type: "Created" }] } as unknown as Definition;
      const opened = await openPage(started, t, { definitions: [...definitions(1), store] });
      await behavior(opened, ["Role", "save"]);

      await named(opened, "Created").click();
      await opens(opened, "Created");
      assert.equal(await pickerValue(opened.studio), "event");
      assert.equal(
        await opened.studio
          .locator(".node:not(.inactive) .node-name")
          .allInnerTexts()
          .then((names) => names.includes("save")),
        false,
      );
      await named(opened, "store").click();
      await opens(opened, "store");
      assert.equal(await opened.studio.locator("#graph-view").inputValue(), "flow");
      assert.equal(await pickerValue(opened.studio), "publisher");
    });

    test("the knots that publish into a topic are at its left, and the knots that subscribe to it are at its right", async (t) => {
      const opened = await openPage(started, t, {
        definitions: [
          definition(1, "topic", "feed"),
          definition(2, "command", "announce", [1]),
          definition(3, "unit", "socket", [1]),
        ],
      });
      await opened.studio.locator("#graph-view").selectOption("flow");
      await opened.studio
        .locator("#headline")
        .filter({ hasText: /^Flow$/ })
        .waitFor();
      await settled(opened);
      await named(opened, "feed").click();
      await opens(opened, "feed");
      const scene = await settled(opened);

      const feed = knot(scene, "feed"),
        announce = knot(scene, "announce");
      assert.ok(announce.x + announce.w <= feed.x, "the command that publishes is at the left");
      assert.ok(knot(scene, "socket").x >= feed.x + feed.w, "the unit that subscribes is at the right");
      assert.deepEqual(scene.knots.map(({ name }) => name).sort(), ["announce", "feed", "socket"]);
    });

    test("exposure links do not repeat the guard and handler labels", async (t) => {
      const opened = await openPage(started, t, {
        definitions: [
          definition(1, "guard", "access"),
          definition(2, "command", "handler"),
          declaring(definition(3, "expose", "endpoint", [1, 2]), { guards: [1], handler: [2] }),
        ],
      });
      await opened.studio.locator("#graph-view").selectOption("flow");
      await opened.studio
        .locator("#headline")
        .filter({ hasText: /^Flow · Exposure$/ })
        .waitFor();
      await settled(opened);
      await watchDraws(opened);
      await named(opened, "endpoint").click();
      await opens(opened, "endpoint");
      await settled(opened);
      const drawn = await opened.studio
        .locator("#canvas")
        .evaluate(() =>
          (window as unknown as { draws: Recorded }).draws.ever
            .filter(({ call }) => call === "fillText")
            .map(({ text }) => text),
        );

      assert.ok(!drawn.includes("guards") && !drawn.includes("handler"));
      assert.ok(!drawn.includes("on pass"), "and does not say what the guard does on it as well");
    });

    test("the lines between the knots of a view are solid: the links that say a flow and the links that say a dependency alike", async (t) => {
      const opened = await openPage(started, t, { definitions: definitions(3) });
      await watchDraws(opened);
      await behavior(opened, ["Role", "save"]);
      await sceneAtRest(opened.studio);

      // The model of the operation is a dependency, and what uses it and what it publishes and raises are flows.
      assert.deepEqual(await kindsOf(opened), ["lens-binding"]);
      const { solid, dashed } = await linesOf(opened);
      assert.ok(solid > 0, "the knots are linked by lines");
      assert.equal(dashed, 0, "and none of the lines is dashed");
    });

    test("a port names the plug that serves it, under the pointer too, and a knot that no plug serves opens its short path to the full one", async (t) => {
      const file = "/work/packages/accounts/src/adapters/endpoint.ts";
      const definitions = wired().map((node) => ({ ...node, location: { ...node.location!, file } }));
      const opened = await openPage(started, t, { definitions });
      await settled(opened);

      const served = named(opened, "endpoint").locator(".node-detail");
      assert.equal(await served.innerText(), "adapter");
      await served.locator(".plug-link").hover();
      assert.equal(await served.innerText(), "adapter");

      const plain = named(opened, "onEvent").locator(".node-detail");
      const short = await plain.innerText();
      await plain.hover();
      const full = await plain.innerText();
      assert.notEqual(full, short);
      assert.equal(full, await plain.getAttribute("title"));
    });

    test("the binding of a plug to the exposure that it serves is dashed, and the relations of the exposure beside it are solid", async (t) => {
      const opened = await openPage(started, t, { definitions: wired() });
      await settled(opened);
      await watchDraws(opened);
      await named(opened, "endpoint").locator(".plug-link").click();
      await opens(opened, "adapter");
      await sceneAtRest(opened.studio);

      const kinds = await kindsOf(opened);
      assert.ok(kinds.includes("implementation"), "the plug is linked to the port that it binds");
      assert.ok(
        kinds.some((kind) => kind !== "implementation"),
        "and the knots of the exposure are linked to each other",
      );
      const { solid, dashed } = await linesOf(opened);
      assert.ok(dashed > 0, "the binding is a dashed line");
      assert.ok(solid > 0, "and the relations of the exposure are not");
    });

    test("the plug that serves an exposure that is open is linked to it by a dashed line, and the relations of the exposure beside it are solid", async (t) => {
      const opened = await openPage(started, t, { definitions: wired() });
      await settled(opened);
      await watchDraws(opened);
      await named(opened, "endpoint").click();
      await opens(opened, "endpoint");
      await sceneAtRest(opened.studio);

      // The plug is not open, so no binding is drawn: a dashed line is the link that says the plug serves the exposure.
      const kinds = await kindsOf(opened);
      assert.ok(kinds.includes("plug-reference"), "the plug is linked to the exposure that it serves");
      assert.ok(!kinds.includes("implementation"), "and to no port that it binds");
      const { solid, dashed } = await linesOf(opened);
      assert.deepEqual(await opened.studio.locator(".legend .sample:visible").allInnerTexts(), [
        "Relationship",
        "Binding",
      ]);
      assert.ok(dashed > 0, "the link of the plug is a dashed line");
      assert.ok(solid > 0, "and the relations of the exposure are not");
    });

    test("a frame link that includes a removal draws one solid line in the colour of the removal", async (t) => {
      const user = definition(1, "model", "User");
      const expired = definition(2, "error", "Expired");
      const team = definition(5, "model", "Team");
      const assign = {
        ...definition(3, "operation", "setToken"),
        models: [
          { name: "User", id: 1 },
          { name: "Team", id: 5 },
        ],
        raises: [{ type: "Expired", id: 2 }],
      } as unknown as Definition;
      const identity = (node: Definition) => nodeIdentity(node, "/")!;
      // The operation still uses Team and raises Expired. The Models frame gathers the removed User link and the remaining Team link.
      const modified = {
        ...plannedKnot(
          "setToken",
          "modify",
          "Uses a team and raises when the token expires.",
          [
            { rel: "raises", to: identity(expired) },
            { rel: "uses", to: identity(team) },
          ],
          "operation",
        ),
        identity: identity(assign),
      };
      // The Focused view shows the knots that the Plan marks: it marks the model and the error too, which the relations are with.
      const others = [
        [user, "model"],
        [team, "model"],
        [expired, "error"],
      ].map(([node, kind]) => ({
        ...plannedKnot((node as Definition).names[0]!, "modify", "Is as the change says.", [], kind as string),
        identity: identity(node as Definition),
      }));
      const opened = await openPage(started, t, {
        definitions: [user, expired, assign, definition(4, "expose", "endpoint", [3]), team],
        plan: planOf([modified, ...others]),
      });
      await watchDraws(opened);
      // A Plan that is chosen is shown in the Focused view: the knots that it marks, with the links between them.
      await opened.studio.locator('#focus-view button[data-view="focused"][aria-pressed="true"]').waitFor();
      // The scene at rest is drawn again, which is what is watched.
      await opened.studio.locator("#fit").click();
      await sceneAtRest(opened.studio);

      const links = await opened.studio.locator("#canvas").evaluate((canvas) => {
        return JSON.parse(canvas.dataset.links ?? "[]") as { from: string[]; to: string[] }[];
      });
      assert.equal(links.length, 2);
      assert.equal(links.filter(({ from, to }) => Math.max(from.length, to.length) === 2).length, 1);
      const gone = await dashesIn(opened, "--review-remove-line");
      assert.ok(gone.length > 0, "the relation that the Plan leaves out is drawn");
      assert.ok(
        gone.every((dashed) => !dashed),
        "in a solid line",
      );
      const kept = await dashesIn(opened, "--muted");
      assert.ok(kept.length > 0, "the relation that it keeps is drawn");
      assert.ok(
        kept.every((dashed) => !dashed),
        "in a solid line as well",
      );
    });
  },
);

describe("A knot that several have below them is one knot, behind them and joined to each", { skip }, () => {
  let started: Awaited<ReturnType<typeof startBrowser>>;
  before(async () => {
    started = await startBrowser();
  });
  after(() => started?.browser.close());

  type Opened = Awaited<ReturnType<typeof openPage>>;
  // Two exposures have the guard `access`, and the commands that they run have the operation `save`.
  const shared = () => [
    definition(1, "guard", "access"),
    operation(2, "save"),
    declaring(definition(3, "command", "createRole", [2]), { requirements: [2] }),
    declaring(definition(4, "command", "importRole", [2]), { requirements: [2] }),
    declaring(definition(5, "expose", "endpoint", [1, 3]), { guards: [1], handler: [3] }),
    declaring(definition(6, "expose", "feed", [1, 4]), { guards: [1], handler: [4] }),
  ];
  const idsOf = ({ studio }: Opened) =>
    studio.locator(".node").evaluateAll((all) => all.map((node) => (node as HTMLElement).dataset.id!));
  const rings = ({ studio }: Opened) => studio.locator(".node.template-reference").count();
  const open = async (opened: Opened, name: string) => {
    await settled(opened);
    await named(opened, name).click();
    await opens(opened, name);
    return settled(opened);
  };
  /** Where each knot of the view lies in the world, and in which layer: each knot of the scene once, with the ID of its node. */
  const laidOut = async ({ studio }: Opened) =>
    studio.locator("#canvas").evaluate((canvas) => {
      const world = JSON.parse(canvas.dataset.world ?? "{}") as {
        laid: Record<string, [number, number, number]>;
        levels: Record<string, number>;
      };
      return [...document.querySelectorAll<HTMLElement>(".node")]
        .filter((el) => world.laid[el.dataset.key!])
        .map((el) => ({ id: el.dataset.id!, at: world.laid[el.dataset.key!]!, level: world.levels[el.dataset.key!]! }))
        .sort((a, b) => a.id.localeCompare(b.id) || a.at[0] - b.at[0] || a.at[1] - b.at[1]);
    });
  /** The same, by the ID of the node: for the knots that a view has once. */
  const laid = async (opened: Opened) => Object.fromEntries((await laidOut(opened)).map((knot) => [knot.id, knot]));
  /** No knot lies over another of its layer: the layers behind are dots, and a dot is as wide as the world says. */
  const overNone = async (opened: Opened) => {
    const knots = await laidOut(opened);
    for (const [i, a] of knots.entries()) {
      for (const b of knots.slice(i + 1).filter(({ level }) => level === a.level && level > 0)) {
        assert.ok(
          Math.hypot(a.at[0] - b.at[0], a.at[1] - b.at[1]) >= markerWorld - 0.001,
          `${a.id} and ${b.id} of layer ${a.level} are apart`,
        );
      }
    }
    return knots;
  };

  test("the Application has each knot once, none of them as a ring, and an open knot has the knots that it shares in front of it", async (t) => {
    const opened = await openPage(started, t, { definitions: shared() });
    await settled(opened);
    const before = await idsOf(opened);
    assert.equal(new Set(before).size, before.length, "each knot is one knot");
    assert.equal(await rings(opened), 0);

    // `access` is below `endpoint`, which has it first, and `feed` has it as well: opened, `feed` has it in front of it.
    const scene = await open(opened, "feed");
    for (const name of ["access", "importRole"]) {
      assert.ok(
        scene.knots.some((knot) => knot.name === name),
        `${name} is in front of the open knot`,
      );
    }
    const after = await idsOf(opened);
    assert.equal(new Set(after).size, after.length, "each knot is one knot, whichever is open");
    assert.equal(await rings(opened), 0);

    // The knot that was brought opens where it is, and the way back from it is to the knot that brought it.
    await named(opened, "access").click();
    await opens(opened, "access");
    await opened.studio.locator("#back").click();
    await opens(opened, "feed");
  });

  test("Application and Flow connect the guards, handler and view in runtime order", async (t) => {
    const opened = await openPage(started, t, {
      definitions: [
        declaring(definition(1, "expose", "signup", [2, 3, 4, 5]), { view: [5], guards: [3, 2], handler: [4] }),
        definition(2, "guard", "checkUser"),
        definition(3, "guard", "authorize"),
        definition(4, "command", "addUser"),
        definition(5, "query", "profile"),
        // The same guards in reverse order belong to another exposure's pipeline.
        declaring(definition(6, "expose", "invite", [2, 3, 4]), { guards: [2, 3], handler: [4] }),
      ],
    });
    for (const view of ["application", "flow"]) {
      await opened.studio.locator("#graph-view").selectOption(view);
      await open(opened, "signup");
      const edges = await opened.studio.locator("#canvas").evaluate((canvas) => {
        const names = new Map(
          [...document.querySelectorAll<HTMLElement>(".node:not(.inactive)")].map((el) => [
            el.dataset.key,
            el.dataset.id,
          ]),
        );
        const links = JSON.parse(canvas.dataset.links ?? "[]") as { from: string[]; to: string[] }[];
        return links
          .flatMap(({ from, to }) => from.flatMap((a) => to.map((b) => [names.get(a), names.get(b)])))
          .filter(([a, b]) => a && b);
      });
      assert.deepEqual(
        edges.sort(),
        [
          ["n1", "n3"],
          ["n2", "n4"],
          ["n3", "n2"],
          ["n4", "n5"],
        ],
        view,
      );
    }
  });

  test("an inline exposure shows both units and the selected command shows only its own", async (t) => {
    const opened = await openPage(started, t, {
      definitions: [
        declaring(definition(1, "expose", "signup", [2, 3]), { requirements: [2, 3] }),
        declaring(definition(2, "query", "load", [4]), { unitOfWork: [4] }),
        declaring(definition(3, "command", "addUser", [5]), { unitOfWork: [5] }),
        definition(4, "unit-of-work", "reading"),
        definition(5, "unit-of-work", "writing"),
      ],
    });
    const endpoint = await open(opened, "signup");
    const units = endpoint.knots.filter((k) => ["reading", "writing"].includes(k.name));
    assert.equal(units.length, 2);
    assert.ok(apart(units[0]!, units[1]!));
    const command = await open(opened, "addUser");
    assert.deepEqual(
      command.knots.filter((k) => ["reading", "writing"].includes(k.name)).map((k) => k.name),
      ["writing"],
    );
  });

  test("an inline exposure requirement opens its command in Flow with the caller on the left", async (t) => {
    const opened = await openPage(started, t, {
      definitions: [
        declaring(definition(1, "expose", "signup", [2, 3]), { guards: [2], requirements: [3] }),
        definition(2, "guard", "checkUser"),
        declaring(definition(3, "command", "addUser", [4]), { requirements: [4] }),
        operation(4, "saveUser"),
      ],
    });
    await opened.studio.locator("#graph-view").selectOption("flow");
    const toggle = named(opened, "signup").locator("[data-expand]");
    // The command is a knot below the exposure that is open, and a row of the one that is closed.
    await open(opened, "signup");
    await settled(opened);
    assert.equal(await toggle.count(), 0);
    await opened.studio.locator("#back").click();
    await toggle.click();
    await settled(opened);
    await named(opened, "signup").locator(".node-list-row").click();
    await opens(opened, "addUser");
    await settled(opened);
    assert.equal(await opened.studio.locator("#graph-view").inputValue(), "flow");
    const knots = await laid(opened);
    assert.ok(knots.n1!.at[0] < knots.n3!.at[0]);
    assert.equal(knots.n1!.level, knots.n3!.level);
  });

  test("Flow has what an exposure runs below it, the knots of Behavior too, as knots of their own, and a knot of both is one knot", async (t) => {
    const opened = await openPage(started, t, { definitions: shared() });
    await opened.studio.locator("#graph-view").selectOption("flow");
    await named(opened, "endpoint").waitFor();
    assert.equal(await rings(opened), 0);

    const endpoint = await open(opened, "endpoint");
    for (const name of ["access", "createRole"]) {
      assert.ok(
        endpoint.knots.some((knot) => knot.name === name),
        `${name} is in front of the exposure`,
      );
      assert.equal(endpoint.knots.find((knot) => knot.name === name)!.reference, false, `${name} is no ring`);
    }
    // The operation that the command runs is behind it, as a knot of its own: and it is one knot, whichever exposure is open.
    const ids = await idsOf(opened);
    assert.equal(
      ids.filter((id) => id === "n2").length,
      1,
      "the operation is one knot below the commands that have it",
    );
    assert.ok(!endpoint.knots.some((knot) => knot.name === "save"), "and behind, until a knot that runs it is open");
    await named(opened, "createRole").click();
    await opens(opened, "createRole");
    const command = await settled(opened);
    assert.ok(
      command.knots.some((knot) => knot.name === "save" && !knot.reference),
      "the command opened has its operation in front of it",
    );
    const [cmd, exp, op] = [
      command.knots.find(({ name }) => name === "createRole")!,
      command.knots.find(({ name }) => name === "endpoint")!,
      command.knots.find(({ name }) => name === "save")!,
    ];
    assert.ok(exp && !exp.reference);
    assert.ok(exp.x + exp.w <= cmd.x, "the exposure is at the left of the command");
    assert.ok(op.y >= cmd.y + cmd.h, "the operation is below the command");
    for (const [i, a] of command.knots.entries()) {
      for (const b of command.knots.slice(i + 1)) {
        assert.ok(apart(a, b), `${a.name} and ${b.name} do not overlap`);
      }
    }
    assert.ok(command.frames.some((f) => f.label.startsWith("USED BY")));
    const operation = await open(opened, "save");
    const [openOp, callerCmd] = [
      operation.knots.find(({ name }) => name === "save")!,
      operation.knots.find(({ name }) => name === "createRole")!,
    ];
    assert.ok(callerCmd && !callerCmd.reference);
    assert.ok(callerCmd.x + callerCmd.w <= openOp.x, "the command is at the left of the operation");
  });

  test("a knot that is a root of the view and is run by another is that one knot: the knot that runs it has a line to it", async (t) => {
    const opened = await openPage(started, t, { definitions: shared() });
    await opened.studio.locator("#graph-view").selectOption("flow");
    await named(opened, "endpoint").waitFor();
    await choosePick(opened.studio, "");
    await named(opened, "createRole").waitFor();
    await settled(opened);
    // The commands are roots of All, with the exposures: none of them is below an exposure as a second knot, and what uses a knot
    // is that knot, which has a line to it: the exposures are not copied below the knots that they run.
    const ids = await idsOf(opened);
    for (const id of ["n1", "n2", "n3", "n4", "n5", "n6"]) {
      assert.equal(ids.filter((found) => found === id).length, 1, `${id} is one knot`);
    }
    assert.equal(await rings(opened), 0);
    const scene = await open(opened, "endpoint");
    assert.ok(scene.knots.some((knot) => knot.name === "createRole"));
    // The command that is open has the exposures that run it at its left, which are the knots themselves, brought to it.
    const command = await open(opened, "createRole");
    const [run, exposure] = [
      command.knots.find(({ name }) => name === "createRole")!,
      command.knots.find(({ name }) => name === "endpoint")!,
    ];
    assert.ok(exposure && exposure.x + exposure.w <= run.x, "the exposure is at the left of the command");
    assert.equal(exposure.reference, false);
    assert.equal(await rings(opened), 0);
  });

  test("a knot that two commands run lies between them, whichever of them the graph has first", async (t) => {
    // The operation is run by the command of `third` and by the command that `first` and `second` share, which come later.
    const opened = await openPage(started, t, {
      definitions: [
        operation(1, "save"),
        declaring(definition(2, "command", "shared", [1]), { requirements: [1] }),
        declaring(definition(3, "command", "alone", [1]), { requirements: [1] }),
        declaring(definition(10, "expose", "third", [3]), { handler: [3] }),
        declaring(definition(11, "expose", "first", [2]), { handler: [2] }),
        declaring(definition(12, "expose", "second", [2]), { handler: [2] }),
      ],
    });
    await opened.studio.locator("#graph-view").selectOption("flow");
    await named(opened, "third").waitFor();
    await settled(opened);
    const world = await laid(opened);
    const [shared, alone, save] = [world.n2!, world.n3!, world.n1!];
    assert.ok(
      save.at[0] >= Math.min(shared.at[0], alone.at[0]) - 1 && save.at[0] <= Math.max(shared.at[0], alone.at[0]) + 1,
      "it is between the commands that run it, both of them",
    );
  });

  test("a model that an operation has is one knot, whichever models have the operation", async (t) => {
    const opened = await openPage(started, t, {
      definitions: [
        definition(1, "model", "Role"),
        definition(2, "model", "Team"),
        operation(3, "assign", {
          models: [
            { name: "Role", id: 1 },
            { name: "Team", id: 2 },
          ],
        }),
      ],
    });
    await opened.studio.locator("#graph-view").selectOption("behavior");
    await opened.studio.locator("#headline").filter({ hasText: "Behavior · Operation" }).waitFor();
    await opened.studio.locator("#group-by-model").check();
    await settled(opened);
    const ids = await idsOf(opened);
    for (const id of ["n1", "n2", "n3"]) {
      assert.equal(ids.filter((found) => found === id).length, 1, `${id} is one knot`);
    }
  });

  test("a knot that two exposures have lies behind them, between them, and does not hide when one of them is shown", async (t) => {
    const opened = await openPage(started, t, { definitions: shared() });
    await opened.studio.locator("#graph-view").selectOption("flow");
    await named(opened, "endpoint").waitFor();
    await settled(opened);
    const world = await laid(opened);
    const [first, second, between] = [world.n5!, world.n6!, world.n1!];
    assert.equal(between.level, 1);
    assert.ok(
      between.at[0] >= Math.min(first.at[0], second.at[0]) && between.at[0] <= Math.max(first.at[0], second.at[0]),
      "it is between the exposures that have it",
    );
  });

  test("no knot lies over another of its layer, whether several have it or one", async (t) => {
    // Six operations that three commands all run: each wants the middle of the three.
    const operations = Array.from({ length: 6 }, (_, i) => operation(10 + i, `operation${i}`));
    const ids = operations.map(({ id }) => id);
    const commands = [0, 1, 2].map((i) =>
      declaring(definition(20 + i, "command", `command${i}`, ids), { requirements: ids }),
    );
    const exposures = [0, 1, 2].map((i) =>
      declaring(definition(30 + i, "expose", `exposure${i}`, [20 + i]), { handler: [20 + i] }),
    );
    const opened = await openPage(started, t, { definitions: [...operations, ...commands, ...exposures] });
    await opened.studio.locator("#graph-view").selectOption("flow");
    await named(opened, "exposure0").waitFor();
    await settled(opened);
    const knots = await overNone(opened);
    const placed = knots.filter(({ id }) => ids.includes(Number(id.slice(1))));
    assert.equal(placed.length, 6);
    assert.equal(new Set(placed.map(({ level }) => level)).size, 1, "they are in one layer");
    // The same view is laid out the same when it is laid out again.
    await opened.studio.locator("#graph-view").selectOption("behavior");
    await settled(opened);
    await opened.studio.locator("#graph-view").selectOption("flow");
    await named(opened, "exposure0").waitFor();
    await settled(opened);
    assert.deepEqual(await laidOut(opened), knots);
  });

  /** Two exposures that run a command each, which run an operation each, and both operations have the model `Role`. */
  const sharingModel = (second: { models: { name: string; id: number }[] }) => [
    definition(1, "model", "Role"),
    definition(2, "model", "Team"),
    operation(3, "saveA", { models: [{ name: "Role", id: 1 }] }),
    operation(4, "saveB", second),
    declaring(definition(5, "command", "c1", [3]), { requirements: [3] }),
    declaring(definition(6, "command", "c2", [4]), { requirements: [4] }),
    declaring(definition(7, "expose", "first", [5]), { handler: [5] }),
    declaring(definition(8, "expose", "second", [6]), { handler: [6] }),
  ];

  test("a knot that only the knots of the page that is shown say is laid out, and an exposure that says it opens", async (t) => {
    const opened = await openPage(started, t, { definitions: sharingModel({ models: [{ name: "Role", id: 1 }] }) });
    await opened.studio.locator("#graph-view").selectOption("flow");
    await choosePick(opened.studio, "expose");
    await named(opened, "second").waitFor();
    // The model is below the operation of `first` and below that of `second`: it is one knot, and each of them has it.
    await open(opened, "second");
    const world = await laid(opened);
    assert.ok(world.n1 && world.n4, "the model and the operation that has it are laid out");
    assert.ok(world.n1.level > world.n4.level, "and the model is behind the operation");
  });

  test("a knot that says another and is on the page that is shown has it, whichever page has the knot that has it first", async (t) => {
    // The model is below the operation of the first exposure, which is on the first page, and below that of the last, which is not.
    const exposures = Array.from({ length: 12 }, (_, i) =>
      definition(100 + i, "expose", `route${String(i).padStart(2, "0")}`),
    );
    const opened = await openPage(started, t, {
      definitions: [
        ...sharingModel({ models: [{ name: "Role", id: 1 }] }).slice(0, 7),
        ...exposures,
        declaring(definition(8, "expose", "zzz", [6]), { handler: [6] }),
      ],
    });
    await opened.studio.locator("#graph-view").selectOption("flow");
    await choosePick(opened.studio, "expose");
    await named(opened, "first").waitFor();
    await pagerOf(opened).next.click();
    await named(opened, "zzz").waitFor();
    await settled(opened);
    const world = await laid(opened);
    assert.ok(world.n8 && world.n4 && world.n1, "the exposure, its operation and the model that it says are laid out");
  });

  test("a knot that is a root of a view is in its layer, whichever knot of the view says it below the knots that have it", async (t) => {
    // `assign` has both models, and is below the first; the second is a root of the view, and is not below `assign`.
    const opened = await openPage(started, t, {
      definitions: [
        definition(1, "model", "Role"),
        definition(2, "model", "Team"),
        definition(3, "model", "Other"),
        operation(4, "assign", {
          models: [
            { name: "Role", id: 1 },
            { name: "Team", id: 2 },
          ],
        }),
        operation(5, "touch", { models: [{ name: "Other", id: 3 }] }),
      ],
    });
    await opened.studio.locator("#graph-view").selectOption("behavior");
    await opened.studio.locator("#group-by-model").check();
    await named(opened, "Other").waitFor();
    await open(opened, "Other");
    const world = await laid(opened);
    assert.equal(world.n2!.level, world.n1!.level, "the models that are roots are in one layer");
    assert.ok(world.n4!.level > world.n1!.level, "and the operation is behind its model");
  });

  test("a root that another root runs stays in the layer of the roots, whichever knot is open", async (t) => {
    // `first` runs `c1`, and both are roots of All with `c2` and `lone`: none of them is behind another.
    const opened = await openPage(started, t, {
      definitions: [
        operation(1, "save"),
        declaring(definition(2, "command", "c1", [1]), { requirements: [1] }),
        declaring(definition(3, "command", "c2", [1]), { requirements: [1] }),
        declaring(definition(4, "expose", "first", [2]), { handler: [2] }),
        definition(5, "expose", "lone"),
      ],
    });
    await opened.studio.locator("#graph-view").selectOption("flow");
    await choosePick(opened.studio, "");
    await named(opened, "lone").waitFor();
    await open(opened, "lone");
    const world = await laid(opened);
    assert.equal(world.n2!.level, world.n3!.level, "the commands that are roots are in one layer");
    assert.equal(world.n4!.level, world.n3!.level, "and so is the exposure that runs one of them");
    assert.ok(world.n1!.level > world.n2!.level, "the operation is behind the commands");
  });

  test("a knot that two knots have lies in the middle of them, whatever knots of its layer come before it", async (t) => {
    // The listener has two handlers, which share the operation `shared`; the first has four others, the second none.
    const others = [10, 11, 12, 13];
    const opened = await openPage(started, t, {
      definitions: [
        ...others.map((id) => operation(id, `other${id}`)),
        operation(20, "shared"),
        declaring(definition(30, "command", "c1", [...others, 20]), { requirements: [...others, 20] }),
        declaring(definition(31, "command", "c2", [20]), { requirements: [20] }),
        declaring(definition(40, "listener", "L", [30, 31]), { handler: [30, 31] }),
      ],
    });
    await opened.studio.locator("#graph-view").selectOption("flow");
    await choosePick(opened.studio, "listener");
    await named(opened, "L").waitFor();
    await settled(opened);
    const knots = await overNone(opened);
    const [one, two, both] = ["n30", "n31", "n20"].map((id) => knots.find((knot) => knot.id === id)!);
    assert.ok(one && two && both, "they are laid out");
    assert.ok(
      Math.abs(both.at[0] - (one.at[0] + two.at[0]) / 2) < 0.01,
      "the knot that two have is in the middle of them",
    );
    assert.ok(Math.abs(both.at[1] - ((one.at[1] + two.at[1]) / 2 - rowPitch * 0.2)) < 0.01, "just behind them");
  });
});
