import type { Graph } from "../src/graph.ts";
import { blueprintData } from "../src/ui/blueprint-data.ts";
import { openPage } from "./fixtures/blueprint-page.ts";
import { choosePick } from "./fixtures/blueprint-picker.ts";
import { apart, named, opens, settled } from "./fixtures/blueprint-scene.ts";
import { applicationGraph } from "./fixtures/containers.ts";
import { skip, startBrowser } from "./fixtures/host-page.ts";
import { temporaryWorkspace } from "./fixtures/workspace.ts";
import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import type { TestContext } from "node:test";

/** A model that declares two mutations and one query, and an operation that uses it. */
const source = (queries: string) => `import { created, model, operation, success } from "@openknot-ts/behavior";
import { command, expose } from "@openknot-ts/flow";
import { defineApplication, runApplication } from "@openknot-ts/wire";
const checkAccount = (state: { readonly id: string }) => success(undefined);
const Account = model<{ readonly id: string }>()({
  invariants: checkAccount,
  mutations: {
    open: (input: { id: string }) => success(input),
    close: (input: { id: string }) => success(input),
  },
  queries: { ${queries} },
});
export const opening = operation<string, string>()({
  run: (input) => {
    Account.byId({ id: input });
    const account = Account.open({ id: input });
    return account.isError ? account : success({ output: created(input) });
  },
});
const open = command<string, string>()({ requirements: { opening }, run: async (input) => success(input) });
export const api = expose({ handler: open });
runApplication(defineApplication({ inputs: [api] }));
`;

/** A model whose mutations fail with an error, and throw another: the first is an outcome of the mutation, and the other is not. */
const failing = `import { error, failure, model, operation, success } from "@openknot-ts/behavior";
import { command, expose } from "@openknot-ts/flow";
import { defineApplication, runApplication } from "@openknot-ts/wire";
const Closed = error("Closed", () => ({ message: "closed" }), { expected: true });
const Broken = error("Broken");
const Account = model<{ readonly id: string }>()({
  mutations: {
    open: (input: { id: string }) => success(input),
    close: (input: { id: string }) => (input.id ? failure(Closed()) : success(input)),
    reopen(input: { id: string }) {
      if (!input.id) {
        throw Broken();
      }
      return success(input);
    },
  },
});
export const opening = operation<string, string>()({
  run: (input) => {
    Account.open({ id: input });
    return success({ output: input });
  },
});
const open = command<string, string>()({ requirements: { opening }, run: async (input) => success(input) });
export const api = expose({ handler: open });
runApplication(defineApplication({ inputs: [api] }));
`;

test("a mutation of the model says the errors of its outcome, as the nodes of their definitions, and no error that it throws", async (t) => {
  const root = await temporaryWorkspace(t, "studio-model-member-errors-");
  await writeFile(join(root, "main.ts"), failing);
  const { structuredContent } = await applicationGraph(root);
  assert.ok("descriptionGraph" in structuredContent);
  const graph = structuredContent.descriptionGraph as Graph;
  const node = (name: string) => graph.definitions.find(({ names }) => names.includes(name))!;
  const members = node("Account").sections!.find(({ name }) => name === "mutations")!.entries;

  assert.deepEqual(
    members.map(({ name, errors }) => [name, errors ?? []]),
    [
      ["open", []],
      ["close", [node("Closed").id]],
      ["reopen", []],
    ],
  );
  // The error that it fails with has a node of its own, the same as one that an operation raises.
  assert.equal(node("Closed").kind, "error");
});

