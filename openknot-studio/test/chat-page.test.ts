import type { GraphNode } from "../src/graph.ts";
import { nodeIdentity } from "../src/identity.ts";
import type { PlanKnot } from "../src/plan-knot.ts";
import type { Comparison, PlanRecord } from "../src/plans.ts";
import { texts } from "../src/texts/index.ts";
import { composition } from "./fixtures/blueprint-frames.ts";
import { declaring, definition, openPage } from "./fixtures/blueprint-page.ts";
import { sceneAtRest } from "./fixtures/blueprint-scene.ts";
import { directory, plannedKnot, planOf, shownFlow } from "./fixtures/chat.ts";
import { skip, startBrowser } from "./fixtures/host-page.ts";
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";

type Definition = ReturnType<typeof definition>;
type Opened = Awaited<ReturnType<typeof openPage>>;

const definitions = [
  definition(1, "expose", "endpoint", [2, 3], 5),
  definition(2, "guard", "access"),
  definition(3, "command", "handler"),
];
/** A knot of the plan that is of a node of the code. */
const of = (node: Definition, status: "modify" | "remove", description = "It changes."): PlanKnot => ({
  ...plannedKnot(node.names[0]!, status, description, [], node.kind),
  identity: nodeIdentity(node as unknown as GraphNode, "/")!,
});
const [endpoint, access, handler] = definitions as [Definition, Definition, Definition];
const agreed: Comparison = {
  step: "end",
  agreed: true,
  missing: [],
  tests: [],
  unexpected: [],
  conflicts: [],
  outside: [],
  guards: [],
};
const { selection } = planOf([]);
const work = { directory: "/", head: "head", tree: "tree", through: "container" } as const;

