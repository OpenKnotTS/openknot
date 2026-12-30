import type { Decision } from "../src/plan.ts";
import { Studio } from "../src/studio.ts";
import type { Subject } from "../src/studio.ts";
import { texts } from "../src/texts/index.ts";
import { checkout, containerCheckouts, source } from "./fixtures/app.ts";
import { git } from "./fixtures/conformance.ts";
import { connectStudio } from "./fixtures/studio.ts";
import { temporaryWorkspace } from "./fixtures/workspace.ts";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { realpath, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { suite, test } from "node:test";

const { signal } = new AbortController();

/** One Studio serves every chat: each says where it works and which plan is its own. */
const studio = new Studio();
const planned = async () => (await studio.presentation())?.plan;

/** What a chat reads: the graph as it is told, what tells it from another, and the reference of a node by its kind and name. */
async function reading(subject: Subject) {
  const text = await studio.read(subject, signal);
  const graph = /^graph: (.+)$/m.exec(text)![1]!;
  const reference = (kind: string, name: string) =>
    text
      .split("\n")
      .find((line) => line.includes(` ${kind} ${name} `))!
      .split(" ")[0]!;
  return { text, graph, reference };
}

const typed = { input: "{ id: string }", output: "string" };
/** A command that closes a role, an exposure that serves it with its plug, and the application that takes both. */
const closing = (app: string): Decision[] => [
  { status: "new", kind: "command", names: ["close"], does: "Closes a role.", links: [], contract: typed },
  {
    status: "new",
    kind: "expose",
    names: ["closeEndpoint"],
    does: "Serves the closing.",
    links: [{ rel: "handler", to: ["close"] }],
  },
  {
    status: "new",
    kind: "plug",
    names: ["closePlug"],
    does: "Serves it by HTTP.",
    links: [{ rel: "port", to: ["closeEndpoint"] }],
  },
  {
    status: "modify",
    identities: [app],
    does: "Takes the closing.",
    add: [
      { rel: "inputs", to: ["closeEndpoint"] },
      { rel: "providers", to: ["closePlug"] },
    ],
  },
];

/** The code of it, with the body of the command and the type that it takes. */
const closed = (body: string, input = typed.input) =>
  source
    .replace(
      "const receiver",
      `const close = command<${input}, string>()({ run(input) { ${body} } });
const closeEndpoint = expose({ handler: close });
const closePlug = plug({ port: closeEndpoint, bind: () => ({}) });
const receiver`,
    )
    .replace("inputs: [endpoint, receiver]", "inputs: [endpoint, receiver, closeEndpoint]")
    .replace("[transport, output]", "[transport, output, closePlug]");

const app = "app.ts · (module)";

suite("Studio, as the chat of a host uses it", () => {
  test("a chat plans, goes on, and has the wiring and then the whole of the code compared with what was agreed", async (t) => {
    const { root, selection } = await checkout(t);
    const chat = { directory: root, ...selection };
    const { text, graph, reference } = await reading(chat);
    assert.match(text, /command handler @app\.ts:5 /);

    const decided = await studio.submit(
      { ...chat, graph, title: "Close a role", decisions: closing(reference("app", JSON.stringify(app))) },
      signal,
    );
    assert.deepEqual(decided.findings, undefined);
    assert.deepEqual(
      decided.layers?.map(({ layer, state, missing }) => [layer, state, ...missing]),
      [
        ["behavior", "none"],
        ["flow", "done"],
        ["plugs", "done"],
        ["container", "done"],
      ],
    );
    const plan = { directory: root, planId: decided.planId! };
    await assert.rejects(studio.compare({ ...plan, step: "wire" }, signal), { message: texts.plans.notStarted });

    const started = await studio.start(plan, signal);
    assert.deepEqual([started.through, started.worktree], ["container", await realpath(root)]);
    // Nothing is written yet. What the files say is told as they are, and the page asks for it again and again.
    const far = async () => (await studio.presentation())?.progress;
    assert.deepEqual(await far(), { step: "wire", knots: ["waiting", "waiting", "waiting", "waiting"] });
    const before = await studio.compare({ ...plan, step: "wire" }, signal);
    assert.equal(before.agreed, false);
    assert.ok(
      before.missing.includes(texts.architecture.missing("add", "command", "close", texts.architecture.missingNode)),
    );

    await writeFile(join(root, "app.ts"), closed(`throw new Error("${texts.plan.placeholder}close");`));
    assert.deepEqual((await far())?.knots.slice(0, 3), ["writing", "writing", "writing"]);
    const wired = await studio.compare({ ...plan, step: "wire" }, signal);
    assert.deepEqual([wired.agreed, wired.missing, wired.unexpected, wired.done], [true, [], [], false]);
    assert.deepEqual([(await far())?.step, (await far())?.knots[0]], ["code", "waiting"]);
    // While it is implemented the chat still reads the graph that the plan was made on.
    assert.doesNotMatch((await reading(plan)).text, /^#\d+ command close /m);

    await writeFile(join(root, "app.ts"), closed("return input;", "string"));
    const other = await studio.compare({ ...plan, step: "end" }, signal);
    assert.equal(other.agreed, false);
    assert.deepEqual(other.missing, [
      texts.architecture.missing(
        "add",
        "command",
        "close",
        texts.architecture.contractDiffers("input", typed.input, "string"),
      ),
    ]);

    await writeFile(join(root, "app.ts"), closed("return input.id;"));
    const end = await studio.compare({ ...plan, step: "end" }, signal);
    assert.deepEqual([end.agreed, end.done, end.pending, end.outside], [true, true, [], []]);
    assert.equal((await planned())?.done, true);
    assert.equal(await far(), undefined);
    // The code is the user's to commit: only the file is changed.
    assert.equal(git(root, "status", "--porcelain=v1"), " M app.ts\n");

    // What the chat decides next is a new plan, on the code as it is now.
    const next = await reading(plan);
    assert.match(next.text, /command close /);
    await studio.submit(
      {
        ...plan,
        graph: next.graph,
        title: "Policy",
        decisions: [{ status: "modify", identities: [next.reference("guard", "policy")], does: "Refuses." }],
      },
      signal,
    );
    const record = await planned();
    assert.deepEqual(
      [record?.id, record?.title, record?.done, record?.knots.length, record?.work],
      [plan.planId, "Policy", false, 1, undefined],
    );
    // It starts from the code as it is now, of which nothing is written for it.
    await studio.start(plan, signal);
    assert.deepEqual(await far(), { step: "wire", knots: ["waiting"] });
  });

  test("an implementation stops at the layer that the user says, and is not done while a later one is left", async (t) => {
    const { root, selection } = await checkout(t);
    const chat = { directory: root, ...selection };
    const { graph, reference } = await reading(chat);
    // The exposure has no plug yet, so only the Flow of it is ready.
    const decisions = closing(reference("app", JSON.stringify(app))).slice(0, 2);
    const { layers, planId } = await studio.submit({ ...chat, graph, decisions }, signal);
    const plan = { directory: root, planId: planId! };
    assert.equal(layers?.find(({ layer }) => layer === "plugs")?.state, "open");
    await assert.rejects(studio.start(plan, signal), /closeEndpoint/);

    const started = await studio.start({ ...plan, through: "flow" }, signal);
    assert.equal(started.through, "flow");
    await writeFile(
      join(root, "app.ts"),
      source.replace(
        "const receiver",
        `const close = command<${typed.input}, string>()({ run(input) { return input.id; } });
export const closeEndpoint = expose({ handler: close });
const receiver`,
      ),
    );
    const end = await studio.compare({ ...plan, step: "end" }, signal);
    assert.deepEqual([end.agreed, end.missing, end.unexpected], [true, [], []]);
    assert.equal(end.done, true, "nothing of the plan is of a later layer yet");
  });

  test("a knot of a layer that the implementation does not go to yet has no progress, and has one once it goes there", async (t) => {
    const { root, selection } = await checkout(t);
    const chat = { directory: root, ...selection };
    const { graph, reference } = await reading(chat);
    const decisions = closing(reference("app", JSON.stringify(app)));
    const { planId } = await studio.submit({ ...chat, graph, decisions }, signal);
    const plan = { directory: root, planId: planId! };
    const far = async () => (await studio.presentation())?.progress?.knots;
    assert.equal(await far(), undefined);

    await studio.start({ ...plan, through: "flow" }, signal);
    assert.deepEqual(await far(), ["waiting", "waiting", null, null]);
    await studio.start(plan, signal);
    assert.deepEqual(await far(), ["waiting", "waiting", "waiting", "waiting"]);

    // The page is told of it by the server that it has, and of nothing else while the plan is as the page has seen it.
    const { client } = await connectStudio();
    t.after(() => client.close());
    const asked = async (seen?: string) =>
      (await client.callTool({ name: "studio_presentation", arguments: seen === undefined ? {} : { seen } }))
        .structuredContent as { state: string; plan?: { id: string }; progress?: unknown };
    const first = await asked();
    assert.equal(first.plan?.id, planId);
    await writeFile(join(root, "app.ts"), closed(`throw new Error("${texts.plan.placeholder}close");`));
    assert.deepEqual(await asked(first.state), {
      state: first.state,
      progress: { step: "wire", knots: ["writing", "writing", "writing", "writing"] },
    });

    // The folder that it is written in may be removed, and what the chat has on the graph is still there to be shown.
    await rm(root, { recursive: true });
    assert.equal(await far(), undefined);
    assert.equal((await planned())?.id, planId);
  });

  test("decisions that do not fit the graph are told, and the plan is as it was", async (t) => {
    const { root, selection } = await checkout(t);
    const chat = { directory: root, ...selection };
    const { graph } = await reading(chat);
    const ghost: Decision = { status: "modify", identities: ["#999"], does: "Changes." };
    assert.deepEqual(await studio.submit({ ...chat, graph, decisions: [ghost] }, signal), {
      findings: [texts.plan.finding("#999", texts.plan.unknownIdentity("#999"))],
    });
    assert.deepEqual(await studio.submit({ ...chat, graph: "000000000000", decisions: [] }, signal), {
      findings: [texts.plan.graphChanged],
    });
    assert.equal(await planned(), undefined);
    const nobody = { directory: root, planId: randomUUID() };
    await assert.rejects(studio.start(nobody, signal), { message: texts.plans.unknown });
  });

  test("a flow is shown on the graph with or without a plan, and names each knot once", async (t) => {
    const { root, selection } = await checkout(t);
    const chat = { directory: root, ...selection };
    const { graph, reference } = await reading(chat);
    const steps = [
      { knot: reference("expose", "endpoint"), text: "The request comes in." },
      { knot: "handler", text: "The handler answers it." },
    ];
    const { planId } = await studio.show({ ...chat, title: "Answer", steps }, signal);
    const plan = { directory: root, planId: planId! };
    await assert.rejects(studio.start(plan, signal), { message: texts.plans.none });
    const shown = await planned();
    assert.equal(shown?.id, planId);
    assert.deepEqual([shown?.knots, shown?.flow?.steps.map(({ text }) => text)], [[], steps.map(({ text }) => text)]);
    // The plan that follows keeps the selection, and a flow over it names the knots that it adds.
    await studio.submit({ ...plan, graph, decisions: closing(reference("app", JSON.stringify(app))) }, signal);
    await studio.show({ ...plan, title: "Close", steps: [{ knot: "close", text: "Closes it." }] }, signal);
    const both = await planned();
    assert.deepEqual([both?.knots.length, both?.flow?.steps[0]?.knot], [4, "close"]);
    assert.deepEqual(
      await studio.show({ ...plan, title: "Lost", steps: [{ knot: "ghost", text: "Nowhere." }] }, signal),
      {
        findings: [texts.plan.unknownIdentity("ghost")],
      },
    );
  });

  test("the page shows the chat that used Studio last, with its folder and its plan, whichever server it did it through", async (t) => {
    const [first, second] = [await checkout(t), await checkout(t)];
    const [here, there] = [first, second].map(({ root, selection }) => ({ directory: root, ...selection }));
    const [one, two] = [await realpath(first.root), await realpath(second.root)];
    const { graph, reference } = await reading(here!);
    assert.deepEqual(await studio.presentation(), { directory: one, selection: first.selection });
    const submit = async (title: string, chat: Subject) =>
      (
        await new Studio().submit(
          {
            ...chat,
            graph,
            title,
            decisions: [{ status: "modify", identities: [reference("guard", "policy")], does: title }],
          },
          signal,
        )
      ).planId!;
    const shown = async () => {
      const { directory, plan } = (await studio.presentation())!;
      return [directory, plan?.id, plan?.title];
    };

    const mine = await submit("First", here!);
    const other = await submit("Second", here!);
    assert.notEqual(mine, other);
    assert.deepEqual(await shown(), [one, other, "Second"]);
    await submit("First again", { ...here!, planId: mine });
    assert.deepEqual(await shown(), [one, mine, "First again"]);

    // A chat that works elsewhere has the page go there, and one that comes back has it come back, by its plan alone.
    const away = await reading(there!);
    assert.deepEqual(await shown(), [two, undefined, undefined]);
    assert.doesNotMatch(away.text, /Plans that are not done/);
    await reading({ directory: first.root, planId: other });
    assert.deepEqual(await shown(), [one, other, "Second"]);

    // The code is compared while the user may be with another chat: the page stays where it is.
    await studio.start({ directory: first.root, planId: other }, signal);
    await reading(there!);
    await studio.compare({ directory: first.root, planId: other, step: "wire" }, signal);
    assert.deepEqual(await shown(), [two, undefined, undefined]);

    // A chat that has no plan is told of those that it may go on with, and the plan of one folder is none of another.
    const fresh = (await reading(here!)).text;
    assert.match(fresh, new RegExp(`- ${mine} \\(First again, `));
    assert.match(fresh, new RegExp(`- ${other} \\(Second, `));
    await assert.rejects(reading({ directory: second.root, planId: mine }), { message: texts.plans.unknown });

    await studio.open({ directory: first.root, planId: mine });
    assert.deepEqual(await shown(), [one, mine, "First again"]);
    // A page of a folder alone is at the plan that was written last there, also when a chat with none has read the folder since.
    await reading(here!);
    const ofFolder = async (directory: string) => {
      const { directory: at, selection, plan } = (await studio.presentation({ directory }))!;
      return { directory: at, selection, title: plan?.title };
    };
    assert.deepEqual(await ofFolder(first.root), { directory: one, selection: first.selection, title: "Second" });
    assert.deepEqual(await ofFolder(second.root), { directory: two, selection: second.selection, title: undefined });
    assert.deepEqual((await studio.projects()).slice(0, 2), [[one], [two]]);
  });

  test("a page is of the plan that its call was answered with: before it has a decision, beside another chat, and after a restart", async (t) => {
    const { root, selection } = await checkout(t);
    const directory = await realpath(root);
    const open = () => studio.open({ directory: root, selection });
    const [a, b] = [await open(), await open()];
    assert.notEqual(a.planId, b.planId);
    assert.deepEqual(await studio.presentation(a), { directory, selection });
    const { text, graph, reference } = await reading({ ...a, directory });
    assert.match(text, new RegExp(a.planId!));

    const submit = async (planId: string, title: string) =>
      studio.submit(
        {
          directory,
          planId,
          graph,
          title,
          decisions: [{ status: "modify", identities: [reference("guard", "policy")], does: title }],
        },
        signal,
      );
    assert.equal((await submit(a.planId!, "A")).planId, a.planId);
    assert.equal((await studio.presentation(b))?.plan, undefined);
    await submit(b.planId!, "B");
    // Each is asked for with a Studio that has seen none of it, as after a restart.
    const titles = async () =>
      Promise.all([a, b, {}].map(async (of) => (await new Studio().presentation(of))?.plan?.title));
    assert.deepEqual(await titles(), ["A", "B", "B"]);

    // A chat that goes on with the plan of another has a page of that plan too.
    assert.deepEqual(await studio.open({ directory: root, planId: a.planId }), a);
    assert.deepEqual(await titles(), ["A", "B", "A"]);
    const unknown = { directory: root, planId: randomUUID() };
    await assert.rejects(studio.open(unknown), { message: texts.plans.unknown });
  });

  test("a container is read as its own, and a workspace with no application says so", async (t) => {
    const { root, made } = await containerCheckouts(t, "two");
    const { text } = await reading({ directory: root, ...made.users });
    assert.match(text, /expose endpoint /);
    const directory = await temporaryWorkspace(t, "studio-empty-");
    await assert.rejects(studio.read({ directory }, signal), { message: texts.plans.choose([]) });
  });
});