test("what a mutation throws is a violation of its knot, and no outcome of it: the error that it fails with is outcome of the mutation", async (t) => {
  const root = await temporaryWorkspace(t, "studio-model-member-violations-");
  await writeFile(join(root, "main.ts"), failing);
  const { structuredContent } = await applicationGraph(root);
  assert.ok("descriptionGraph" in structuredContent);
  const graph = structuredContent.descriptionGraph as Graph;
  const node = (name: string) => graph.definitions.find(({ names }) => names.includes(name))!;
  const members = node("Account").sections!.find(({ name }) => name === "mutations")!.entries;
  assert.deepEqual(
    members.map(({ name, throws }) => [name, throws ?? []]),
    [
      ["open", []],
      ["close", []],
      ["reopen", [node("Broken").id]],
    ],
  );

  const data = blueprintData(graph, { kind: "app", name: "application", file: "main.ts", line: 1 });
  const knotOf = (name: string) => Object.entries(data.N).find(([, knot]) => knot.name === name)![0];
  // The violation is that of the knot of the mutation, and the application throws nothing else.
  assert.deepEqual(data.violations, [{ rule: "throws", node: knotOf("reopen"), subject: `n${node("Broken").id}` }]);
  // The knot of an error says the knots that it is the outcome of: the mutation that fails with it, and not the one that throws it.
  const outcomeOf = (name: string) =>
    data.graphLayouts["behavior:error"]!.roots.find(({ id }) => data.N[id]!.name === name)!.children.map(
      ({ id, section }) => [data.N[id]!.name, section],
    );
  assert.deepEqual(outcomeOf("Closed"), [["close", "outcomeOf"]]);
  assert.deepEqual(outcomeOf("Broken"), []);
});

