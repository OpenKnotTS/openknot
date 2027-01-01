import { texts } from "../src/texts/index.ts";
import { definition, openPage } from "./fixtures/blueprint-page.ts";
import { planOf, plannedKnot } from "./fixtures/chat.ts";
import type { ContainerGraph } from "./fixtures/containers.ts";
import { skip, startBrowser } from "./fixtures/host-page.ts";
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";

describe("Containers filter", { skip }, () => {
  let started: Awaited<ReturnType<typeof startBrowser>>;
  before(async () => {
    started = await startBrowser();
  });
  after(() => started?.browser.close());

  const flow = "static:flow:app.ts";
  /** The plan of a chat on a container of the Flow. */
  const planIn = (container: string) => planOf([plannedKnot("own")], { selection: { applicationId: flow, container } });

  test("chooses a container locally, retains it on refresh, and falls back when removed", async (t) => {
    const node = definition(1, "expose", "endpoint");
    const containers: ContainerGraph[] = ["one", "two"].map((name, index) => ({
      id: name,
      name,
      file: "app.ts",
      line: 1,
      launch: { file: "app.ts", anchor: "main", name },
      ...(index ? { ambiguous: true as const } : {}),
      graph: { definitions: index ? [] : [node], problems: [] },
    }));
    const { studio, state } = await openPage(started, t, { definitions: [node], containers });
    assert.deepEqual(await studio.locator("#containers option").allTextContents(), ["All", "one", "two (ambiguous)"]);
    const calls = state.graphCalls.length;
    await studio.locator("#containers").selectOption("two");
    assert.equal(state.graphCalls.length, calls);
    await studio.locator("#refresh").click();
    await studio.locator('#stage[aria-busy="false"]').waitFor();
    assert.equal(await studio.locator("#containers").inputValue(), "two");
    state.containers = containers.slice(0, 1);
    await studio.locator("#refresh").click();
    await studio.locator('#stage[aria-busy="false"]').waitFor();
    assert.equal(await studio.locator("#containers").inputValue(), "");
  });

  test("Refresh is there while the workspace is read, and then has it read again from the start", async (t) => {
    const { studio, state } = await openPage(started, t, { definitions: [definition(1, "expose", "endpoint")] });
    const refresh = studio.locator("#refresh");
    const idle = studio.locator(`#refresh[title="${texts.studio.readAgain}"]`);
    await idle.waitFor();
    await refresh.click();
    await studio.locator('#stage[aria-busy="false"]').waitFor();
    assert.equal(state.graphCalls.at(-1)?.arguments?.restart, undefined);

    await idle.waitFor();
    const held = Promise.withResolvers<void>();
    state.gate = held.promise;
    await refresh.click();
    await studio.locator('#stage[aria-busy="true"]').waitFor();
    assert.equal(await refresh.isEnabled(), true);
    assert.equal(await refresh.getAttribute("title"), texts.studio.restartRead);
    const calls = state.graphCalls.length;
    await refresh.click();
    // The read that does not end is given up, and the next one asks for the workspace from the start.
    await state.cancellation("studio_graph");
    for (let tries = 0; state.graphCalls.length === calls; tries++) {
      assert.ok(tries < 100, "the page reads again");
      await sleep(50);
    }
    assert.equal(state.graphCalls.at(-1)?.arguments?.restart, true);
    state.gate = undefined;
    held.resolve();
    await studio.locator('#stage[aria-busy="false"]').waitFor();
    await idle.waitFor();

    // A read that failed is over: the next Refresh reads again, and stops nothing.
    state.graphFailure = "The graph is broken.";
    await refresh.click();
    await studio.locator("#notice.error:not([hidden])").waitFor();
    await idle.waitFor();
    state.graphFailure = undefined;
    await refresh.click();
    await studio.locator("#notice").waitFor({ state: "hidden" });
    assert.equal(state.graphCalls.at(-1)?.arguments?.restart, undefined);
  });

  test("two container choices draw locally without a graph call", async (t) => {
    const nodes = [definition(1, "guard", "firstGuard"), definition(2, "guard", "secondGuard")];
    const containers: ContainerGraph[] = nodes.map((node, index) => ({
      id: String(index),
      name: String(index),
      file: "app.ts",
      line: 1,
      launch: { file: "app.ts", anchor: "main", name: String(index) },
      graph: { definitions: [node], problems: [] },
    }));
    const { studio, state } = await openPage(started, t, { definitions: nodes, containers });
    const calls = state.graphCalls.length;
    await studio.locator("#containers").selectOption("0");
    await studio.locator("#containers").selectOption("1");
    await studio.locator(".node-name").getByText("secondGuard", { exact: true }).waitFor();
    assert.equal(state.graphCalls.length, calls);
  });

  test("hides the filter for Behavior", async (t) => {
    const { studio } = await openPage(started, t, {
      definitions: [],
      applications: [{ id: "behavior", name: "behavior", kind: "behavior", file: "app.ts", line: 1 }],
    });
    assert.equal(await studio.locator("#containers-control").isVisible(), false);
  });

  test("hides the container picker when a Flow has no containers", async (t) => {
    const { studio } = await openPage(started, t, { definitions: [] });
    await studio.locator("#containers-control").waitFor({ state: "hidden" });
    assert.equal(await studio.locator("#containers").isDisabled(), true);
    assert.deepEqual(await studio.locator("#containers option").allTextContents(), ["All"]);
  });

  test("switching Flows resets the container to All", async (t) => {
    const container: ContainerGraph = {
      id: "one",
      name: "one",
      file: "app.ts",
      line: 1,
      launch: { file: "app.ts", anchor: "main", name: "one" },
      graph: { definitions: [], problems: [] },
    };
    const { studio } = await openPage(started, t, {
      definitions: [],
      containers: [container],
      applications: [
        { id: "first", name: "first", kind: "flow", file: "app.ts", line: 1 },
        { id: "second", name: "second", kind: "flow", file: "app.ts", line: 2 },
      ],
    });
    await studio.locator("#containers").selectOption("one");
    await studio.locator("#application").selectOption("second");
    await studio.locator('#stage[aria-busy="false"]').waitFor();
    assert.equal(await studio.locator("#containers").inputValue(), "");
  });

  test("draws the selected container's plugs", async (t) => {
    const plug = definition(2, "plug", "adapter");
    const containers: ContainerGraph[] = [
      {
        id: "one",
        name: "one",
        file: "app.ts",
        line: 1,
        launch: { file: "app.ts", anchor: "main", name: "one" },
        graph: { definitions: [plug], problems: [] },
      },
      {
        id: "two",
        name: "two",
        file: "app.ts",
        line: 1,
        launch: { file: "app.ts", anchor: "main", name: "two" },
        graph: { definitions: [], problems: [] },
      },
    ];
    const { studio } = await openPage(started, t, { definitions: [plug], containers });
    await studio.locator("#graph-view").selectOption("infrastructure");
    await studio.locator("#containers").selectOption("one");
    await studio.locator(".node-name").getByText("adapter", { exact: true }).waitFor();
    await studio.locator("#containers").selectOption("two");
    await studio.locator(".node-name").getByText("adapter", { exact: true }).waitFor({ state: "detached" });
  });

  test("a failed Flow read discards the old graph and returning reads it again", async (t) => {
    const container: ContainerGraph = {
      id: "one",
      name: "one",
      file: "app.ts",
      line: 1,
      launch: { file: "app.ts", anchor: "main", name: "one" },
      graph: { definitions: [], problems: [] },
    };
    const { studio, state } = await openPage(started, t, {
      definitions: [definition(1, "guard", "access")],
      containers: [container],
      applications: [
        { id: "first", name: "first", kind: "flow", file: "app.ts", line: 1 },
        { id: "second", name: "second", kind: "flow", file: "app.ts", line: 2 },
      ],
    });
    const gate = Promise.withResolvers<void>();
    t.after(() => gate.resolve());
    state.gate = gate.promise;
    state.graphFailure = "Graph read failed";
    await studio.locator("#application").selectOption("second");
    await studio.locator('#stage[aria-busy="true"]').waitFor();
    assert.equal(await studio.locator("#containers").isDisabled(), true);
    gate.resolve();
    await studio.locator('#stage[aria-busy="false"]').waitFor();
    assert.equal(await studio.locator("#containers").isDisabled(), true);
    assert.match(await studio.locator("#notice").innerText(), /Graph read failed/);
    const count = state.graphCalls.length;
    state.gate = undefined;
    state.graphFailure = undefined;
    await studio.locator("#application").selectOption("first");
    await studio.locator('#stage[aria-busy="false"]').waitFor();
    assert.equal(state.graphCalls.length, count + 1);
    await studio.locator(".node-name").getByText("access", { exact: true }).waitFor();
  });

  test("a stale Flow read cannot replace the graph after switching away and back", async (t) => {
    const { studio, state } = await openPage(started, t, {
      definitions: [definition(1, "guard", "access")],
      applications: [
        { id: "first", name: "first", kind: "flow", file: "app.ts", line: 1 },
        { id: "second", name: "second", kind: "flow", file: "app.ts", line: 2 },
      ],
    });
    const gate = Promise.withResolvers<void>();
    t.after(() => gate.resolve());
    state.gate = gate.promise;
    await studio.locator("#application").selectOption("second");
    await studio.locator('#stage[aria-busy="true"]').waitFor();
    state.gate = undefined;
    await studio.locator("#application").selectOption("first");
    await studio.locator('#stage[aria-busy="false"]').waitFor();
    gate.resolve();
    assert.equal(await studio.locator("#application").inputValue(), "first");
    await studio.locator(".node-name").getByText("access", { exact: true }).waitFor();
  });

  test("a container chosen during Refresh is the one that is drawn", async (t) => {
    const node = definition(1, "guard", "access");
    const other = definition(2, "guard", "other");
    const containers: ContainerGraph[] = ["one", "two"].map((name) => ({
      id: name,
      name,
      file: "app.ts",
      line: 1,
      launch: { file: "app.ts", anchor: "main", name },
      graph: { definitions: [name === "one" ? other : node], problems: [] },
    }));
    const { studio, state } = await openPage(started, t, { definitions: [node, other], containers });
    await studio.locator("#containers").selectOption("one");
    const gate = Promise.withResolvers<void>();
    t.after(() => gate.resolve());
    state.gate = gate.promise;
    await studio.locator("#refresh").click();
    await studio.locator('#stage[aria-busy="true"]').waitFor();
    await studio.locator("#containers").selectOption("two");
    // The Refresh is not given up for the choice: the choice is drawn from the graph that the Refresh brings.
    await studio.locator('#stage[aria-busy="true"]').waitFor();
    gate.resolve();
    await studio.locator('#stage[aria-busy="false"]').waitFor();
    assert.equal(await studio.locator("#containers").inputValue(), "two");
    await studio.locator(".node:not(.inactive)").filter({ hasText: "access" }).waitFor();
  });

  /** Containers of one guard each, named for it, so that the drawing says which of them it is. */
  const guarded = (...names: string[]): ContainerGraph[] =>
    names.map((name, index) => ({
      id: name,
      name,
      file: "app.ts",
      line: 1,
      launch: { file: "app.ts", anchor: "main", name },
      graph: { definitions: [definition(index + 1, "guard", `${name}Guard`)], problems: [] },
    }));

  /** The containers with a name that is not their ID, which is what a list tells people. */
  const named = (containers: ContainerGraph[]) =>
    containers.map((container) => ({ ...container, name: `${container.id} container` }));

  test("a container chosen while Refresh is read is drawn from the graph that the Refresh brings", async (t) => {
    const { studio, state } = await openPage(started, t, { definitions: [], containers: guarded("one", "two") });
    const reads = state.graphCalls.length;
    const gate = Promise.withResolvers<void>();
    t.after(() => gate.resolve());
    state.gate = gate.promise;
    await studio.locator("#refresh").click();
    await studio.locator('#stage[aria-busy="true"]').waitFor();
    await studio.locator("#containers").selectOption("two");
    assert.equal(state.containerCalls.length, 0);
    state.containers = guarded("one", "two", "three").map((container) => ({
      ...container,
      graph: { definitions: [definition(1, "guard", `${container.id}Refreshed`)], problems: [] },
    }));
    gate.resolve();
    await studio.locator(".node-name").getByText("twoRefreshed", { exact: true }).waitFor();
    assert.equal(state.graphCalls.length, reads + 1);
    assert.equal(await studio.locator("#containers").inputValue(), "two");
    assert.deepEqual(await studio.locator("#containers option").allTextContents(), ["All", "one", "two", "three"]);
  });

  test("a plan of what is shown reads nothing", async (t) => {
    const { studio, state } = await openPage(started, t, { definitions: [], containers: guarded("one") });
    await studio.locator("#containers").selectOption("one");
    await studio.locator(".node-name").getByText("oneGuard", { exact: true }).waitFor();
    const graphs = state.graphCalls.length;
    const reads = state.containerCalls.length;
    state.chat.show(planIn("one"));
    await studio.locator("#plan-changes > summary").waitFor();
    assert.equal(state.graphCalls.length, graphs);
    assert.equal(state.containerCalls.length, reads);
    assert.equal(await studio.locator("#containers").inputValue(), "one");
  });

  test("the page goes to the container that the plan of the chat is of, and stays where the user goes from there", async (t) => {
    const { studio, state } = await openPage(started, t, { definitions: [], containers: guarded("one", "two") });
    state.chat.show(planIn("two"));
    await studio.locator(".node").filter({ hasText: "own" }).waitFor();
    assert.equal(await studio.locator("#containers").inputValue(), "two");
    await studio.locator("#containers").selectOption("one");
    await studio.locator(".node-name").getByText("oneGuard", { exact: true }).waitFor();
    // The plan is of the other container: it is not drawn on this one, and its knot leads back to where it is.
    assert.equal(await studio.locator(".node").filter({ hasText: "own" }).count(), 0);
    await studio.locator("#plan-changes > summary").click();
    await studio.locator("#plan-dock .plan-knot").click();
    await studio.locator("#headline").filter({ hasText: "own" }).waitFor();
    assert.equal(await studio.locator("#containers").inputValue(), "two");
  });

  test("a page that opens for a plan whose container is gone shows the Flow, and says so", async (t) => {
    const { studio } = await openPage(started, t, {
      definitions: [definition(1, "guard", "access")],
      containers: guarded("one"),
      plan: planIn("gone"),
    });
    await studio.locator("#notice").filter({ hasText: texts.server.unknownContainer }).waitFor();
    assert.equal(await studio.locator("#containers").inputValue(), "");
    await studio.locator(".node:not(.inactive)").filter({ hasText: "access" }).waitFor();
  });

  test("a list of containers that fails while the page opens for a container is told, and Refresh opens the container", async (t) => {
    const { studio, state } = await openPage(started, t, {
      definitions: [definition(1, "guard", "access")],
      containers: guarded("one"),
      containersGate: () => Promise.reject(new Error("The containers are broken.")),
      plan: planIn("one"),
    });
    await studio.locator("#notice.error").filter({ hasText: "The containers are broken." }).waitFor();
    assert.equal(state.graphCalls.length, 1);
    state.containersGate = undefined;
    await studio.locator("#refresh").click();
    await studio.locator('#stage[aria-busy="false"]').waitFor();
    assert.equal(await studio.locator("#containers").inputValue(), "one");
    assert.equal(state.containerCalls.length, 1);
  });

  test("a page that opens for a plan whose target is gone from the workspace shows what there is", async (t) => {
    const { studio } = await openPage(started, t, {
      definitions: [definition(1, "guard", "access")],
      plan: planOf([plannedKnot("own")], { selection: { applicationId: "static:flow:gone.ts" } }),
    });
    await studio.locator(".node:not(.inactive)").filter({ hasText: "access" }).waitFor();
    assert.equal(await studio.locator("#application").inputValue(), flow);
  });

  test("a container read that another choice replaced is cancelled and never drawn", async (t) => {
    const { studio, state } = await openPage(started, t, { definitions: [], containers: guarded("one", "two") });
    const held = Promise.withResolvers<void>();
    t.after(() => held.resolve());
    state.containerGate = (id) => (id === "one" ? held.promise : undefined);
    await studio.locator("#containers").selectOption("one");
    await studio.locator('#stage[aria-busy="true"]').waitFor();
    await studio.locator("#containers").selectOption("two");
    await studio.locator(".node-name").getByText("twoGuard", { exact: true }).waitFor();
    await state.cancellation("studio_container");
    held.resolve();
    // The answer of the replaced read is here by the time that the page has painted twice more, and it is not drawn.
    await studio
      .locator("#stage")
      .evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))));
    assert.equal(await studio.locator(".node-name").getByText("oneGuard", { exact: true }).count(), 0);
    assert.equal(await studio.locator("#containers").inputValue(), "two");
  });

  test("the drawing is said, and painted, before the Blueprint is loaded", async (t) => {
    const { studio } = await openPage(started, t, { definitions: [], containers: guarded("one", "two") });
    // Frames are counted in the page; the notice tells when the drawing is said, and the nodes when it appears.
    await studio.locator("#stage").evaluate((stage) => {
      const probe = { frames: 0, said: undefined as number | undefined, loaded: undefined as number | undefined };
      Object.assign(window, { probe });
      const count = () => {
        probe.frames += 1;
        requestAnimationFrame(count);
      };
      requestAnimationFrame(count);
      new MutationObserver((records) => {
        const drawn = records.some(
          ({ type, target, addedNodes }) =>
            type === "childList" && (target as Element).id === "nodes" && addedNodes.length,
        );
        if (drawn && probe.said !== undefined && probe.loaded === undefined) {
          probe.loaded = probe.frames;
        }
      }).observe(stage, { childList: true, subtree: true });
      const notice = document.querySelector("#notice")!;
      new MutationObserver(() => {
        if (probe.said === undefined && /^Drawing… \d+ s$/.test(notice.textContent ?? "")) {
          probe.said = probe.frames;
        }
      }).observe(notice, { childList: true, characterData: true, subtree: true });
    });
    await studio.locator("#containers").selectOption("one");
    await studio.locator(".node-name").getByText("oneGuard", { exact: true }).waitFor();
    const { said, loaded } = await studio
      .locator("#stage")
      .evaluate(() => (window as unknown as { probe: { said?: number; loaded?: number } }).probe);
    assert.notEqual(said, undefined, "the drawing was said");
    assert.ok(
      loaded !== undefined && loaded - said! >= 2,
      `a frame was painted between the saying and the drawing: ${said} ${loaded}`,
    );
  });

  test("a container that is read says which one it opens, also when a Refresh reads it", async (t) => {
    const { studio, state } = await openPage(started, t, {
      definitions: [],
      containers: named(guarded("one", "two")),
    });
    await studio.locator("#containers").selectOption("one");
    await studio.locator(".node-name").getByText("oneGuard", { exact: true }).waitFor();
    const held = Promise.withResolvers<void>();
    t.after(() => held.resolve());
    state.containerGate = () => held.promise;
    await studio.locator("#refresh").click();
    await studio
      .locator("#notice")
      .filter({ hasText: new RegExp(`^${texts.studio.openingContainer("one container")} \\d+ s$`) })
      .waitFor();
    held.resolve();
    await studio.locator('#stage[aria-busy="false"]').waitFor();
  });

  test("a plan of a container that is not listed yet says which container is opened", async (t) => {
    const list = Promise.withResolvers<void>();
    const held = Promise.withResolvers<void>();
    t.after(() => {
      list.resolve();
      held.resolve();
    });
    const { studio, state } = await openPage(started, t, {
      definitions: [],
      containers: named(guarded("one", "two")),
      containersGate: () => list.promise,
    });
    state.containerGate = () => held.promise;
    assert.deepEqual(await studio.locator("#containers option").allTextContents(), [texts.studio.findingContainers]);
    state.chat.show(planIn("one"));
    await studio
      .locator("#notice")
      .filter({ hasText: new RegExp(`^${texts.studio.openingContainer("one")} \\d+ s$`) })
      .waitFor();
  });

  test("a Refresh that reads a chosen container ends the request of the containers that was held, and only the new answer fills the chooser", async (t) => {
    const held = Promise.withResolvers<void>();
    t.after(() => held.resolve());
    let asked = 0;
    const { studio, state } = await openPage(started, t, {
      definitions: [],
      containers: named(guarded("one", "two")),
      containersGate: () => (asked++ === 0 ? held.promise : undefined),
    });
    // The chat is on the container, and has nothing planned there yet: the graph is as the code has it.
    state.chat.show(planOf([], { selection: { applicationId: flow, container: "one" } }));
    await studio.locator(".node-name").getByText("oneGuard", { exact: true }).waitFor();
    assert.deepEqual(await studio.locator("#containers option").allTextContents(), [texts.studio.findingContainers]);
    await studio.locator("#refresh").click();
    await state.cancellation("studio_containers");
    await studio.locator("#containers option:not([value=''])").first().waitFor({ state: "attached" });
    assert.equal(await studio.locator("#containers").inputValue(), "one");
    state.containers = named(guarded("late"));
    held.resolve();
    // The answer of the request that was ended is here by the time that the page has painted twice more, and it fills nothing.
    await studio
      .locator("#stage")
      .evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))));
    assert.deepEqual(await studio.locator("#containers option").allTextContents(), [
      "All",
      "one container",
      "two container",
    ]);
  });

  test("the graph is drawn while the containers are being found, and the chooser fills when they are", async (t) => {
    const list = Promise.withResolvers<void>();
    t.after(() => list.resolve());
    const { studio } = await openPage(started, t, {
      definitions: [definition(1, "guard", "access")],
      containers: guarded("one"),
      containersGate: () => list.promise,
    });
    await studio.locator(".node:not(.inactive)").filter({ hasText: "access" }).waitFor();
    const chooser = studio.locator("#containers");
    assert.deepEqual(await chooser.locator("option").allTextContents(), [texts.studio.findingContainers]);
    assert.equal(await chooser.isDisabled(), true);
    list.resolve();
    await chooser.locator("option:not([value=''])").first().waitFor({ state: "attached" });
    assert.deepEqual(await chooser.locator("option").allTextContents(), ["All", "one"]);
    assert.equal(await chooser.isDisabled(), false);
  });

  test("another target ends the request of the containers of the Flow that was left, and its answer fills nothing", async (t) => {
    const held = Promise.withResolvers<void>();
    t.after(() => held.resolve());
    const { studio, state } = await openPage(started, t, {
      definitions: [],
      containers: guarded("one", "two"),
      applications: [
        { id: "static:flow:app.ts", name: "first", kind: "flow", file: "app.ts", line: 1 },
        { id: "second", name: "second", kind: "flow", file: "app.ts", line: 2 },
      ],
      containersGate: (id) => (id === "static:flow:app.ts" ? held.promise : undefined),
    });
    assert.deepEqual(await studio.locator("#containers option").allTextContents(), [texts.studio.findingContainers]);
    await studio.locator("#application").selectOption("second");
    await state.cancellation("studio_containers");
    await studio.locator("#containers option:not([value=''])").first().waitFor({ state: "attached" });
    state.containers = guarded("late");
    held.resolve();
    // The answer of the list that was left is here by the time that the page has painted twice more, and it fills nothing.
    await studio
      .locator("#stage")
      .evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))));
    assert.deepEqual(await studio.locator("#containers option").allTextContents(), ["All", "one", "two"]);
  });

  for (const tool of ["studio_containers", "studio_container"]) {
    test(`the teardown of the page ends a ${tool} that is held`, async (t) => {
      const held = Promise.withResolvers<void>();
      t.after(() => held.resolve());
      const { studio, state, page } = await openPage(started, t, {
        definitions: [],
        containers: guarded("one"),
        ...(tool === "studio_containers" ? { containersGate: () => held.promise } : {}),
      });
      if (tool === "studio_container") {
        state.containerGate = () => held.promise;
        await studio.locator("#containers option:not([value=''])").first().waitFor({ state: "attached" });
        await studio.locator("#containers").selectOption("one");
        await studio.locator('#stage[aria-busy="true"]').waitFor();
      }
      await page.evaluate(() => teardownStudio());
      await state.cancellation(tool);
      await studio.locator('#stage[aria-busy="false"]').waitFor();
    });
  }
});