describe("The page shows what its chat has on the graph", { skip }, () => {
  let started: Awaited<ReturnType<typeof startBrowser>>;
  before(async () => {
    started = await startBrowser();
  });
  after(() => started?.browser.close());

  const open = (t: Parameters<typeof openPage>[1], options: Partial<Parameters<typeof openPage>[2]> = {}) =>
    openPage(started, t, { definitions, ...options });
  const dock = ({ studio }: Opened) => studio.locator("#plan-dock");
  const rows = ({ studio }: Opened) => studio.locator("#plan-body .plan-knot");
  /** The line of the changes, which is pressed to see the knots that are under it. */
  const changes = ({ studio }: Opened) => studio.locator("#plan-changes > summary");
  /** What the panel says under the steps of a plan that is done. */
  const done = '#plan-progress[data-state="done"] #plan-status';
  /** The knots of the graph that has the whole application, and not the Focused view alone. */
  const normal = async ({ studio }: Opened) => {
    await studio.locator('#focus-view button[data-view="normal"]').click();
    await sceneAtRest(studio);
  };
  const until = async (done: () => boolean | Promise<boolean>) => {
    for (let waited = 0; waited < 8000; waited += 50) {
      if (await done()) {
        return;
      }
      await sleep(50);
    }
    assert.fail("not done in time");
  };
  const changing = (more: Partial<PlanRecord> = {}) =>
    planOf(
      [
        plannedKnot("audit", "new", "It writes who called.", [], "command"),
        of(access, "modify", "It asks for a role."),
        of(handler, "remove", "Nothing calls it."),
      ],
      more,
    );

  test("a plan that the chat makes opens the panel, with its knots by what happens to them, and marks them on the graph", async (t) => {
    const opened = await open(t);
    const { studio, state } = opened;
    assert.equal(await dock(opened).isHidden(), true);

    state.chat.show(changing());
    await dock(opened).waitFor();

    assert.equal(await studio.locator("#plan-title").innerText(), "The change");
    assert.deepEqual(await studio.locator(".plan-knots h3").allTextContents(), ["New 1", "Modified 1", "Removed 1"]);
    assert.deepEqual(await rows(opened).allTextContents(), ["audit", "access", "handler"]);
    // They are one line, which counts them by what happens to them, until it is opened.
    const { marks } = texts.planPanel;
    assert.equal(await changes(opened).locator("small").innerText(), "3");
    assert.deepEqual(await changes(opened).locator(".plan-counts > *").allInnerTexts(), [
      `${marks.new}1`,
      `${marks.modify}1`,
      `${marks.remove}1`,
    ]);
    assert.equal(await studio.locator(".plan-knots:visible").count(), 0);
    await changes(opened).click();
    await until(async () => (await studio.locator(".plan-knots:visible").count()) === 3);
    assert.equal(await studio.locator(".plan-knots p:visible").count(), 0);
    for (const [status, name] of [
      ["new", "audit"],
      ["modify", "access"],
      ["remove", "handler"],
    ]) {
      await studio.locator(`.node.review-${status}:not(.inactive)`).filter({ hasText: name! }).first().waitFor();
    }

    // Closed, the graph is the one of the code: nothing is marked, and what the plan adds is not there.
    await studio.locator("#plan-toggle").click();
    await dock(opened).waitFor({ state: "hidden" });
    await sceneAtRest(studio);
    assert.equal(await studio.locator(".node:is(.review-new, .review-modify, .review-remove)").count(), 0);
    assert.equal(await studio.locator(".node:not(.inactive)").filter({ hasText: "audit" }).count(), 0);
  });

  test("the panel stays closed when the user closed it and the plan goes on, and opens for what the chat shows", async (t) => {
    const opened = await open(t, { plan: planOf([of(access, "modify")]) });
    const { studio, state } = opened;
    await dock(opened).waitFor();
    await studio.locator("#plan-toggle").click();
    await dock(opened).waitFor({ state: "hidden" });

    state.chat.show(planOf([of(access, "modify"), of(handler, "modify")]));
    await until(async () => (await rows(opened).count()) === 2);
    assert.equal(await dock(opened).isHidden(), true);

    state.chat.show(
      planOf([of(access, "modify"), of(handler, "modify")], {
        flow: shownFlow("The call", [{ knot: "access", text: "It is checked." }]),
      }),
    );
    await dock(opened).waitFor();
  });

  test("the layers of the plan say which is open, and what it lacks", async (t) => {
    const opened = await open(t, {
      plan: changing({
        layers: [
          { layer: "behavior", state: "none", missing: [] },
          { layer: "flow", state: "open", missing: ["Who may call it?"] },
          { layer: "plugs", state: "waiting", missing: [] },
          { layer: "container", state: "none", missing: [] },
        ],
      }),
    });
    const layers = opened.studio.locator("#plan-layers > li");
    await layers.first().waitFor();
    // A layer with nothing to do is not told.
    assert.deepEqual(await layers.evaluateAll((all) => all.map((item) => (item as HTMLElement).dataset.state)), [
      "open",
      "waiting",
    ]);
    assert.equal(await layers.first().locator("li").innerText(), "Who may call it?");
  });

  test("the panel says how far the implementation is, and what the code has against the plan", async (t) => {
    const opened = await open(t, { plan: changing({ work }) });
    const { studio, state } = opened;
    await studio
      .locator("#plan-status")
      .filter({ hasText: texts.planPanel.implementing(texts.layers.names.container!) })
      .waitFor();

    const different = { ...agreed, agreed: false, missing: ["audit: not in the code"], guards: ["endpoint · access"] };
    state.chat.show(changing({ work, comparison: different }));
    await studio.locator('#plan-progress[data-state="different"]').waitFor();
    const { differences } = texts.planPanel;
    assert.deepEqual(await studio.locator(".plan-difference h3").allTextContents(), [
      differences.missing,
      differences.guards,
    ]);
    // Each kind is a line that counts what it has, and opens to it.
    assert.equal(await studio.locator(".plan-missing small").innerText(), "1");
    assert.equal(await studio.locator(".plan-difference li:visible").count(), 0);
    await studio.locator(".plan-missing summary").click();
    await studio.locator(".plan-missing li").getByText("audit: not in the code", { exact: true }).waitFor();
    await studio.locator(".plan-guards summary").click();
    await studio.locator(".plan-guards li").getByText("endpoint · access", { exact: true }).waitFor();

    state.chat.show(changing({ work, comparison: agreed, done: true }));
    await studio.locator(done).waitFor();
    assert.equal(await studio.locator(".plan-difference").count(), 0);
  });

  test("an entry of what the code has against the plan leads to its knot, with its code shown, or else to its file", async (t) => {
    const [missing, outside, told] = ["modify guard access: a change of the node", "helpers.ts:3", "endpoint: guarded"];
    const different = {
      ...agreed,
      agreed: false,
      missing: [missing],
      outside: [outside],
      guards: [told],
      places: { [missing]: { knot: of(access, "modify").identity! }, [outside]: { path: "helpers.ts", line: 3 } },
    };
    const opened = await open(t, { plan: changing({ work, comparison: different }) });
    const { studio, state } = opened;
    const entry = (kind: string) => studio.locator(`.plan-${kind} .plan-entries > li`);
    for (const kind of ["missing", "guards", "outside"]) {
      await studio.locator(`.plan-${kind} summary`).click();
    }

    await entry("missing").getByRole("button", { name: missing }).click();
    await studio
      .locator(".node.selected .node-name")
      .filter({ hasText: /^access$/ })
      .waitFor();
    await studio.locator("#source-filename").filter({ hasText: "app.ts:2" }).waitFor();
    assert.deepEqual(state.fileCalls, []);

    // What is nowhere is said as it is, and what is of no knot is its file, whole, at its line.
    await entry("guards").getByText(told, { exact: true }).waitFor();
    assert.equal(await entry("guards").getByRole("button").count(), 0);
    await entry("outside").getByRole("button", { name: outside }).click();
    await studio.locator("#file-view").waitFor();
    assert.equal(await studio.locator("#file-view-lines").innerText(), texts.fileView.lines(3, 3));
    assert.equal(await studio.locator("#file-view .source-line-hit").innerText(), "// helpers.ts 3");
    assert.deepEqual(state.fileCalls, ["helpers.ts"]);
    // The file says what the plan changed in it: the line that it wrote, and the line that it took away, where it was, with no number.
    const rows = studio.locator("#file-view .source-line");
    assert.deepEqual(await studio.locator("#file-view .file-view-added").allTextContents(), ["// helpers.ts 2"]);
    assert.deepEqual(
      await rows.evaluateAll((all) =>
        all
          .slice(3, 6)
          .map((row) => [row.dataset.line ?? null, row.textContent, row.classList.contains("file-view-removed")]),
      ),
      [
        ["4", "// helpers.ts 4", false],
        [null, "// taken away", true],
        ["5", "// helpers.ts 5", false],
      ],
    );
  });

  test("a knot that an entry leads to is seen over a file that is open, and its code is gone with it when the user leaves it", async (t) => {
    const [missing, outside, elsewhere] = [
      "modify guard access: a change of the node",
      "helpers.ts:3",
      "other: guarded",
    ];
    const different = {
      ...agreed,
      agreed: false,
      missing: [missing],
      outside: [outside],
      guards: [elsewhere],
      places: {
        [missing]: { knot: of(access, "modify").identity! },
        [outside]: { path: "helpers.ts", line: 3 },
        [elsewhere]: { knot: "a knot of another graph", path: "guards.ts", line: 2 },
      },
    };
    const opened = await open(t, { plan: changing({ work, comparison: different }) });
    const { studio, state } = opened;
    const entry = (kind: string, name: string) =>
      studio.locator(`.plan-${kind} .plan-entries > li`).getByRole("button", { name });
    for (const kind of ["missing", "guards", "outside"]) {
      await studio.locator(`.plan-${kind} summary`).click();
    }
    const chosen = studio.locator(".node.selected .node-name").filter({ hasText: /^access$/ });
    const code = studio.locator("#source-preview");
    const view = studio.locator("#file-view");

    // A knot that the graph does not have is its file, and the knot that the next entry leads to is seen over that file.
    await entry("guards", elsewhere).click();
    await view.waitFor();
    assert.deepEqual(state.fileCalls, ["guards.ts"]);
    await entry("missing", missing).click();
    await view.waitFor({ state: "hidden" });
    await chosen.waitFor();
    await code.waitFor();

    // The code was shown for that knot: the user who leaves it has the code as they had it, which is not shown.
    await studio.locator("#back").click();
    await chosen.waitFor({ state: "detached" });
    await studio
      .locator(".node:not(.inactive) .node-name")
      .filter({ hasText: /^access$/ })
      .click();
    await chosen.waitFor();
    assert.equal(await studio.locator("#source-toggle").getAttribute("aria-expanded"), "false");
    assert.equal(await code.isHidden(), true);

    // The code that the user asked for stays, whatever an entry shows after it.
    await studio.locator("#source-toggle").click();
    await code.waitFor();
    await entry("outside", outside).click();
    await view.waitFor();
    await entry("missing", missing).click();
    await view.waitFor({ state: "hidden" });
    await studio.locator("#back").click();
    await chosen.waitFor({ state: "detached" });
    await studio
      .locator(".node:not(.inactive) .node-name")
      .filter({ hasText: /^access$/ })
      .click();
    await code.waitFor();
  });

  test("while the plan is implemented each knot says how far it is, and the panel counts them and says which one is being written, or how many", async (t) => {
    const opened = await open(t, { plan: changing({ work }), motion: true });
    const { studio, state } = opened;
    const line = (name: string) =>
      studio.locator(".node:not(.inactive)").filter({ hasText: name }).locator(".review-state").first();
    const panel = studio.locator("#plan-progress");
    const { making, steps, counted, writing, wired, implementing } = texts.planPanel;
    const status = panel.locator("#plan-status");
    const through = implementing(texts.layers.names.container!);
    /** The step that the implementation is in, once it is what is expected, with those before it done and those after it to do. */
    const says = async (step: keyof typeof steps, stands: string) => {
      await status.getByText(stands, { exact: true }).waitFor();
      await panel.locator('[aria-current="step"]').getByText(steps[step], { exact: true }).waitFor();
      const at = Object.keys(steps).indexOf(step);
      assert.deepEqual(
        await panel.locator("li").evaluateAll((all) => all.map((one) => one.dataset.state)),
        Object.keys(steps).map((_, index) => (index < at ? "done" : index === at ? "current" : "todo")),
      );
    };
    await dock(opened).waitFor();
    await says("wire", through);

    const reads = state.graphCalls.length;
    state.chat.progress({ step: "wire", knots: ["writing", "waiting", "made"] });
    await says("wire", counted(1, 3, writing(["audit"])));
    assert.deepEqual(
      [await line("audit").innerText(), await line("access").innerText(), await line("handler").innerText()],
      [making.writing, making.waiting, making.made],
    );
    // The one that is being written has a ring that turns around its marker, and the colour that it has when it is made.
    const drawn = (name: string) =>
      studio
        .locator(".node:not(.inactive)")
        .filter({ hasText: name })
        .first()
        .evaluate((element) => ({
          ring: getComputedStyle(element.querySelector(".node-icon")!, "::after").animationName,
          colour: getComputedStyle(element.querySelector(".node-name")!).color,
        }));
    const written = await drawn("audit");
    assert.equal(written.ring, "writing");
    assert.equal((await drawn("access")).ring, "none");

    state.chat.progress({ step: "wire", knots: ["writing", "writing", "made"] });
    await says("wire", counted(1, 3, writing(["audit", "access"])));
    assert.match(await status.innerText(), /2 in parallel/);

    // It goes on while the user is on a knot: the page takes them nowhere, and reads no graph for it.
    await changes(opened).click();
    const user = rows(opened).filter({ hasText: "access" });
    await user.waitFor();
    await user.focus();
    state.chat.progress({ step: "wire", knots: ["made", "made", "made"] });
    await says("wire", counted(3, 3, wired));
    assert.equal(await line("audit").innerText(), making.made);
    assert.deepEqual(await drawn("audit"), { ...written, ring: "none" });
    assert.equal(await user.evaluate((row) => row === document.activeElement), true);
    assert.equal(state.graphCalls.length, reads);

    // A knot of a later layer has nothing to do yet, and is not counted.
    state.chat.progress({ step: "wire", knots: ["made", null, null] });
    await says("wire", counted(1, 1, wired));
    assert.equal(await line("access").innerText(), texts.engine.reviewState.modify);

    // The comparisons take it on: the bodies, then the tests, then the review of the graph.
    state.chat.progress({ step: "code", knots: ["made", "waiting", "made"] });
    state.chat.show(changing({ revision: 2, work, comparison: { ...agreed, step: "wire" } }));
    await says("code", counted(2, 3, through));
    state.chat.progress({ step: "code", knots: ["made", "made", "made"] });
    await says("test", through);
    state.chat.show(changing({ revision: 3, work, comparison: { ...agreed, agreed: false } }));
    await says("review", texts.planPanel.different("end"));

    state.chat.progress(undefined);
    state.chat.show(changing({ work, comparison: agreed, done: true }));
    await studio.locator(done).waitFor();
    assert.equal(await panel.locator('li[data-state="done"]').count(), Object.keys(steps).length);
    // The knots are drawn again from the code, where none of them is being made.
    await studio.locator("[data-making]").first().waitFor({ state: "detached" });
  });

  test("once the plan is done the panel says that its changes are in the code, and so does each knot", async (t) => {
    const opened = await open(t, { plan: changing({ work }) });
    const { studio, state } = opened;
    const line = (name: string) =>
      studio.locator(".node:not(.inactive)").filter({ hasText: name }).locator(".review-state").first();
    await changes(opened).waitFor();
    assert.equal(await studio.locator(done).count(), 0);
    assert.equal(await line("access").innerText(), texts.engine.reviewState.modify);

    state.definitions = [...definitions, definition(4, "command", "audit")];
    state.chat.show(changing({ revision: 2, work, comparison: agreed, done: true }));
    await studio.locator(done).waitFor();
    assert.equal(await studio.locator(done).innerText(), texts.planPanel.done);
    assert.equal(await studio.locator("#plan-layers").count(), 0);
    const { reviewDone } = texts.engine;
    await line("audit").filter({ hasText: reviewDone.new }).waitFor();
    assert.equal(await line("access").innerText(), reviewDone.modify);

    // The knot that is picked says what changed in it, and that it is in the code.
    await changes(opened).click();
    await rows(opened).filter({ hasText: "access" }).click();
    await line("access").filter({ hasText: /^✓ / }).waitFor();

    // What the chat plans next is nothing of the code yet.
    state.chat.show(planOf([of(handler, "modify")], { revision: 3 }));
    await line("handler").filter({ hasText: texts.engine.reviewState.modify }).waitFor();
    assert.equal(await studio.locator(done).isVisible(), false);
  });

  test("the graph is read again when the code is compared with the plan, and a knot that is written there is not drawn twice", async (t) => {
    const added = plannedKnot("audit", "new", "It writes who called.", [], "command");
    const opened = await open(t, { plan: planOf([added], { work: { ...work, directory: "/elsewhere" } }) });
    const { studio, state } = opened;
    await changes(opened).waitFor();
    const reads = state.graphCalls.length;

    state.definitions = [...definitions, definition(4, "command", "audit")];
    state.chat.show(planOf([added], { work: { ...work, directory: "/elsewhere" }, comparison: agreed, done: true }));
    await until(() => state.graphCalls.length === reads + 1);
    await studio.locator(done).waitFor();
    const audit = studio.locator(".node:not(.inactive) .node-name").filter({ hasText: /^audit$/ });
    await audit.first().waitFor();
    assert.equal(await audit.count(), 1);
    // It is the knot of the code: its declaration is there to be read.
    await audit.click();
    await studio.locator("#source-toggle").click();
    await studio.locator("#source-filename").filter({ hasText: "app.ts:4" }).waitFor();
  });

  test("a knot that is pressed in the panel says what changes in it, alone, and is opened on the graph", async (t) => {
    const opened = await open(t, { plan: changing() });
    const reasons = opened.studio.locator(".plan-knots p:visible");
    await changes(opened).click();
    const says = (...texts: string[]) =>
      until(async () => JSON.stringify(await reasons.allInnerTexts()) === JSON.stringify(texts));
    await rows(opened).filter({ hasText: "access" }).click();
    await says("It asks for a role.");
    await opened.studio
      .locator(".node.selected .node-name")
      .filter({ hasText: /^access$/ })
      .waitFor();
    await rows(opened).filter({ hasText: "audit" }).click();
    await opened.studio
      .locator(".node.selected .node-name")
      .filter({ hasText: /^audit$/ })
      .waitFor();
    await says("It writes who called.");

    // It stays open when the plan goes on, and is closed by pressing it again.
    opened.state.chat.show(changing({ revision: 2, title: "The next change" }));
    await opened.studio.locator("#plan-title").getByText("The next change").waitFor();
    await says("It writes who called.");
    await rows(opened).filter({ hasText: "audit" }).click();
    await says();
  });

  test("a page that no chat opened goes to the chat that used Studio last: its folder, its graph and its plan", async (t) => {
    const opened = await open(t, { plan: changing() });
    const { studio, state } = opened;
    const project = studio.locator("#project");
    const at = async () => [await project.locator("option:checked").innerText(), await project.inputValue()];
    await dock(opened).waitFor();
    assert.deepEqual(await at(), ["shop", directory]);
    assert.deepEqual(state.chat.calls[0], { directory: undefined, planId: undefined });
    const reads = state.graphCalls.length;

    // Another chat, which works in a worktree of the same project: the targets have the same IDs, and the code is not the same.
    const worktree = "/worktrees/shop/roles";
    state.definitions = [...definitions, definition(4, "expose", "health")];
    state.chat.turn({ directory: worktree, selection: { applicationId: "static:flow:app.ts" } });
    await dock(opened).waitFor({ state: "hidden" });
    await studio
      .locator(".node:not(.inactive) .node-name")
      .filter({ hasText: /^health$/ })
      .first()
      .waitFor();
    assert.deepEqual(await at(), ["roles", worktree]);
    assert.deepEqual(
      state.graphCalls.slice(reads).map(({ arguments: asked }) => asked),
      [{ directory: worktree, applicationId: "static:flow:app.ts" }],
    );
    assert.equal(await studio.locator(".node:is(.review-new, .review-modify, .review-remove)").count(), 0);

    state.chat.turn({ directory, plan: planOf([of(handler, "modify")], { id: "chat-3", title: "Another change" }) });
    await dock(opened).waitFor();
    assert.equal(await studio.locator("#plan-title").innerText(), "Another change");
    assert.deepEqual(await at(), ["shop", directory]);
  });

  test("the graph is read again with the knot that an entry led to open, and its code, in the Focused view and in the Normal one", async (t) => {
    const missing = "modify guard access: a change of the node";
    const different = {
      ...agreed,
      agreed: false,
      missing: [missing],
      places: { [missing]: { knot: of(access, "modify").identity! } },
    };
    const opened = await open(t, { plan: changing({ work, comparison: different }) });
    const { studio, state } = opened;
    const switched = studio.locator("#focus-view [aria-pressed=true]");
    const code = studio.locator("#source-code .source-line").first();
    const refresh = async () => {
      const reads = state.graphCalls.length;
      await studio.locator("#refresh").click();
      await until(() => state.graphCalls.length > reads);
      await studio.locator('#stage[aria-busy="false"]').waitFor();
      await sceneAtRest(studio);
    };
    const headline = () => studio.locator("#headline").innerText();

    await studio.locator(".plan-missing summary").click();
    for (const view of [texts.blueprint.focus.focused, texts.blueprint.focus.normal]) {
      await studio.locator("#focus-view button", { hasText: view }).click();
      await studio.locator(".plan-missing").getByRole("button", { name: missing }).click();
      await code.waitFor();
      await refresh();
      assert.deepEqual([await switched.innerText(), await headline(), await code.isVisible()], [view, "access", true]);
      // The code is still of that knot alone.
      await studio.locator("#back").click();
      await code.waitFor({ state: "detached" });
    }
  });

  test("a knot that the plan adds stays open when the graph is read again, and the view that the Focused one gives back too", async (t) => {
    const opened = await open(t);
    const { studio, state } = opened;
    await studio.locator("#graph-view").selectOption("flow");
    state.chat.show(changing());
    await changes(opened).click();
    await rows(opened).filter({ hasText: "audit" }).click();
    const headline = studio.locator("#headline");
    await headline.filter({ hasText: /^audit$/ }).waitFor();
    const reads = state.graphCalls.length;
    await studio.locator("#refresh").click();
    await until(() => state.graphCalls.length > reads);
    await studio.locator('#stage[aria-busy="false"]').waitFor();
    assert.equal(await headline.innerText(), "audit");
    await studio.locator("#plan-toggle").click();
    await headline.filter({ hasText: /^Flow/ }).waitFor();
    assert.equal(await studio.locator("#graph-view").inputValue(), "flow");
  });

  test("what has the focus in the panel, or in the results of the search, has it still when the plan and its progress go on", async (t) => {
    const many = Array.from({ length: 50 }, (_, at) => definition(20 + at, "command", `match${at}`));
    const opened = await open(t, { definitions: [...definitions, ...many], plan: changing({ work }) });
    const { studio, state } = opened;
    const focused = () => studio.locator("body").evaluate(() => document.activeElement?.textContent);
    const access = rows(opened).filter({ hasText: "access" });
    await changes(opened).click();
    await access.click();
    const row = await focused();
    assert.match(row!, /access/);
    state.chat.show(changing({ work, revision: 2, title: "The change goes on" }));
    await studio.locator("#plan-title", { hasText: "goes on" }).waitFor();
    assert.equal(await focused(), row);

    await studio.locator("#search-query").fill("match");
    await studio.locator(".search-more").click();
    const result = await focused();
    assert.match(result!, /^match/);
    state.chat.progress({ step: "code", knots: [null, "writing", null] });
    await studio.locator("#plan-status", { hasText: "access" }).waitFor();
    await sceneAtRest(studio);
    assert.equal(await focused(), result);
    assert.equal(await studio.locator("#search-results .search-item").count(), 50);
  });

  test("the code that is read stays where it is while the plan says how far it is", async (t) => {
    const long = { ...access, location: { ...access.location, source: `${"// a line\n".repeat(80)}` } };
    const opened = await open(t, { definitions: [endpoint, long, handler], plan: changing({ work }) });
    const { studio, state } = opened;
    await changes(opened).click();
    await rows(opened).filter({ hasText: "access" }).click();
    await studio.locator("#source-toggle").click();
    const pre = studio.locator("#source-pre");
    await studio.locator("#source-code .source-line").first().waitFor();
    await pre.evaluate((element) => {
      element.scrollTop = 200;
    });
    state.chat.progress({ step: "code", knots: [null, "writing", null] });
    await studio.locator("#plan-status", { hasText: "access" }).waitFor();
    assert.equal(await pre.evaluate((element) => element.scrollTop), 200);
  });

  test("a file has the lower half of a stage that what is said over it would fill", async (t) => {
    const outside = "helpers.ts:3";
    const throwing = Array.from({ length: 12 }, (_, at) =>
      declaring(definition(20 + at, "command", `command${at}`), { throws: [40] }),
    );
    const opened = await open(t, {
      definitions: [...definitions, ...throwing, definition(40, "error", "Denied")],
      plan: changing({
        work,
        comparison: { ...agreed, agreed: false, outside: [outside], places: { [outside]: { path: "helpers.ts" } } },
      }),
      height: 480,
    });
    const { studio } = opened;
    await normal(opened);
    await studio.locator(".plan-outside summary").click();
    await studio.locator(".plan-outside").getByRole("button", { name: outside }).click();
    await studio.locator("#file-view").waitFor();
    const { hud, view, stage } = await studio.locator("#stage").evaluate((element) => {
      const heightOf = (id: string) => document.getElementById(id)!.clientHeight;
      return { hud: heightOf("hud"), view: heightOf("file-view"), stage: element.clientHeight };
    });
    assert.ok(hud > stage / 2, `the HUD is ${hud}px of ${stage}px`);
    assert.ok(view > stage / 2 - 20, `the file is ${view}px of ${stage}px`);
  });

  test("on a narrow page the search, the settings and what is told of a step have room beside what is there", async (t) => {
    const flow = shownFlow("The call", [{ knot: of(endpoint, "modify").identity!, text: "It is called." }]);
    const { page, studio, state } = await open(t, { plan: changing() });
    await page.setViewportSize({ width: 420, height: 900 });
    const box = async (selector: string) => (await studio.locator(selector).boundingBox())!;
    const [search, overview] = [await box(".graph-search"), await box("#overview")];
    assert.ok(search.x + search.width <= overview.x, `${search.x + search.width} ${overview.x}`);

    await studio.locator("#settings-toggle").click();
    const [header, settings] = [await box("header.top"), await box("#settings")];
    assert.ok(settings.y >= header.y + header.height, `${settings.y} ${header.y + header.height}`);
    await studio.locator("#settings-close").click();

    state.chat.show(changing({ flow }));
    await studio.locator("#narration-step", { hasText: "0 / 1" }).waitFor();
    const lines = await studio.locator("#narration-step").evaluate((step) => {
      const range = document.createRange();
      range.selectNodeContents(step);
      return new Set([...range.getClientRects()].map(({ top }) => top)).size;
    });
    assert.equal(lines, 1);
  });

  test("the user has the page go to another folder: those of each project are together, and the targets are of the one that is picked", async (t) => {
    const opened = await open(t, { noChat: true });
    const { studio, state } = opened;
    const project = studio.locator("#project");
    await studio.locator("#notice").filter({ hasText: texts.studio.noProject }).waitFor();
    assert.equal(await project.isDisabled(), true);

    const [worktree, other] = ["/worktrees/roles", "/work/bakery"];
    state.chat.offer([[directory, worktree], [other]]);
    state.chat.turn({ directory });
    await studio.locator(".node:not(.inactive)").first().waitFor();
    const groups = await project
      .locator("optgroup")
      .evaluateAll((all) =>
        all.map((group) => [
          (group as HTMLOptGroupElement).label,
          ...[...group.children].map((option) => (option as HTMLOptionElement).value),
        ]),
      );
    assert.deepEqual(groups, [
      ["shop", directory, worktree],
      ["bakery", other],
    ]);

    await project.selectOption(other);
    await until(() => state.graphCalls.at(-1)?.arguments?.directory === other);
    assert.equal(await project.inputValue(), other);

    // One that cannot be opened is told, and the page is of the folder that it was.
    await studio.locator('#stage[aria-busy="false"]').waitFor();
    state.chat.offer([[directory], [other]]);
    await project.selectOption(worktree);
    await studio
      .locator("#notice.error")
      .filter({ hasText: `${worktree} is gone.` })
      .waitFor();
    assert.equal(await project.inputValue(), other);
  });

  test("a page that a chat opened is of the plan that the call was answered with, whatever another chat does in the same folder", async (t) => {
    const mine = { directory, planId: "chat-1" };
    // The plan has only begun: there is the graph of the folder, and nothing of the plan yet.
    const opened = await open(t, { opened: mine, noChat: true });
    const { studio, state } = opened;
    const title = studio.locator("#plan-title");
    await studio.locator(".node:not(.inactive)").first().waitFor();
    assert.deepEqual(state.chat.calls[0], mine);
    const asksTwice = async () => {
      const asked = state.chat.calls.length;
      await until(() => state.chat.calls.length >= asked + 2);
    };

    const another = planOf([of(handler, "modify")], { id: "chat-2", title: "Another change" });
    state.chat.show(another);
    await asksTwice();
    assert.equal(await dock(opened).isVisible(), false);

    state.chat.show(changing());
    await dock(opened).waitFor();
    assert.equal(await title.innerText(), "The change");
    state.chat.turn({ directory: "/work/bakery", selection, plan: { ...another, revision: 2 } });
    await asksTwice();
    assert.equal(await title.innerText(), "The change");
    assert.equal(await studio.locator("#project").inputValue(), directory);
  });

  test("a page of a plan goes to another folder when the user picks it, and is at its plan again in its own", async (t) => {
    const other = "/work/bakery";
    const opened = await open(t, { opened: { directory, planId: "chat-1" }, plan: changing() });
    const { studio, state } = opened;
    const project = studio.locator("#project");
    state.chat.offer([[directory], [other]]);
    // The projects are told with what changes.
    state.chat.show({ ...changing(), revision: 2 });
    await project.locator(`option[value="${other}"]`).waitFor({ state: "attached" });
    // Another chat was the last one in the folder of the page.
    state.chat.show(planOf([of(handler, "modify")], { id: "chat-2", title: "Another change" }));

    await project.selectOption(other);
    await until(() => state.graphCalls.at(-1)?.arguments?.directory === other);
    await dock(opened).waitFor({ state: "hidden" });
    assert.deepEqual([state.chat.calls.at(-1)?.directory, state.chat.calls.at(-1)?.planId], [other, undefined]);

    await project.selectOption(directory);
    await until(() => state.graphCalls.at(-1)?.arguments?.directory === directory);
    await dock(opened).waitFor();
    assert.equal(await studio.locator("#plan-title").innerText(), "The change");
  });

  test("a target that the user picks stays when the code is compared, and the page is at the plan again when the plan changes", async (t) => {
    const other = { id: "static:flow:other.ts", name: "other", kind: "flow" as const, file: "other.ts", line: 1 };
    const applications = [
      { id: "static:flow:app.ts", name: "flow", kind: "flow" as const, file: "app.ts", line: 1 },
      other,
    ];
    const { studio, state } = await open(t, { applications, plan: changing() });
    const target = studio.locator("#application");
    await studio.locator("#plan-dock").waitFor();
    await target.selectOption(other.id);
    await until(() => state.graphCalls.at(-1)?.arguments?.applicationId === other.id);
    await studio.locator('#stage[aria-busy="false"]').waitFor();

    const reads = state.graphCalls.length;
    state.chat.show({ ...changing(), work, comparison: agreed, revision: 2 });
    await until(() => state.graphCalls.length > reads);
    await studio.locator('#stage[aria-busy="false"]').waitFor();
    assert.equal(await target.inputValue(), other.id);

    state.chat.show({ ...changing(), work, comparison: agreed, revision: 3, title: "The change, again" });
    await until(async () => (await target.inputValue()) === "static:flow:app.ts");
  });

  test("the panel opens for the plan that a chat makes after one that is done, under the same ID", async (t) => {
    const opened = await open(t, { plan: planOf([of(access, "modify")], { work, comparison: agreed, done: true }) });
    await dock(opened).waitFor();
    await opened.studio.locator("#plan-toggle").click();
    await dock(opened).waitFor({ state: "hidden" });
    opened.state.chat.show(planOf([of(handler, "modify")], { title: "The next one", revision: 2 }));
    await dock(opened).waitFor();
    assert.equal(await opened.studio.locator("#plan-title").innerText(), "The next one");
  });

  test("a folder that the user picks while the graph of the one before is still read is the one that is shown", async (t) => {
    const [slow, other] = ["/work/slow", "/work/bakery"];
    const { studio, state } = await open(t, { noChat: true });
    const project = studio.locator("#project");
    state.chat.offer([[slow], [other]]);
    const gate = Promise.withResolvers<void>();
    state.gate = gate.promise;
    state.chat.turn({ directory: slow, selection, plan: changing() });
    await until(() => state.graphCalls.at(-1)?.arguments?.directory === slow);
    await project.selectOption(other);
    await until(() => state.graphCalls.at(-1)?.arguments?.directory === other);
    gate.resolve();
    await studio.locator(".node:not(.inactive)").first().waitFor();
    assert.equal(await project.inputValue(), other);
    assert.equal(await studio.locator("#plan-dock").isVisible(), false);
  });

  test("of two folders that the user picks one after the other the last is shown, whichever is answered first", async (t) => {
    const [first, last] = ["/work/bakery", "/work/garden"];
    const { studio, state } = await open(t, { plan: changing(), opened: { directory } });
    const project = studio.locator("#project");
    state.chat.offer([[directory], [first], [last]]);
    state.chat.show({ ...changing(), revision: 2 });
    await project.locator(`option[value="${first}"]`).waitFor({ state: "attached" });
    const gate = Promise.withResolvers<void>();
    const held = Promise.withResolvers<void>();
    state.chatGate = (asked) => {
      if (asked === first) {
        held.resolve();
        return gate.promise;
      }
      return undefined;
    };
    await project.selectOption(first);
    await held.promise;
    await project.selectOption(last);
    await until(() => state.graphCalls.at(-1)?.arguments?.directory === last);
    gate.resolve();
    // The page has the late answer before that of what it asks next.
    const asked = state.chat.calls.length;
    await until(() => state.chat.calls.length >= asked + 2);
    assert.equal(await project.inputValue(), last);
    assert.equal(state.graphCalls.at(-1)?.arguments?.directory, last);
  });

  test("until a chat has used Studio the page says how its project opens, and it opens by itself when one has", async (t) => {
    const opened = await open(t, { noChat: true });
    const { studio, state } = opened;
    await studio.locator("#notice").filter({ hasText: texts.studio.noProject }).waitFor();
    assert.equal(state.graphCalls.length, 0);
    assert.equal(await studio.locator("#refresh").isDisabled(), true);

    state.chat.turn({ directory });
    await studio.locator(".node:not(.inactive)").first().waitFor();
    assert.deepEqual(state.graphCalls[0]?.arguments, { directory });
    assert.equal(await studio.locator("#refresh").isDisabled(), false);
  });

  test("a folder that has not the graph that the plan of the chat was made on opens on what it has", async (t) => {
    const opened = await open(t);
    const selection = { applicationId: "static:flow:gone.ts" };
    opened.state.chat.turn({ directory: "/work/other", selection, plan: planOf([], { selection }) });
    await until(() => opened.state.graphCalls.at(-1)?.arguments?.directory === "/work/other");
    await until(async () => (await opened.studio.locator("#application").inputValue()) === "static:flow:app.ts");
    await opened.studio.locator('#stage[aria-busy="false"]').waitFor();
    assert.equal(await opened.studio.locator("#notice.error").count(), 0);
  });

  test("a graph that the page does not know is looked for in the folder again, and told when it is not there", async (t) => {
    const opened = await open(t);
    const selection = { applicationId: "static:flow:gone.ts" };
    opened.state.chat.turn({ directory, selection });
    await opened.studio.locator("#notice.error").filter({ hasText: texts.server.unknownApplication }).waitFor();
    assert.deepEqual(opened.state.graphCalls.at(-1)?.arguments, { directory, ...selection });
    assert.equal(await opened.studio.locator(".node:not(.inactive)").count(), 0);
  });

  test("a knot and a flow of a plan whose target is gone are told to be gone, and no graph is read for them", async (t) => {
    const gone = { applicationId: "static:flow:gone.ts" };
    const flow = shownFlow("The call", [{ knot: of(endpoint, "modify").identity!, text: "It is called." }]);
    const opened = await open(t, { plan: changing({ selection: gone, flow }) });
    const { studio, state } = opened;
    const told = studio.locator("#notice.error").filter({ hasText: texts.attachments.gone });
    await studio.locator(".node:not(.inactive)").filter({ hasText: "endpoint" }).waitFor();
    const calls = state.graphCalls.length;
    await changes(opened).click();
    await rows(opened).filter({ hasText: "access" }).click();
    await told.waitFor();
    assert.equal(await studio.locator(".node.reviewed").count(), 0, "the plan is not drawn on another graph");
    assert.equal(await studio.locator(".node.selected").count(), 0);
    await studio.getByRole("button", { name: texts.planPanel.shows.flow }).click();
    await told.waitFor();
    assert.equal(await studio.locator("#narration").isHidden(), true);
    assert.equal(state.graphCalls.length, calls);
  });

  test("Refresh after a folder could not be read reads the graph that its plan is of, and not another", async (t) => {
    const applications = ["first", "second"].map((name) => ({
      id: `static:flow:${name}.ts`,
      name,
      kind: "flow" as const,
      file: `${name}.ts`,
      line: 1,
    }));
    const { studio, state } = await open(t, { applications });
    const second = { applicationId: applications[1]!.id };
    state.graphFailure = "The workspace is broken.";
    state.chat.turn({ directory: "/work/other", selection: second, plan: changing({ selection: second }) });
    await studio.locator("#notice.error").filter({ hasText: state.graphFailure }).waitFor();
    state.graphFailure = undefined;
    await studio.locator("#refresh").click();
    await studio.locator(".node.reviewed").first().waitFor();
    assert.deepEqual(state.graphCalls.at(-1)?.arguments, { directory: "/work/other", ...second });
    assert.equal(await studio.locator("#application").inputValue(), second.applicationId);
  });

  test("a flow is told when its graph is here, also when the user has the workspace read again meanwhile", async (t) => {
    const { studio, state } = await open(t);
    const held = Promise.withResolvers<void>();
    t.after(() => held.resolve());
    state.gate = held.promise;
    const flow = shownFlow("The call", [{ knot: of(endpoint, "modify").identity!, text: "It is called." }]);
    await studio.locator("#refresh").click();
    await studio.locator('#stage[aria-busy="true"]').waitFor();
    state.chat.show(planOf([], { flow }));
    await studio.locator("#plan-dock:not([hidden])").waitFor();
    await studio.locator("#refresh").click();
    await until(() => state.graphCalls.at(-1)?.arguments?.restart === true);
    held.resolve();
    await studio.locator('#stage[aria-busy="false"]').waitFor();
    await studio.locator("#narration-title").getByText(flow.title).waitFor();
  });

  test("a knot of the plan is opened on the older graph when the workspace cannot be read any more", async (t) => {
    const opened = await open(t, { plan: changing() });
    const { studio, state } = opened;
    state.graphFailure = "The workspace is broken.";
    await studio.locator("#refresh").click();
    await studio.locator("#notice.error").waitFor();
    await changes(opened).click();
    await rows(opened).filter({ hasText: "access" }).click();
    await studio
      .locator(".node.selected .node-name")
      .filter({ hasText: /^access$/ })
      .waitFor();
    assert.match(await studio.locator("#notice.error").innerText(), /The workspace is broken/);
  });

  test("the line says that the graph is an older one until it is read, whatever else it says meanwhile", async (t) => {
    const { studio, state } = await open(t);
    const failure = "The workspace is broken.";
    const notice = studio.locator("#notice.error");
    const older = notice.filter({ hasText: `${failure}${texts.studio.previousGraph}` });
    state.graphFailure = failure;
    await studio.locator("#refresh").click();
    await older.waitFor();
    state.chatFailure = "the store is broken";
    await notice.filter({ hasText: state.chatFailure }).waitFor();
    state.chatFailure = undefined;
    await older.waitFor();
    state.graphFailure = undefined;
    await studio.locator("#refresh").click();
    await notice.waitFor({ state: "detached" });
  });

  test("what the chat shows cannot be read: the page says why while the graph stays, and says nothing when it can again", async (t) => {
    const opened = await open(t);
    const { studio, state } = opened;
    state.chatFailure = "the store is broken";
    const notice = studio.locator("#notice.error").filter({ hasText: "the store is broken" });
    await notice.waitFor();
    assert.ok((await studio.locator(".node:not(.inactive)").count()) > 0);
    state.chatFailure = undefined;
    await notice.waitFor({ state: "hidden" });
  });

  test("the panel is opened and closed in the header while the chat has a plan, and not before", async (t) => {
    const opened = await open(t);
    const toggle = opened.studio.locator("#plan-toggle");
    assert.equal(await toggle.isHidden(), true);
    assert.equal(await dock(opened).isHidden(), true);

    opened.state.chat.show(planOf([of(access, "modify")]));
    await dock(opened).waitFor();
    assert.equal(await toggle.getAttribute("aria-expanded"), "true");
    await toggle.click();
    await dock(opened).waitFor({ state: "hidden" });
    assert.equal(await toggle.getAttribute("aria-expanded"), "false");
    await toggle.click();
    await dock(opened).waitFor();
  });

  test("a composition says that a knot inside it changes, at any depth, and one whose knots stay is not marked", async (t) => {
    const [changes, gone, stays] = ["changes", "gone", "stays"].map((name, i) => definition(i + 1, "expose", name)) as [
      Definition,
      Definition,
      Definition,
    ];
    const opened = await open(t, {
      definitions: [
        changes,
        gone,
        stays,
        composition(4, "inner", "expose", [1]),
        composition(5, "outer", "expose", [4, 2]),
        composition(6, "untouched", "expose", [3]),
      ],
      plan: planOf([of(changes, "modify"), of(gone, "remove")]),
    });
    const { studio } = opened;
    await dock(opened).waitFor();
    await normal(opened);
    const front = (name: string) => studio.locator(`.node:not(.inactive):has(.node-name:text-is("${name}"))`);
    const state = (name: string) => front(name).locator(".review-state");
    const isModified = (name: string) => front(name).evaluate((el) => el.classList.contains("review-modify"));

    assert.equal(await state("outer").innerText(), "! Modified inside");
    assert.equal(await state("outer").getAttribute("title"), "Changes inside: changes, gone");
    assert.equal(await isModified("outer"), true);
    assert.equal(await state("untouched").count(), 0);
    assert.equal(await isModified("untouched"), false);

    // It is filtered as what is modified is.
    await studio.locator("#review-visibility").selectOption("hide");
    await front("untouched").waitFor({ state: "hidden" });
    assert.equal(await front("outer").count(), 1);
    await studio.locator("#review-visibility").selectOption("all");

    // Open, the composition inside it says the same of what it holds.
    await front("outer").click();
    await front("inner").waitFor();
    await sceneAtRest(studio);
    assert.equal(await state("inner").innerText(), "! Modified inside");
    assert.equal(await state("gone").innerText(), "− Removed");

    await studio.locator("#plan-toggle").click();
    await dock(opened).waitFor({ state: "hidden" });
    await sceneAtRest(studio);
    assert.equal(await studio.locator(".node.review-modify").count(), 0);
  });

  test("a knot that gets another name says it under its own, and one whose name is all that changes is marked as renamed", async (t) => {
    const renames = [
      { ...of(access, "modify"), status: "rename" as const, renamed: "canCall" },
      { ...of(handler, "modify"), renamed: "answer" },
    ];
    const opened = await open(t, { plan: planOf(renames) });
    const { studio } = opened;
    await dock(opened).waitFor();
    await sceneAtRest(studio);
    assert.deepEqual(await studio.locator(".plan-knots h3").allTextContents(), ["Modified 1", "Renamed 1"]);

    const said = (status: string) =>
      studio.locator(`.node.review-${status}:not(.inactive)`).evaluate((el: HTMLElement) => {
        const [name, renamed] = el.querySelectorAll<HTMLElement>(".node-name");
        const colour = (of: Element) => getComputedStyle(of).color;
        return {
          name: name!.textContent,
          renamed: renamed!.textContent,
          state: el.querySelector(".review-state")!.textContent,
          sameColour: colour(name!) === colour(renamed!),
          height: el.offsetHeight - parseFloat(el.style.getPropertyValue("--knot-height")),
        };
      });
    const only = await said("rename");
    assert.deepEqual(only, {
      name: "access",
      renamed: "→\u00a0canCall",
      state: "→ Renamed",
      sameColour: true,
      height: 0,
    });
    const more = await said("modify");
    assert.deepEqual(more, {
      name: "handler",
      renamed: "→\u00a0answer",
      state: "! Modified",
      sameColour: false,
      height: 0,
    });

    // Without the plan each has the name of the code alone, and its filter hides what is renamed.
    await normal(opened);
    await studio.getByRole("switch", { name: "Renamed" }).uncheck();
    await studio.locator(".node.review-rename:not(.inactive)").waitFor({ state: "detached" });
    await studio.locator("#plan-toggle").click();
    await dock(opened).waitFor({ state: "hidden" });
    await sceneAtRest(studio);
    assert.equal(await studio.locator(".node-renamed").count(), 0);
  });

  test("a renamed knot is one line in the panel with its new name, however long, and says the one that it had when it is opened", async (t) => {
    const long = "findRolesWithInheritedPermissionsByIdentifiersReader";
    const renames = [
      { ...of(access, "modify"), status: "rename" as const, renamed: long },
      { ...of(handler, "modify"), status: "rename" as const, renamed: "answer" },
    ];
    const opened = await open(t, { plan: planOf(renames) });
    const row = rows(opened).filter({ hasText: long });
    await changes(opened).click();
    assert.deepEqual(await rows(opened).allInnerTexts(), [long, "answer"]);
    const heights = await rows(opened).evaluateAll((all) => all.map((one) => (one as HTMLElement).offsetHeight));
    assert.equal(heights[0], heights[1]);

    await row.click();
    await opened.studio.locator(".plan-renames:visible").waitFor();
    assert.equal(
      await opened.studio.locator(".plan-renames:visible").innerText(),
      texts.planPanel.renames("access", long),
    );
  });

  test("a renamed knot that the code has by its new name still says both names", async (t) => {
    const was = { ...definition(3, "command", "before") };
    const opened = await open(t, {
      plan: planOf([{ ...of(was, "modify"), status: "rename", renamed: "handler" }], { work }),
    });
    const node = opened.studio.locator(".node.review-rename:not(.inactive)");
    await node.waitFor();
    assert.deepEqual(await node.locator(".node-name").allTextContents(), ["before", "→\u00a0handler"]);
  });

  test("what a knot shows whole under the pointer is over the knots below it, also of one that a plan leaves as it is", async (t) => {
    const output = `Stream[${"ActivityOfTheOrganization".repeat(16)}]`;
    const endpoints = Array.from({ length: 4 }, (_, i) => ({
      ...definition(i + 1, "expose", `endpoint${i}`),
      sections: [{ name: "output", entries: [{ name: "output", value: output }] }],
    }));
    const opened = await open(t, { definitions: endpoints, plan: planOf([of(endpoints[0]!, "modify")]) });
    await normal(opened);
    await opened.studio.locator("#graph-view").selectOption("flow");
    await sceneAtRest(opened.studio);
    const named = (name: string) => opened.studio.locator(".node:not(.inactive)").filter({ hasText: name });
    const knot = named("endpoint1");
    const below = (await named("endpoint3").locator(".node-output").boundingBox())!;
    await knot.locator(".node-name").hover();
    assert.equal(await knot.evaluate((element) => element.classList.contains("reviewed")), false);
    const whole = (await knot.locator(".node-output").boundingBox())!;
    assert.ok(whole.y + whole.height > below.y + below.height, "it reaches over the knot below it");
    await opened.page.mouse.move(below.x + below.width / 2, below.y + below.height / 2);
    assert.equal(await knot.evaluate((element) => element.matches(":hover")), true);
  });

  test("the scene is at once where it goes when the user asks for less motion while the page is open", async (t) => {
    const { page, studio } = await open(t, { motion: true });
    await sceneAtRest(studio);
    await page.emulateMedia({ reducedMotion: "reduce" });
    const moving = await studio.locator("#graph-view").evaluate((view: HTMLSelectElement) => {
      view.value = "flow";
      view.dispatchEvent(new Event("change"));
      return document.getElementById("nodes")!.classList.contains("moving");
    });
    assert.equal(moving, false);
  });

  test("a removed knot keeps its mark, and its filter hides it", async (t) => {
    const opened = await open(t, { definitions: [access, handler], plan: planOf([of(access, "remove")]) });
    const { studio } = opened;
    await dock(opened).waitFor();
    await normal(opened);
    const removed = studio.locator(".node.review-remove .node-name").filter({ hasText: /^access$/ });
    await removed.waitFor();
    assert.match(await removed.evaluate((el) => getComputedStyle(el).textDecorationLine), /line-through/);
    await studio.getByRole("switch", { name: "Removed" }).uncheck();
    await removed.waitFor({ state: "hidden" });
    await studio.getByRole("switch", { name: "Removed" }).check();
    await removed.waitFor();
  });

  test("hiding the Modified or the Removed leaves the scene as it is, with the declaration of a knot open", async (t) => {
    const opened = await open(t, { definitions: [access, handler], plan: planOf([of(access, "modify")]) });
    const { studio } = opened;
    await dock(opened).waitFor();
    await normal(opened);
    await studio.locator(".node.review-modify:not(.inactive)").filter({ hasText: "access" }).first().click();
    await studio.locator("#source-toggle").click();
    await studio.locator("#source-preview:not([hidden])").waitFor();
    await sceneAtRest(studio);
    const world = () => studio.locator("#canvas").evaluate((canvas) => canvas.dataset.world);
    const first = await world();
    const { front } = JSON.parse(first!) as { front: { reserve: number } };
    assert.ok(front.reserve > 0, "the preview has room of its own beside the scene");
    for (const name of ["Modified", "Removed"]) {
      await studio.getByRole("switch", { name }).uncheck();
      await sceneAtRest(studio);
      assert.equal(await world(), first, name);
      assert.equal(await studio.locator("#source-preview").isHidden(), false);
    }
  });

  test("after a wheel zoom on a focused frame of 13 knots, a filter leaves the camera where it is", async (t) => {
    const routes = Array.from({ length: 13 }, (_, i) =>
      definition(i + 1, "expose", `route${String(i).padStart(2, "0")}`),
    );
    const opened = await open(t, { definitions: routes, plan: planOf([of(routes[0]!, "modify")]) });
    const { page, studio } = opened;
    await dock(opened).waitFor();
    await normal(opened);
    const canvas = studio.locator("#canvas");
    const frame = await canvas.evaluate(
      (element) => (JSON.parse(element.dataset.frames || "[]") as { x: number; y: number; w: number }[])[0],
    );
    assert.ok(frame, "the frame of the 13 knots is drawn");
    // The head of the frame is pressed, which focuses it.
    const box = (await canvas.boundingBox())!;
    await page.mouse.click(box.x + frame.x + frame.w / 2, box.y + frame.y + 6);
    await studio.locator(".frame-pager.focused").waitFor();
    await sceneAtRest(studio);
    const zoom = () => studio.locator("#zoom").textContent();
    const focused = await zoom();
    await studio.locator("#stage").dispatchEvent("wheel", { deltaY: -300, cancelable: true, bubbles: true });
    await sceneAtRest(studio);
    const wheeled = await zoom();
    assert.notEqual(wheeled, focused);

    const world = () => canvas.evaluate((element) => element.dataset.world);
    const first = await world();
    for (const visibility of ["blur", "hide", "all"]) {
      await studio.locator("#review-visibility").selectOption(visibility);
      await sceneAtRest(studio);
      assert.equal(await zoom(), wheeled, visibility);
      assert.equal(await world(), first, visibility);
    }
    await studio.locator("#review-status-filters").getByRole("switch", { name: "Unchanged" }).uncheck();
    await sceneAtRest(studio);
    assert.equal(await zoom(), wheeled, "Unchanged");
  });

  test("a declaration that is several knots is marked on all of them, and what is said of it is one line in the row of its kind", async (t) => {
    // Two kinds of one declaration, which is one subject.
    const twin = { ...access, id: 9 };
    const why = "It asks for a role that the caller has in the organization that it calls for.";
    const opened = await open(t, {
      definitions: [access, twin],
      plan: planOf([of(access, "modify", why)]),
    });
    const { studio } = opened;
    await dock(opened).waitFor();
    await normal(opened);
    const marked = studio.locator(".node.review-modify:not(.inactive)").filter({ hasText: "access" });
    await until(async () => (await marked.count()) === 2);
    await changes(opened).click();
    await rows(opened).filter({ hasText: "access" }).click();
    await studio.locator(".node.selected").first().waitFor();
    assert.equal(await studio.locator(".node.selected").count(), 1);
    // The layout is measured, and not the screen, which the camera scales.
    const line = await studio
      .locator(".node.selected .node-type > .review-state")
      .first()
      .evaluate((state) => ({
        title: state.getAttribute("title"),
        height: (state as HTMLElement).offsetHeight,
        row: parseFloat(getComputedStyle(state.parentElement!).lineHeight),
        overflows: state.scrollWidth > state.clientWidth,
        cut: getComputedStyle(state).textOverflow,
      }));
    assert.deepEqual(line, { title: why, height: line.row, row: line.row, overflows: true, cut: "ellipsis" });
  });

  test("the full screen is asked for only when the user presses its button, and in a mode that the host lists", async (t) => {
    const both = { availableDisplayModes: ["inline", "fullscreen"] as ("inline" | "fullscreen")[] };
    const offered = await open(t, { context: both });
    const button = offered.studio.locator("#fullscreen");
    // Nothing asks for it on load. The page then has it: the button gives it back, and takes it again.
    assert.deepEqual(offered.state.modes, []);
    for (const count of [1, 2, 3]) {
      await button.click();
      await until(() => offered.state.modes.length === count);
    }
    assert.deepEqual(offered.state.modes, ["fullscreen", "inline", "fullscreen"]);

    // The host stops listing the full screen, and the button goes; it lists it again while the page has it, and it is given back.
    await offered.page.evaluate(() => changeHostContext({ displayMode: "inline", availableDisplayModes: ["inline"] }));
    await button.waitFor({ state: "hidden" });
    await offered.page.evaluate(() =>
      changeHostContext({ displayMode: "fullscreen", availableDisplayModes: ["inline", "fullscreen"] }),
    );
    await button.click();
    await until(() => offered.state.modes.length === 4);
    assert.equal(offered.state.modes.at(-1), "inline");

    for (const context of [
      { availableDisplayModes: ["inline"] as "inline"[] },
      { displayMode: "fullscreen" as const, availableDisplayModes: ["fullscreen"] as "fullscreen"[] },
      {},
    ]) {
      const { studio, state } = await open(t, { context });
      assert.equal(await studio.locator("#fullscreen").isHidden(), true);
      assert.deepEqual(state.modes, []);
    }
  });

  test("the page opens a link only when the host declares that it opens them, and shows no link otherwise", async (t) => {
    const declaration = async ({ studio }: Opened) => {
      await studio.locator(".node:not(.inactive)").filter({ hasText: "endpoint" }).first().click();
      await studio.locator("#source-toggle").click();
      const name = studio.locator("#source-filename");
      await name.filter({ hasText: "app.ts:5" }).waitFor();
      return name;
    };
    const declared = await open(t);
    const name = await declaration(declared);
    assert.equal(await name.getAttribute("title"), endpoint.location.uri);
    await name.click();
    await until(() => declared.state.links.length === 1);
    assert.deepEqual(declared.state.links, [endpoint.location.uri]);
    // A host that cannot open it says why, and the page says what the host said.
    declared.state.linkFailure = "the editor is closed";
    await name.click();
    await declared.studio.locator("#notice.error").filter({ hasText: "the editor is closed" }).waitFor();

    const without = await open(t, { exactly: { message: { text: {} }, serverTools: {} } });
    const bare = await declaration(without);
    assert.equal(await bare.getAttribute("title"), "app.ts");
    await bare.click();
    await sleep(300);
    assert.deepEqual(without.state.links, []);
  });

  test("a link that is pressed while the workspace is read again is not opened, and the page says why", async (t) => {
    const { studio, state } = await open(t);
    await studio.locator(".node:not(.inactive)").filter({ hasText: "endpoint" }).first().click();
    await studio.locator("#source-toggle").click();
    const gate = Promise.withResolvers<void>();
    state.gate = gate.promise;
    await studio.locator("#refresh").click();
    await studio.locator('#stage[aria-busy="true"]').waitFor();
    await studio.locator("#source-filename").click();
    await studio.locator("#notice.error").filter({ hasText: texts.studio.notReady }).waitFor();
    assert.deepEqual(state.links, []);
    gate.resolve();
  });

  test("the code of a declaration has its comments, and what only looks like one is code", async (t) => {
    const source = "while (left--) { visit(next); } // the rest\r\nreturn left;\r\n";
    const { studio } = await open(t, { definitions: [{ ...endpoint, location: { ...endpoint.location, source } }] });
    await studio.locator(".node:not(.inactive)").filter({ hasText: "endpoint" }).first().click();
    await studio.locator("#source-toggle").click();
    const lines = studio.locator("#source-code .source-line-text");
    await lines.first().waitFor();
    assert.deepEqual(await lines.evaluateAll((all) => all.map((line) => line.textContent)), [
      "while (left--) { visit(next); } // the rest",
      "return left;",
    ]);
    assert.deepEqual(await studio.locator("#source-code .source-comment").allTextContents(), ["// the rest"]);
  });

  test("without the tools of the server the page reads nothing, and says so", async (t) => {
    const { studio, state } = await open(t, { exactly: { message: { text: {} }, openLinks: {} } });
    await studio.locator("#notice.error").filter({ hasText: texts.problems.noServerTools }).waitFor();
    for (const control of ["#application", "#refresh", "#plan-toggle"]) {
      assert.equal(await studio.locator(control).isDisabled(), true, control);
    }
    assert.deepEqual([state.graphCalls, state.chat.calls], [[], []]);
  });
});