describe("An open model has each mutation and each query as a knot, in a group of its own", { skip }, () => {
  let started: Awaited<ReturnType<typeof startBrowser>>;
  before(async () => {
    started = await startBrowser();
  });
  after(() => started?.browser.close());

  const opening = async (t: TestContext, queries: string, text = source(queries)) => {
    const root = await temporaryWorkspace(t, "studio-model-members-");
    await writeFile(join(root, "main.ts"), text);
    const { structuredContent } = await applicationGraph(root);
    assert.ok("descriptionGraph" in structuredContent);
    const graph = structuredContent.descriptionGraph as Graph;
    const opened = await openPage(started, t, { definitions: graph.definitions as never });
    await opened.studio.locator("#graph-view").selectOption("behavior");
    await opened.studio.locator("#headline").filter({ hasText: "Behavior · Operation" }).waitFor();
    await choosePick(opened.studio, "model");
    await settled(opened);
    await named(opened, "Account").click();
    await opens(opened, "Account");
    return { opened, scene: await settled(opened) };
  };
  const labels = ({ frames }: Awaited<ReturnType<typeof settled>>) => frames.map(({ label }) => label).sort();

  test("two or more are a frame that counts them, and one is shown directly, with no frame", async (t) => {
    const { opened, scene } = await opening(t, "byId: (input: { id: string }) => input.id");
    assert.deepEqual(labels(scene), ["MUTATIONS 2"]);
    const account = scene.knots.find(({ name }) => name === "Account")!;
    const middle = account.x + account.w / 2;
    // The mutations are under the model, at its left, and the query is under it, at its right.
    for (const name of ["open", "close"]) {
      const knot = scene.knots.find((found) => found.name === name)!;
      assert.ok(knot.y >= account.y + account.h, `${name} is under the model`);
      assert.ok(knot.x + knot.w <= middle, `${name} is at the left`);
    }
    const query = scene.knots.find(({ name }) => name === "byId")!;
    assert.ok(query.y >= account.y + account.h && query.x >= middle, "the query is under the model, at its right");
    assert.ok(!scene.knots.some((knot) => knot.name === "opening"));
    const metadata = opened.studio.locator(".node:not(.inactive).style-metadata");
    assert.ok(scene.knots.find(({ name }) => name === "Invariants")!.x >= account.x + account.w);
    assert.deepEqual(await metadata.locator(".node-detail-row span").allTextContents(), ["Invariants"]);
    assert.deepEqual(await metadata.locator(".node-detail-row strong").allTextContents(), ["checkAccount"]);
    assert.doesNotMatch(await metadata.innerText(), /metadata/i);
    assert.equal(await metadata.locator("[data-expand]").count(), 0);
    for (const [i, a] of scene.knots.entries()) {
      for (const b of scene.knots.slice(i + 1)) {
        assert.ok(apart(a, b), `${a.name} and ${b.name} cover each other`);
      }
    }
    const frame = scene.frames[0]!;
    for (const knot of scene.knots.filter(({ key }) => frame.keys.includes(key))) {
      assert.ok(["open", "close"].includes(knot.name), `${knot.name} is in the frame of the mutations`);
    }
    assert.ok(apart(frame, query), "the query is not in the frame of the mutations");
    await named(opened, "open").click();
    await opens(opened, "open");
    await named(opened, "opening").click();
    await opens(opened, "opening");
    await settled(opened);
    // The first of a row is what it is, and the second its type.
    assert.deepEqual(await metadata.locator(".node-detail-row").allInnerTexts(), ["Input\nstring", "Output\nstring"]);
  });

  test("two queries are a frame of their own, beside that of the mutations", async (t) => {
    const { opened, scene } = await opening(
      t,
      "byId: (input: { id: string }) => input.id, byName: (input: { id: string }) => input.id",
    );
    assert.deepEqual(labels(scene), ["MUTATIONS 2", "QUERIES 2"]);
    const [mutations, queries] = [
      scene.frames.find(({ label }) => label === "MUTATIONS 2")!,
      scene.frames.find(({ label }) => label === "QUERIES 2")!,
    ];
    assert.ok(mutations.x + mutations.w <= queries.x, "the frame of the queries is at the right of the other");
    await named(opened, "byId").click();
    await opens(opened, "byId");
    const selected = await settled(opened);
    assert.deepEqual(labels(selected), ["USED BY 1"]);
    assert.deepEqual(selected.knots.map((k) => k.name).sort(), ["byId", "opening"]);
    await named(opened, "opening").click();
    await opens(opened, "opening");
  });

  test("a mutation is below its model, which is not a second knot of it, and has the error of its outcome at its right, and no error that it throws", async (t) => {
    const { opened } = await opening(t, "", failing);
    await named(opened, "close").click();
    await opens(opened, "close");
    const scene = await settled(opened);
    const close = scene.knots.find(({ name }) => name === "close")!;
    const closed = scene.knots.find(({ name }) => name === "Closed")!;
    // The model is the knot that the mutation is opened from, behind it: it is not shown again in front of it.
    assert.ok(!scene.knots.some(({ name }) => name === "Account"), "the model is not a knot of the mutation");
    assert.ok(closed.x >= close.x + close.w, "the error is at its right");
    // The error is one knot, which is not aggregated, and has the look of the errors all the same.
    assert.match((await named(opened, "Closed").getAttribute("class")) ?? "", /\bstyle-errors\b/);
    // What a mutation throws is a violation, which the panel at the left of the layer lists, with the knot that throws it.
    assert.deepEqual(await opened.studio.locator("#violations-list .violation").allInnerTexts(), [
      "reopen throws Broken",
    ]);
    // A mutation that throws has no error as its outcome, and that it throws is no knot of it.
    await opened.studio.locator("#back").click();
    await named(opened, "reopen").click();
    await opens(opened, "reopen");
    const thrown = await settled(opened);
    assert.deepEqual(
      thrown.knots.map(({ name }) => name),
      ["reopen"],
    );
  });

  test("a mutation is a knot that opens, and its code is that of the member, from where it is", async (t) => {
    const { opened } = await opening(t, "byId: (input: { id: string }) => input.id");
    await named(opened, "close").click();
    await opens(opened, "close");
    await opened.studio.locator("#source-toggle").click();
    await opened.studio.locator("#source-code .source-line").first().waitFor();
    assert.match((await opened.studio.locator("#source-filename").textContent()) ?? "", /main\.ts:9$/);
    assert.match(
      (await opened.studio.locator("#source-code").textContent()) ?? "",
      /^close: \(input: \{ id: string \}\) => success\(input\)/,
    );
  });
});
