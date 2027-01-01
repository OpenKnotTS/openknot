import type { GraphNode } from "../src/graph.ts";
import { nodeIdentity, sharedIdentity } from "../src/identity.ts";
import { texts } from "../src/texts/index.ts";
import type { LensRef } from "../src/ui/blueprint-data/types.ts";
import { declaring, definition, openPage } from "./fixtures/blueprint-page.ts";
import { sceneAtRest } from "./fixtures/blueprint-scene.ts";
import { chooseKnot } from "./fixtures/blueprint-search.ts";
import { plannedKnot, planOf, shownFlow } from "./fixtures/chat.ts";
import { skip, startBrowser } from "./fixtures/host-page.ts";
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";

type Row = { id: string; text: string };
type Knot = {
  name: string;
  kind: string;
  identity: string;
  children: string[];
  after?: Record<string, string>;
  sections: { key: string; title: string; groups: { rows: Row[] }[] }[];
};
type FlowStep = { id: string; from?: string; text?: string };
type Layouts = Record<string, { roots: LensRef[] }>;
// The modules of the Blueprint that are not typed are typed here as far as the test uses them.
const { flowFrom, goesOn, reached, toldAt }: Record<string, unknown> = await import(`${"../src/ui/blueprint/flow.js"}`);
const from = flowFrom as (N: Record<string, Knot>, layouts: Layouts, id: string) => FlowStep[];
const told = reached as (N: Record<string, Knot>, layouts: Layouts, steps: FlowStep[]) => FlowStep[];
const numbers = toldAt as (narration: { steps: FlowStep[]; at: number }, id: string) => number[];
const on = goesOn as (N: Record<string, Knot>, layouts: Layouts, id: string) => boolean;

const knot = (kind: string, name: string, says: Record<string, string[]> = {}): Knot => ({
  name,
  kind,
  identity: kind === "event" ? sharedIdentity(kind, name) : JSON.stringify([kind, "app.ts", `["${name}","()"]`, null]),
  children: [],
  sections: Object.entries(says).map(([key, ids]) => ({
    key,
    title: key,
    groups: [{ rows: ids.map((id) => ({ id, text: id })) }],
  })),
});
/** A knot that is declared with a name, and is shown with another. */
const declaredAs = (name: string, shown: Knot): Knot => ({
  ...shown,
  identity: JSON.stringify(["command", "app.ts", JSON.stringify(["const", name]), null]),
});

// An exposure is guarded and runs a command, which has the name of the operation that it runs. The operation publishes one of the
// two events that the publisher carries, and a listener of that event starts another command.
const N: Record<string, Knot> = {
  api: { ...knot("expose", "removeApi", { guards: ["guard"], handler: ["command"] }), after: { command: "guard" } },
  guard: knot("guard", "access"),
  command: declaredAs(
    "removeCommand",
    knot("command", "remove", { operations: ["operation"], publishers: ["carrier"] }),
  ),
  operation: knot("operation", "remove", { publishes: ["removed"], raises: ["denied"] }),
  denied: knot("error", "Denied"),
  carrier: knot("publisher", "carrier", { publishes: ["removed", "other"] }),
  removed: knot("event", "role-removed"),
  other: knot("event", "role-added"),
  listener: knot("listener", "onRemoved", { consumes: ["removed"], handler: ["clean"] }),
  clean: knot("command", "clean"),
};

describe("The steps of a flow are what the graph says", () => {
  test("a flow goes in depth through what each knot runs, and on to who is told of the events that it publishes", () => {
    assert.deepEqual(from(N, {}, "api"), [
      { id: "api" },
      { id: "guard", from: "api" },
      { id: "command", from: "api" },
      { id: "operation", from: "command" },
      { id: "removed", from: "operation" },
      { id: "listener", from: "removed" },
      { id: "clean", from: "listener" },
      { id: "carrier", from: "command" },
    ]);
  });

  test("a flow that comes back to a knot ends", () => {
    const loop = { ...N, clean: knot("command", "clean", { operations: ["operation"] }) };
    assert.equal(from(loop, {}, "api").length, 8);
  });

  test("a flow goes on from every knot that runs another or tells one, and from no other", () => {
    assert.deepEqual(
      Object.keys(N).filter((id) => on(N, {}, id)),
      ["api", "command", "operation", "removed", "listener"],
    );
  });
});

