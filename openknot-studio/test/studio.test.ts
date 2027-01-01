import { internalDeclarationIdentity } from "../src/identity.ts";
import type { Analysis } from "../src/plan-analysis.ts";
import type { Decision } from "../src/plan.ts";
import { PlanStore } from "../src/plans.ts";
import { Studio } from "../src/studio.ts";
import { texts } from "../src/texts/index.ts";
import { checkout, containerCheckouts, source, twoLaunches } from "./fixtures/app.ts";
import { git } from "./fixtures/conformance.ts";
import { connectStudio } from "./fixtures/studio.ts";
import { temporaryWorkspace } from "./fixtures/workspace.ts";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readdir, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { suite, test } from "node:test";

const { signal } = new AbortController();

/** One Studio serves every chat: each says where it works and which plan is its own. */
const studio = new Studio();
const planned = async () => (await studio.presentation())?.plan;

/** What a chat reads: the graph as it is told, what tells it from another, and the reference of a node by its kind and name. */
async function reading(subject: Parameters<Studio["read"]>[0]) {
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
    // A file has nothing against what it was when the implementation started, until it is written.
    const file = join(await realpath(root), "app.ts");
    assert.deepEqual((await studio.source(plan, file)).changes, []);
    // Nothing is written yet. What the files say is told as they are, and the page asks for it again and again.
    const far = async () => (await studio.presentation())?.progress;
    assert.deepEqual(await far(), { step: "wire", knots: ["waiting", "waiting", "waiting", "waiting"] });
    const before = await studio.compare({ ...plan, step: "wire" }, signal);
    assert.equal(before.agreed, false);
    const unmade = texts.architecture.missing("add", "command", "close", texts.architecture.missingNode);
    assert.ok(before.missing.includes(unmade));
    // The chat is told the entries, and the page where each is: a knot that the plan adds is told by its name.
    assert.equal("places" in before, false);
    assert.deepEqual((await planned())?.comparison?.places?.[unmade], { knot: "close" });

    await writeFile(join(root, "app.ts"), closed(`throw new Error("${texts.plan.placeholder}close");`));
    assert.deepEqual((await far())?.knots.slice(0, 3), ["writing", "writing", "writing"]);
    assert.ok((await studio.source(plan, file)).changes?.some(({ added }) => added));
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
    assert.ok(next.text.includes(texts.plans.done));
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

  test("what only a later layer reads waits for that layer, with the knots of it", async (t) => {
    const { root, selection } = await checkout(t);
    const settings = source
      .replace("const transport", "type Settings = { port: number };\nconst transport")
      .replace("bind: () => ({}) });\nconst output", "bind: (settings: Settings) => ({}) });\nconst output");
    await writeFile(join(root, "app.ts"), settings);
    const chat = { directory: root, ...selection };
    const { graph, reference } = await reading(chat);
    const identity = internalDeclarationIdentity("app.ts", ["TypeAliasDeclaration", "Settings"]);
    const decisions: Decision[] = [
      { status: "modify", identities: [reference("command", "handler")], does: "Answers with another number." },
      { status: "modify", identities: [identity], does: "Takes the host too." },
    ];
    const { planId, findings } = await studio.submit({ ...chat, graph, decisions }, signal);
    assert.deepEqual(findings, undefined);
    const plan = { directory: root, planId: planId! };
    await studio.start({ ...plan, through: "flow" }, signal);
    assert.deepEqual((await studio.presentation())?.progress?.knots, ["waiting", null]);

    await writeFile(join(root, "app.ts"), settings.replace("return 1;", "return 2;"));
    const flow = await studio.compare({ ...plan, step: "end" }, signal);
    assert.deepEqual([flow.agreed, flow.missing, flow.pending, flow.done], [true, [], ["plugs"], false]);
  });

  test("a link that the code gets after a plan was decided is not dropped by the plan, and one that it loses is not asked for", async (t) => {
    const { root, selection } = await checkout(t);
    const chat = { directory: root, ...selection };
    const { graph, reference } = await reading(chat);
    const decisions: Decision[] = [
      { status: "modify", identities: [reference("command", "handler")], does: "Answers with another number." },
    ];
    const { planId } = await studio.submit({ ...chat, graph, decisions }, signal);
    const plan = { directory: root, planId: planId! };
    // Another chat has the command publish by another port, whose plug takes the place of the one that was there.
    const meanwhile = source
      .replace("const handler", "const other = publisher<number>();\nconst handler")
      .replace("requirements: { outgoing }", "requirements: { other }")
      .replace("port: outgoing", "port: other");
    await writeFile(join(root, "app.ts"), meanwhile);
    const now = await reading(plan);
    const line = now.text.split("\n").find((one) => one.includes(" command handler "))!;
    assert.match(line, new RegExp(` requirements:${now.reference("publisher", "other")}$`));
    assert.doesNotMatch(line, / [+-]/);

    await studio.start(plan, signal);
    await writeFile(join(root, "app.ts"), meanwhile.replace("return 1;", "return 2;"));
    const end = await studio.compare({ ...plan, step: "end" }, signal);
    assert.deepEqual([end.agreed, end.done, end.missing], [true, true, []]);
  });

  test("what is decided while another call works on the plan is in the plan, or is refused", async (t) => {
    const { root, selection } = await checkout(t);
    const chat = { directory: root, ...selection };
    const { graph, reference } = await reading(chat);
    const deciding = async (plan: Parameters<Studio["read"]>[0], kind: string, name: string) =>
      studio.submit(
        { ...plan, graph, decisions: [{ status: "modify", identities: [reference(kind, name)], does: "Changes." }] },
        signal,
      );
    const { planId } = await deciding(chat, "command", "handler");
    const plan = { directory: root, planId: planId! };
    const changes = async () => (await planned())!.knots.map(({ name }) => name);

    const names = [
      ["guard", "policy"],
      ["plug", "output"],
    ] as const;
    const both = await Promise.allSettled(names.map(([kind, name]) => deciding(plan, kind, name)));
    const taken = names.filter((_, at) => both[at]!.status === "fulfilled").map(([, name]) => name);
    assert.ok(taken.length);
    assert.deepEqual((await changes()).sort(), ["handler", ...taken].sort());

    await studio.start(plan, signal);
    await writeFile(join(root, "app.ts"), source.replace("return 1;", "return 2;"));
    const [compared, decided] = await Promise.allSettled([
      studio.compare({ ...plan, step: "end" }, signal),
      deciding(plan, "plug", "transport"),
    ]);
    assert.ok(compared.status === "fulfilled" || compared.reason.message === texts.plans.changedSince);
    assert.equal((await changes()).includes("transport"), decided.status === "fulfilled");
  });

  test("a plan is not done while a layer that it goes to waits for the user, whenever that was asked", async (t) => {
    const { root, selection } = await checkout(t);
    const chat = { directory: root, ...selection };
    const { graph, reference } = await reading(chat);
    const decisions: Decision[] = [
      { status: "modify", identities: [reference("command", "handler")], does: "Answers with another number." },
    ];
    const { planId } = await studio.submit({ ...chat, graph, decisions }, signal);
    const plan = { directory: root, planId: planId! };
    await studio.start(plan, signal);
    await writeFile(join(root, "app.ts"), source.replace("return 1;", "return 2;"));
    const asked = { layer: "flow", question: "Two or three?" } as const;
    await studio.submit({ ...plan, graph, decisions: [], questions: [asked] }, signal);
    const open = await studio.compare({ ...plan, step: "end" }, signal);
    assert.deepEqual([open.agreed, open.done, open.pending], [true, false, ["flow"]]);

    await studio.submit({ ...plan, graph, decisions: [], questions: [] }, signal);
    const settled = await studio.compare({ ...plan, step: "end" }, signal);
    assert.deepEqual([settled.agreed, settled.done, settled.pending], [true, true, []]);
  });

  test("a file of a plan that is written in a worktree is read there, from where the comparison says that it is", async (t) => {
    const { root, selection } = await checkout(t);
    const chat = { directory: root, ...selection };
    const { graph, reference } = await reading(chat);
    const decisions: Decision[] = [
      { status: "modify", identities: [reference("command", "handler")], does: "Answers with another number." },
    ];
    const { planId } = await studio.submit({ ...chat, graph, decisions }, signal);
    const plan = { directory: root, planId: planId! };
    const worktree = join(await temporaryWorkspace(t, "studio-worktree-"), "roles");
    await assert.rejects(studio.start({ ...plan, worktree }, signal), { message: texts.plans.noFolder(worktree) });
    git(root, "worktree", "add", "--quiet", worktree);
    await symlink(join(root, "node_modules"), join(worktree, "node_modules"));
    await studio.start({ ...plan, worktree }, signal);

    await writeFile(join(worktree, "helper.ts"), "export const two = 2;\n");
    const { outside } = await studio.compare({ ...plan, step: "wire" }, signal);
    const { path } = (await planned())!.comparison!.places![outside[0]!]!;
    assert.equal(path, join(await realpath(worktree), "helper.ts"));
    const { text, changes } = await studio.source(plan, path!);
    assert.deepEqual([text, changes], ["export const two = 2;\n", [{ at: 1, added: 1, removed: [] }]]);
    // A knot of the graph is of the folder that the page is of, where nothing is written.
    const own = await studio.source(plan, "app.ts");
    assert.deepEqual([own.text, own.changes], [source, undefined]);
    // The plan has no change any more, and its files are read all the same.
    await studio.submit(
      { ...plan, graph, decisions: [{ status: "keep", identities: [reference("command", "handler")] }] },
      signal,
    );
    assert.equal((await studio.source(plan, path!)).changes?.length, 1);
  });

  test("a plan goes on in the folder that has its code now, and says so when the one that it was written in is gone", async (t) => {
    const { root, selection } = await checkout(t);
    const chat = { directory: root, ...selection };
    const { graph, reference } = await reading(chat);
    const decisions: Decision[] = [
      { status: "modify", identities: [reference("command", "handler")], does: "Answers with another number." },
    ];
    const { planId } = await studio.submit({ ...chat, graph, decisions }, signal);
    const plan = { directory: root, planId: planId! };
    const worktree = join(await temporaryWorkspace(t, "studio-worktree-"), "roles");
    git(root, "worktree", "add", "--quiet", worktree);
    await symlink(join(root, "node_modules"), join(worktree, "node_modules"));
    await studio.start({ ...plan, worktree }, signal);
    const written = await realpath(worktree);

    // The work is merged, and the worktree goes.
    git(root, "worktree", "remove", "--force", worktree);
    await writeFile(join(root, "app.ts"), source.replace("return 1;", "return 2;"));
    const gone = { message: texts.plans.gone(written) };
    await assert.rejects(studio.compare({ ...plan, step: "end" }, signal), gone);
    await assert.rejects(studio.start(plan, signal), gone);
    assert.equal((await studio.start({ ...plan, worktree: root }, signal)).worktree, await realpath(root));
    const end = await studio.compare({ ...plan, step: "end" }, signal);
    assert.deepEqual([end.agreed, end.done, end.missing], [true, true, []]);
  });

  test("an implementation that does not start leaves nothing, and of two that start at once one does, whole", async (t) => {
    const { root, selection } = await checkout(t);
    const chat = { directory: root, ...selection };
    const { graph, reference } = await reading(chat);
    const decisions: Decision[] = [
      { status: "modify", identities: [reference("command", "handler")], does: "Answers with another number." },
    ];
    const questions = [{ layer: "flow", question: "Two or three?" }] as const;
    const { planId } = await studio.submit({ ...chat, graph, decisions, questions: [...questions] }, signal);
    const plan = { directory: root, planId: planId! };
    const kept = async () => (await readdir(new PlanStore(await realpath(root)).folder(plan.planId))).sort();
    await assert.rejects(studio.start(plan, signal), /Two or three\?/);
    assert.deepEqual(await kept(), ["plan.json"]);

    await studio.submit({ ...plan, graph, decisions: [], questions: [] }, signal);
    const both = await Promise.allSettled([studio.start(plan, signal), new Studio().start(plan, signal)]);
    assert.equal(both.filter(({ status }) => status === "fulfilled").length, 1);
    assert.deepEqual(await kept(), ["baseline.json", "git", "plan.json"]);
    await writeFile(join(root, "app.ts"), source.replace("return 1;", "return 2;"));
    assert.equal((await studio.compare({ ...plan, step: "end" }, signal)).done, true);
  });

  test("a publisher that carries another event by the union that it names is changed, whatever its own declaration says", async (t) => {
    const { root, selection } = await checkout(t);
    const events = 'type RoleEvent = { type: "RoleRenamed"; id: string };\n';
    // The command names the union too, so the union is no part of the publisher alone.
    const carrying = source
      .replace("const outgoing = publisher<string>()", `${events}const outgoing = publisher<RoleEvent>()`)
      .replace("const handler = command()", "const handler = command<RoleEvent, number>()");
    await writeFile(join(root, "app.ts"), carrying);
    const chat = { directory: root, ...selection };
    const { graph, reference } = await reading(chat);
    const decisions: Decision[] = [
      { status: "new", kind: "event", names: ["RoleClosed"], does: "A role was closed.", links: [] },
      {
        status: "modify",
        identities: [reference("publisher", "outgoing")],
        does: "Carries the closing too.",
        add: [{ rel: "publishes", to: ["RoleClosed"] }],
      },
    ];
    const { planId, findings } = await studio.submit({ ...chat, graph, decisions }, signal);
    assert.deepEqual(findings, undefined);
    const plan = { directory: root, planId: planId! };
    await studio.start(plan, signal);
    const lacking = await studio.compare({ ...plan, step: "end" }, signal);
    assert.equal(lacking.agreed, false);

    await writeFile(
      join(root, "app.ts"),
      carrying.replace("id: string };", 'id: string } | { type: "RoleClosed"; id: string };'),
    );
    const end = await studio.compare({ ...plan, step: "end" }, signal);
    assert.deepEqual([end.missing, end.unexpected, end.done], [[], [], true]);
  });

  test("what is missing of two nodes of one kind and name is told of each, with its file", async (t) => {
    const other =
      'import { guard } from "@openknot-ts/flow";\nexport const policy = guard()({ run() { return true; } });\n';
    const both = source
      .replace("const handler", 'import { policy as second } from "./other.ts";\nconst handler')
      .replace("guards: { access: policy }", "guards: { access: policy, second }");
    const { root, selection } = await checkout(t);
    await writeFile(join(root, "app.ts"), both);
    await writeFile(join(root, "other.ts"), other);
    const chat = { directory: root, ...selection };
    const { graph, text } = await reading(chat);
    const identities = text.split("\n").flatMap((line) => (/^(#\d+) guard policy /.exec(line) ?? []).slice(1));
    const decisions: Decision[] = [{ status: "modify", identities, does: "Admits nobody." }];
    const { planId, findings } = await studio.submit({ ...chat, graph, decisions }, signal);
    assert.deepEqual([identities.length, findings], [2, undefined]);
    const plan = { directory: root, planId: planId! };
    await studio.start(plan, signal);
    const missing = ["app.ts", "other.ts"].map((file) =>
      texts.architecture.missing("modify", "guard", "policy", texts.architecture.missingChange, file),
    );
    const none = await studio.compare({ ...plan, step: "end" }, signal);
    assert.deepEqual(none.missing.toSorted(), missing);
    const { places } = (await planned())!.comparison!;
    assert.equal(new Set(missing.map((one) => places![one]!.knot)).size, 2);

    await writeFile(join(root, "app.ts"), both.replace("return true", "return false"));
    await writeFile(join(root, "other.ts"), other.replace("return true", "return false"));
    const end = await studio.compare({ ...plan, step: "end" }, signal);
    assert.deepEqual([end.agreed, end.missing], [true, []]);
    assert.deepEqual(
      end.guards.toSorted(),
      ["app.ts", "other.ts"].map((file) => texts.diff.guard("policy", texts.diff.definitionChanged, file)),
    );
  });

  test("a chat that begins again plans on the code as it is now, and what it had is no longer implemented", async (t) => {
    const { root, selection } = await checkout(t);
    const chat = { directory: root, ...selection };
    const first = await reading(chat);
    const decisions = closing(first.reference("app", JSON.stringify(app)));
    const { planId } = await studio.submit({ ...chat, graph: first.graph, decisions }, signal);
    const plan = { directory: root, planId: planId! };
    await studio.start(plan, signal);
    await writeFile(join(root, "app.ts"), closed("return input.id;"));
    // What is being implemented stands on the graph that was there before it.
    assert.doesNotMatch((await reading(plan)).text, /^#\d+ command close /m);

    const again = await reading({ ...plan, fresh: true });
    assert.match(again.text, /^#\d+ command close /m);
    assert.deepEqual((await planned())?.knots.length, 4, "a graph that is read changes nothing of the plan");
    const policy: Decision[] = [
      { status: "modify", identities: [again.reference("guard", "policy")], does: "Refuses." },
    ];
    const { findings } = await studio.submit({ ...plan, fresh: true, graph: again.graph, decisions: policy }, signal);
    assert.deepEqual(findings, undefined);
    const record = await planned();
    assert.deepEqual([record?.knots.map(({ name }) => name), record?.work], [["policy"], undefined]);
  });

  test("what cannot be read of the changed source is told with the comparison, and what could not be read before is not", async (t) => {
    const { root, selection } = await checkout(t);
    const lacking = (name: string, text: string) =>
      text
        .replace("const outgoing", `const ${name} = reader<() => string>();\nconst outgoing`)
        .replace("requirements: { outgoing", `requirements: { outgoing, ${name}`);
    const before = lacking("first", source.replace("import { command", "import { reader, command"));
    await writeFile(join(root, "app.ts"), before);
    const chat = { directory: root, ...selection };
    const { graph, reference } = await reading(chat);
    const decisions: Decision[] = [
      { status: "modify", identities: [reference("command", "handler")], does: "Reads more." },
    ];
    const { planId } = await studio.submit({ ...chat, graph, decisions }, signal);
    const plan = { directory: root, planId: planId! };
    await studio.start(plan, signal);
    await writeFile(join(root, "app.ts"), before.replace("return 1;", "return 2;"));
    assert.deepEqual((await studio.compare({ ...plan, step: "wire" }, signal)).problems, []);
    await writeFile(join(root, "app.ts"), lacking("second", before));
    const { problems } = await studio.compare({ ...plan, step: "end" }, signal);
    const at = (await readFile(join(root, "app.ts"), "utf8"))
      .split("\n")
      .findIndex((line) => line.includes("const second"));
    const told = texts.located(texts.analysis.runtimeBinding("reader<() => string>()"), "app.ts", at + 1);
    assert.deepEqual(problems, [told]);
    // The page goes to where it is.
    const { comparison } = (await planned())!;
    assert.deepEqual(comparison?.problems, problems);
    assert.deepEqual(comparison?.places?.[told], { path: join(await realpath(root), "app.ts"), line: at + 1 });
  });

  test("the graph that a plan was started on tells what could not be read of it, also as it was kept before", async (t) => {
    const { root, selection } = await checkout(t);
    const text = source
      .replace("import { command", "import { reader, command")
      .replace("const outgoing", "const first = reader<() => string>();\nconst outgoing")
      .replace("requirements: { outgoing", "requirements: { outgoing, first");
    await writeFile(join(root, "app.ts"), text);
    const chat = { directory: root, ...selection };
    const { graph, reference } = await reading(chat);
    const decisions: Decision[] = [{ status: "modify", identities: [reference("guard", "policy")], does: "Refuses." }];
    const plan = { directory: root, planId: (await studio.submit({ ...chat, graph, decisions }, signal)).planId! };
    await studio.start(plan, signal);
    const at = text.split("\n").findIndex((line) => line.includes("const first")) + 1;
    const told = texts.located(texts.analysis.runtimeBinding("reader<() => string>()"), "app.ts", at);
    const problemsOf = async () => (await studio.read(plan, signal)).split("\n").filter((line) => line === `- ${told}`);
    assert.equal((await problemsOf()).length, 1);
    const plans = new PlanStore(await realpath(root));
    const kept = (await plans.kept(plan.planId, "baseline.json")) as Analysis;
    await plans.keep(plan.planId, "baseline.json", { ...kept, graph: { ...kept.graph, problems: [told] } });
    assert.equal((await problemsOf()).length, 1);
  });

  test("a chat that reads the graph without a plan is told the other plans that are open, and those that cannot be read", async (t) => {
    const { root, selection } = await checkout(t);
    const chat = { directory: root, ...selection };
    const { graph, reference } = await reading(chat);
    const decisions: Decision[] = [{ status: "modify", identities: [reference("guard", "policy")], does: "Refuses." }];
    const ids: string[] = [];
    for (const title of ["Refusing", "Broken"]) {
      ids.push((await studio.submit({ ...chat, graph, title, decisions }, signal)).planId!);
    }
    const [open, broken] = ids as [string, string];
    await writeFile(join(new PlanStore(root).folder(broken), "plan.json"), "{}");
    const { text } = await reading(chat);
    assert.match(text, new RegExp(`${open}.*Refusing`));
    assert.match(text, new RegExp(`cannot be read:\\n- ${broken}`));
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
    const { planId } = await studio.show({ ...chat, graph, title: "Answer", steps }, signal);
    const plan = { directory: root, planId: planId! };
    await assert.rejects(studio.start(plan, signal), { message: texts.plans.none });
    const shown = await planned();
    assert.equal(shown?.id, planId);
    assert.deepEqual([shown?.knots, shown?.flow?.steps.map(({ text }) => text)], [[], steps.map(({ text }) => text)]);
    // The plan that follows keeps the selection, and a flow over it names the knots that it adds.
    await studio.submit({ ...plan, graph, decisions: closing(reference("app", JSON.stringify(app))) }, signal);
    await studio.show({ ...plan, graph, title: "Close", steps: [{ knot: "close", text: "Closes it." }] }, signal);
    const both = await planned();
    assert.deepEqual([both?.knots.length, both?.flow?.steps[0]?.knot], [4, "close"]);
    assert.deepEqual(
      await studio.show({ ...plan, graph, title: "Lost", steps: [{ knot: "ghost", text: "Nowhere." }] }, signal),
      {
        findings: [texts.plan.unknownIdentity("ghost")],
      },
    );
  });

  test("a flow is of the graph that the chat read: once that is another, a reference is not taken for the knot that has it now", async (t) => {
    const { root, selection } = await checkout(t);
    const chat = { directory: root, ...selection };
    const before = await reading(chat);
    const steps = [{ knot: before.reference("command", "handler"), text: "It answers." }];
    await writeFile(join(root, "app.ts"), source.replace("guards: { access: policy }, ", ""));
    const flow = { ...chat, title: "Answer", steps };
    assert.deepEqual(await studio.show({ ...flow, graph: before.graph }, signal), {
      findings: [texts.plan.graphChanged],
    });
    assert.equal(await planned(), undefined);
  });

  test("a flow leaves the plan as it is: one that is done, and one that is of another graph than the flow", async (t) => {
    const { root, made } = await containerCheckouts(t, "two");
    const chat = { directory: root, ...made.users };
    const { graph, reference } = await reading(chat);
    const decisions: Decision[] = [
      { status: "modify", identities: [reference("command", "handler")], does: "Answers with another number." },
    ];
    const { planId } = await studio.submit({ ...chat, graph, decisions }, signal);
    const plan = { directory: root, planId: planId! };
    const flow = { title: "Answer", steps: [{ knot: "handler", text: "Answers." }] };
    const before = (await planned())!;

    const other = await reading({ directory: root, ...made.workers });
    await studio.show({ ...plan, ...made.workers, graph: other.graph, ...flow }, signal);
    const shown = (await studio.presentation())!;
    assert.deepEqual(shown.selection, made.workers);
    assert.deepEqual(
      [shown.plan?.selection, shown.plan?.knots, shown.plan?.flow?.selection],
      [made.users, before.knots, made.workers],
    );

    await studio.start(plan, signal);
    await writeFile(join(root, "app.ts"), twoLaunches.replace("return 1;", "return 2;"));
    const compared = await studio.compare({ ...plan, step: "end" }, signal);
    assert.equal(compared.done, true, JSON.stringify(compared));
    const done = (await planned())!;
    await studio.show({ ...plan, graph: (await reading(plan)).graph, ...flow }, signal);
    const after = (await planned())!;
    assert.deepEqual([after.done, after.knots, after.comparison], [true, done.knots, done.comparison]);
    assert.deepEqual([after.flow?.title, after.flow?.selection], ["Answer", undefined]);
  });

  test("what an exposure gives is asked for once the body that says it is written", async (t) => {
    const { root, selection } = await checkout(t);
    const chat = { directory: root, ...selection };
    const { graph, reference } = await reading(chat);
    const decisions = closing(reference("app", JSON.stringify(app))).map((decision) =>
      decision.status === "new" && decision.kind === "expose"
        ? { ...decision, contract: { output: "string" } }
        : decision,
    );
    const { planId, findings } = await studio.submit({ ...chat, graph, decisions }, signal);
    assert.equal(findings, undefined);
    const plan = { directory: root, planId: planId! };
    await studio.start(plan, signal);
    await writeFile(join(root, "app.ts"), closed('throw new Error("Not implemented: close");'));
    assert.deepEqual((await studio.compare({ ...plan, step: "wire" }, signal)).missing, []);
    assert.equal((await studio.compare({ ...plan, step: "end" }, signal)).missing.length, 1);
    await writeFile(join(root, "app.ts"), closed("return input.id;"));
    assert.equal((await studio.compare({ ...plan, step: "end" }, signal)).done, true);
  });

  test("a plan that is done stays so when its wiring alone is compared, until the wiring is another", async (t) => {
    const { root, selection } = await checkout(t);
    const chat = { directory: root, ...selection };
    const { graph, reference } = await reading(chat);
    const decisions: Decision[] = [
      { status: "modify", identities: [reference("command", "handler")], does: "Answers with another number." },
    ];
    const plan = { directory: root, planId: (await studio.submit({ ...chat, graph, decisions }, signal)).planId! };
    await studio.start(plan, signal);
    const written = source.replace("return 1;", "return 2;");
    await writeFile(join(root, "app.ts"), written);
    assert.equal((await studio.compare({ ...plan, step: "end" }, signal)).done, true);

    const wired = await studio.compare({ ...plan, step: "wire" }, signal);
    assert.deepEqual([wired.agreed, wired.done], [true, true]);
    assert.equal((await studio.presentation())?.progress, undefined);

    await writeFile(join(root, "app.ts"), written.replace("requirements: { outgoing", "requirements: { "));
    const other = await studio.compare({ ...plan, step: "wire" }, signal);
    assert.deepEqual([other.agreed, other.done], [false, false]);
  });

  test("a flow calls a knot what the graph calls it, whatever another knot requires it as", async (t) => {
    const { root, selection } = await checkout(t);
    await writeFile(
      join(root, "app.ts"),
      source
        .replace(
          "const endpoint",
          "const outer = command()({ requirements: { answer: handler }, run() {} });\nconst endpoint",
        )
        .replace("access: policy }, handler }", "access: policy }, handler: outer }"),
    );
    const chat = { directory: root, ...selection };
    const { text, graph, reference } = await reading(chat);
    assert.match(text, /command handler @app\.ts:5 /);
    const { planId, findings } = await studio.show(
      { ...chat, graph, title: "Answer", steps: [{ knot: "handler", text: "It answers." }] },
      signal,
    );
    assert.deepEqual(findings, undefined);
    assert.ok(planId);
    const steps = async () => (await planned())?.flow?.steps.map(({ knot }) => knot);
    const byName = await steps();
    await studio.show(
      {
        ...chat,
        graph,
        planId,
        title: "Answer",
        steps: [{ knot: reference("command", "handler"), text: "It answers." }],
      },
      signal,
    );
    assert.deepEqual(byName, await steps());
  });

  test("the page shows the chat that used Studio last, with its folder and its plan, whichever server it did it through", async (t) => {
    const [first, second] = [await checkout(t), await checkout(t)];
    const [here, there] = [first, second].map(({ root, selection }) => ({ directory: root, ...selection }));
    const [one, two] = [await realpath(first.root), await realpath(second.root)];
    const { graph, reference } = await reading(here!);
    assert.deepEqual(await studio.presentation(), { directory: one, selection: first.selection });
    const submit = async (title: string, chat: Parameters<Studio["read"]>[0]) =>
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