describe("The steps of a flow that is told are linked as the graph links them", () => {
  const steps = (...names: string[]) => names.map((id) => ({ id, text: id }));

  test("a step is reached from the last step that the graph links to it, whichever way the link goes", () => {
    assert.deepEqual(
      told(N, {}, steps("api", "guard", "command", "operation", "removed", "listener")).map(({ from }) => from),
      [undefined, "api", "api", "command", "operation", "removed"],
    );
  });

  test("a step that nothing before it is linked to is reached from none, and keeps what is said of it", () => {
    assert.deepEqual(told(N, {}, steps("api", "other")), steps("api", "other"));
  });

  test("a knot has the numbers of the steps that were told at it, and none before the flow comes to it", () => {
    const flow = steps("api", "command", "api");
    const at = (step: number) => ["api", "command"].map((id) => numbers({ steps: flow, at: step }, id));
    assert.deepEqual([-1, 0, 1, 2].map(at), [
      [[], []],
      [[1], []],
      [[1], [2]],
      [[1, 3], [2]],
    ]);
  });
});

const definitions = [
  declaring(definition(1, "expose", "endpoint"), { guards: [2], handler: [3] }),
  definition(2, "guard", "access"),
  declaring(definition(3, "command", "handler"), { requirements: [4] }),
  definition(4, "command", "nested"),
];

/** What the server keeps a step by: the identity of the node, or the name of a knot that the plan adds. */
const identityOf = (name: string) =>
  nodeIdentity(definitions.find(({ names }) => names[0] === name) as unknown as GraphNode, "/")!;

describe("A flow that the chat shows is narrated on the graph", { skip }, () => {
  let started: Awaited<ReturnType<typeof startBrowser>>;
  before(async () => {
    started = await startBrowser();
  });
  after(() => started?.browser.close());
  type Options = Partial<Parameters<typeof openPage>[2]>;
  const open = (t: Parameters<typeof openPage>[1], options: Options = {}) =>
    openPage(started, t, { definitions, ...options });
  type Opened = Awaited<ReturnType<typeof open>>;
  type Studio = Opened["studio"];

  const flow = (title = "The call", more: { knot: string; text: string }[] = []) =>
    planOf([], {
      flow: shownFlow(title, [
        { knot: identityOf("endpoint"), text: "It is **called**." },
        { knot: identityOf("access"), text: "It lets in." },
        { knot: identityOf("handler"), text: "It is done." },
        ...more,
      ]),
    });
  const panel = (studio: Studio) => studio.locator("#narration");
  const at = (studio: Studio, step: string) => studio.locator("#narration-step", { hasText: step }).waitFor();
  const said = (studio: Studio, text: string) => studio.locator("#narration-body", { hasText: text }).waitFor();
  /** The flow is shown whole, and is started. */
  const start = async (studio: Studio, steps: number) => {
    await at(studio, `0 / ${steps}`);
    await studio.locator("#narration-next").click();
    await at(studio, `1 / ${steps}`);
  };
  /** The knots as they are at rest: what is in focus with its number, and which of them is the one that is told. */
  const shown = async (studio: Studio) => {
    await sceneAtRest(studio);
    return studio
      .locator("#nodes")
      .evaluate((layer) =>
        Object.fromEntries(
          [...layer.querySelectorAll<HTMLElement>(".node")].map((node) => [
            node.querySelector(".node-name")!.textContent,
            [
              node.style.filter ? "blurred" : "sharp",
              ...(node.classList.contains("told") ? [JSON.parse(node.style.getPropertyValue("--told"))] : []),
              ...(node.classList.contains("telling") ? ["telling"] : []),
            ].join(" "),
          ]),
        ),
      );
  };
  const openKnot = (studio: Studio) => studio.locator(".node.selected .node-name").innerText();
  /** The panel against the knot of its step, read again until the camera is still and the panel is placed for it. */
  const placement = async (studio: Studio, selector = ".node.selected") => {
    const read = () =>
      panel(studio).evaluate((element, selector) => {
        const knot = document.querySelector(selector)!.getBoundingClientRect();
        const box = element.getBoundingClientRect();
        const stage = document.getElementById("stage")!.getBoundingClientRect();
        const hud = document.getElementById("hud")!.getBoundingClientRect();
        return {
          knot: `${knot.left},${knot.top}`,
          gap: Math.max(knot.left - box.right, box.left - knot.right, knot.top - box.bottom, box.top - knot.bottom),
          inside:
            box.left >= stage.left && box.right <= stage.right && box.top >= hud.bottom && box.bottom <= stage.bottom,
        };
      }, selector);
    await sceneAtRest(studio);
    let reading = await read();
    for (let waited = 0; waited < 8000 && !(reading.gap >= 0 && reading.gap <= 12 && reading.inside); waited += 50) {
      await sleep(50);
      reading = await read();
    }
    assert.ok(reading.gap >= 0 && reading.gap <= 12, `the panel is ${reading.gap}px from its knot`);
    assert.equal(reading.inside, true, "the panel is in the stage and below the HUD");
    return reading;
  };

  test("the steps are gone through with the buttons and the arrows, and Escape gives the view back", async (t) => {
    const { page, studio, state } = await open(t);
    const headline = await studio.locator("#headline").innerText();
    state.chat.show(flow());
    await start(studio, 3);
    assert.equal(await studio.locator("#narration-title").innerText(), "The call");
    assert.equal(await studio.locator("#narration-body strong").innerText(), "called");
    assert.equal(await openKnot(studio), "endpoint");

    await studio.locator("#narration-next").click();
    await at(studio, "2 / 3");
    await said(studio, "It lets in.");
    assert.equal(await openKnot(studio), "access");
    await sceneAtRest(studio);
    // The link that leads to the step is the one that is marked.
    const marked = await studio.locator("#canvas").evaluate((canvas) => {
      const links = JSON.parse(canvas.dataset.links!) as { from: string[]; to: string[]; told?: boolean }[];
      return links.filter((link) => link.told).map(({ from, to }) => [...from, ...to].sort());
    });
    assert.deepEqual(marked, [["@focus/n1", "@focus/n2"]]);

    await page.keyboard.press("ArrowRight");
    await at(studio, "3 / 3");
    assert.equal(await openKnot(studio), "handler");
    assert.equal(await studio.locator("#narration-next").isDisabled(), true);
    await page.keyboard.press("ArrowRight");
    await page.keyboard.press("ArrowLeft");
    await at(studio, "2 / 3");

    await page.keyboard.press("Escape");
    await panel(studio).waitFor({ state: "hidden" });
    assert.equal(await studio.locator("#headline").innerText(), headline);
    assert.equal(await studio.locator(".node.selected").count(), 0);
  });

  test("a key that is held with Ctrl, Alt or Command is not of the page: no step is gone to, and the graph is not zoomed", async (t) => {
    const { page, studio } = await open(t, { plan: flow() });
    await start(studio, 3);
    await studio.locator("#plus").click();
    await sceneAtRest(studio);
    const zoom = studio.locator("#zoom");
    const nearer = await zoom.innerText();
    assert.notEqual(nearer, "100%");
    for (const shortcut of ["Alt+ArrowRight", "Meta+ArrowRight", "Control+f", "Control+-", "Control+="]) {
      await page.keyboard.press(shortcut);
    }
    await sceneAtRest(studio);
    assert.equal(await zoom.innerText(), nearer);
    assert.equal(await studio.locator("#narration-step").innerText(), "1 / 3");

    await page.keyboard.press("f");
    await zoom.filter({ hasText: "100%" }).waitFor();
    await page.keyboard.press("ArrowRight");
    await at(studio, "2 / 3");
  });

  test("Escape closes what is over the narration first: the settings, and the search", async (t) => {
    const { page, studio, state } = await open(t);
    state.chat.show(flow());
    await start(studio, 3);

    await studio.locator("#settings-toggle").click();
    await page.keyboard.press("Escape");
    await studio.locator("#settings").waitFor({ state: "hidden" });
    assert.equal(await panel(studio).isVisible(), true);

    await studio.locator("#search-query").fill("end");
    await page.keyboard.press("Escape");
    assert.equal(await studio.locator("#search-query").inputValue(), "");
    assert.equal(await panel(studio).isVisible(), true);

    await page.keyboard.press("Escape");
    await panel(studio).waitFor({ state: "hidden" });
  });

  test("the flow is shown whole until it starts, and then each knot comes into focus with its number as it is told", async (t) => {
    const { page, studio } = await open(t, {
      plan: flow("Back again", [{ knot: identityOf("access"), text: "Again." }]),
    });
    await at(studio, "0 / 4");
    const whole = { endpoint: "sharp", access: "sharp", handler: "sharp" };
    assert.deepEqual(await shown(studio), whole);
    assert.equal(await studio.locator("#narration-next").innerText(), texts.narration.start);
    assert.equal(await studio.locator("#narration-previous").isDisabled(), true);
    assert.equal(await studio.locator(".node.selected").count(), 0);
    // The panel is beside the knot that the flow starts from.
    await placement(studio, '.node[aria-label^="endpoint"]');

    await start(studio, 4);
    assert.equal(await studio.locator("#narration-next").innerText(), texts.narration.next);
    const first = { endpoint: "sharp 1 telling", access: "blurred", handler: "blurred" };
    assert.deepEqual(await shown(studio), first);
    await page.keyboard.press("ArrowRight");
    assert.deepEqual(await shown(studio), { endpoint: "sharp 1", access: "sharp 2 telling", handler: "blurred" });
    await page.keyboard.press("ArrowRight");
    assert.deepEqual(await shown(studio), { endpoint: "sharp 1", access: "sharp 2", handler: "sharp 3 telling" });
    await page.keyboard.press("ArrowRight");
    assert.deepEqual(await shown(studio), { endpoint: "sharp 1", access: "sharp 2 · 4 telling", handler: "sharp 3" });

    // The way back blurs again what it leaves, to the flow as a whole, and there is nothing before that.
    for (const _ of [3, 2, 1]) {
      await page.keyboard.press("ArrowLeft");
    }
    assert.deepEqual(await shown(studio), first);
    await studio.locator("#narration-previous").click();
    await at(studio, "0 / 4");
    assert.deepEqual(await shown(studio), whole);
    await page.keyboard.press("ArrowLeft");
    await at(studio, "0 / 4");
  });

  test("the panel is a small one beside the knot of its step, and goes where the knot goes", async (t) => {
    const { page, studio } = await open(t, { plan: flow() });
    await start(studio, 3);
    const first = await placement(studio);
    const box = (await panel(studio).boundingBox())!;
    const stage = (await studio.locator("#stage").boundingBox())!;
    assert.ok(box.width < stage.width / 2 && box.height < stage.height, JSON.stringify(box));

    // The view is dragged where there is nothing: the knot goes with it.
    await page.mouse.move(stage.x + 24, stage.y + stage.height - 24);
    await page.mouse.down();
    await page.mouse.move(stage.x + 124, stage.y + stage.height - 24, { steps: 12 });
    await page.mouse.up();
    for (let waited = 0; (await placement(studio)).knot === first.knot; waited += 50) {
      assert.ok(waited < 4000, "the knot moved");
      await sleep(50);
    }

    // And it is beside the knot of each step, and inside the stage however much is said there.
    await studio.locator("#narration-next").click();
    await placement(studio);
  });

  test("a step that says much is read in the panel, which stays in the stage", async (t) => {
    const long = "The guard runs before the handler.\n\n".repeat(40);
    const { studio } = await open(t, {
      plan: planOf([], { flow: shownFlow("Long", [{ knot: identityOf("endpoint"), text: long }]) }),
    });
    await start(studio, 1);
    await said(studio, "The guard runs");
    await placement(studio);
    // After one step there is nothing to go to.
    assert.equal(await studio.locator("#narration-next").isDisabled(), true);
  });

  test("the panel of the plan tells the flow again, and a flow that is shown again is told by itself", async (t) => {
    const { page, studio, state } = await open(t, { plan: flow() });
    await start(studio, 3);
    // The panel of the plan says which of the two the graph shows, and is where the user chooses the other.
    const shows = (what: string) => studio.locator("#plan-shows").getByRole("button", { name: what, exact: true });
    const { plan: planShown, flow: flowShown } = texts.planPanel.shows;
    const pressed = async () =>
      Promise.all([planShown, flowShown].map((what) => shows(what).getAttribute("aria-pressed")));
    assert.deepEqual(await pressed(), ["false", "true"]);
    await studio.locator("#narration-close").click();
    await panel(studio).waitFor({ state: "hidden" });
    assert.deepEqual(await pressed(), ["true", "false"]);
    await shows(flowShown).click();
    await start(studio, 3);
    await page.keyboard.press("ArrowRight");
    await at(studio, "2 / 3");
    await shows(planShown).click();
    await panel(studio).waitFor({ state: "hidden" });
    assert.deepEqual(await pressed(), ["true", "false"]);
    await shows(flowShown).click();
    await start(studio, 3);

    const again = flow();
    state.chat.show({ ...again, flow: { ...again.flow!, shown: "later" } });
    await at(studio, "0 / 3");
  });

  test("the panel of the plan tells the flow on the graph that it is of, whichever one the user went to", async (t) => {
    const [app, other] = ["app", "other"].map((name) => ({
      id: `static:flow:${name}.ts`,
      name,
      kind: "flow" as const,
      file: `${name}.ts`,
      line: 1,
    }));
    const { studio } = await open(t, { applications: [app!, other!], plan: flow() });
    await start(studio, 3);
    await studio.locator("#application").selectOption(other!.id);
    await panel(studio).waitFor({ state: "hidden" });
    await studio.locator('#stage[aria-busy="false"]').waitFor();
    await studio.locator("#plan-shows").getByRole("button", { name: texts.planPanel.shows.flow, exact: true }).click();
    await start(studio, 3);
    assert.equal(await studio.locator("#application").inputValue(), app!.id);
  });

  test("a flow goes through the knots that the plan adds, by their names", async (t) => {
    const added = plannedKnot("audit", "new", "It writes who called.", [], "command");
    const { studio } = await open(t, {
      plan: { ...flow("With the audit", [{ knot: "audit", text: "It is written." }]), knots: [added] },
    });
    await start(studio, 4);
    for (const step of ["2 / 4", "3 / 4", "4 / 4"]) {
      await studio.locator("#narration-next").click();
      await at(studio, step);
    }
    assert.equal(await openKnot(studio), "audit");
  });

  test("a flow whose knots are not on the graph is not told, and the page says so", async (t) => {
    const { studio } = await open(t, {
      plan: planOf([], { flow: shownFlow("Gone", [{ knot: "missing", text: "Nothing." }]) }),
    });
    await studio.locator("#notice.error").filter({ hasText: texts.narration.notDrawn }).waitFor();
    assert.equal(await panel(studio).isHidden(), true);
  });

  test("going to another view of the graph ends the narration, and so does a graph that is read again", async (t) => {
    const { studio } = await open(t, { plan: flow() });
    await start(studio, 3);
    await studio.locator("#graph-view").selectOption("flow");
    await panel(studio).waitFor({ state: "hidden" });
    assert.equal(await studio.locator("#graph-view").inputValue(), "flow");

    await studio.locator("#plan-shows").getByRole("button", { name: texts.planPanel.shows.flow, exact: true }).click();
    await start(studio, 3);
    await studio.locator("#refresh").click();
    await panel(studio).waitFor({ state: "hidden" });
  });

  test("a flow is told over a file that is open", async (t) => {
    const { studio, state } = await open(t, { plan: flow() });
    await start(studio, 3);
    await studio.locator("#source-toggle").click();
    await studio.locator("#source-code .source-line").first().click();
    await studio.locator("#file-view").waitFor();
    state.chat.show(flow("Another call"));
    await studio.locator("#narration-title").getByText("Another call").waitFor();
    await start(studio, 3);
    assert.equal(await studio.locator("#file-view").isHidden(), true);
  });

  test("a graph that is read again during a flow has the knot open that was open before it", async (t) => {
    const { studio, state } = await open(t);
    await chooseKnot(studio, "nested");
    await sceneAtRest(studio);
    state.chat.show(flow());
    await start(studio, 3);
    await studio.locator("#refresh").click();
    await panel(studio).waitFor({ state: "hidden" });
    await studio.locator('#stage[aria-busy="false"]').waitFor();
    assert.equal(await openKnot(studio), "nested");
  });
});
