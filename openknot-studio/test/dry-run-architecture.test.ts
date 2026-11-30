import type { DryRun } from "../src/dry-run.ts";
import {
  source,
  changePolicy,
  git,
  checkout,
  policyCard,
  patchOf,
  rename,
  wire,
  cards,
  implement,
} from "./fixtures/dry-run.ts";
import { connectStudioIn } from "./fixtures/workspace.ts";
import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";

/** Adds a command and an exposure that serves it, and the exposure to the app. */
const addRename = (root: string) =>
  patchOf(root, (text) => wire(text.replace("const receiver", `${rename}const receiver`)));

const proposeCards = async (dryRun: DryRun, selection: { applicationId: string }, list: readonly unknown[] = cards) => {
  const result = await dryRun.proposeArchitecture(selection, "Rename a role", list as never);
  assert.ok("report" in result, JSON.stringify(result));
  return result.report;
};

test("cards of an architecture are checked against the graph and stored as the proposal of the selection", async (t) => {
  const { dryRun, selection } = await checkout(t);

  const report = await proposeCards(dryRun, selection);

  assert.equal(report.status, "proposed");
  assert.equal(report.phase, "architecture");
  assert.equal(report.summary, "Rename a role");
  assert.deepEqual(
    report.architecture?.cards.map(({ action, kind, name }) => [action, kind, name]),
    [
      ["add", "command", "rename"],
      ["add", "expose", "renameEndpoint"],
      ["modify", "app", "App"],
    ],
  );
  // A card of an existing node has the identity that the graph gives it; a link ends at a card or at a node.
  assert.ok(report.architecture?.cards[2]?.target?.identity);
  assert.deepEqual(report.architecture?.cards[1]?.links, [{ relation: "handler", to: { card: "rename" } }]);
  assert.deepEqual(dryRun.status(selection), report);
  // Another architecture replaces it.
  const second = await proposeCards(dryRun, selection, [cards[0]]);
  assert.notEqual(second.id, report.id);
  assert.equal(dryRun.status(selection).id, second.id);
  assert.deepEqual(dryRun.status({ applicationId: "static:app:other.ts:app:1" }), { status: "none" });
});

test("cards that are not valid are told by field, and nothing is stored", async (t) => {
  const { dryRun, selection } = await checkout(t);
  const kept = await proposeCards(dryRun, selection, [cards[0]]);
  const handler = { kind: "command", name: "handler" };
  const invalid = async (list: Record<string, unknown>[], field: string, message: RegExp) => {
    const result = await dryRun.proposeArchitecture(selection, "", list as never);
    assert.ok("errors" in result, field);
    assert.ok(
      result.errors.some((error) => error.field === field && message.test(error.message)),
      JSON.stringify(result.errors),
    );
    // The architecture that was stored stays.
    assert.equal(dryRun.status(selection).id, kept.id);
  };
  const add = { action: "add", kind: "command", name: "audit", description: "d" };
  const remove = {
    action: "remove",
    kind: "guard",
    name: "policy",
    description: "d",
    target: { kind: "guard", name: "policy" },
  };

  await invalid([{ ...add, kind: "widget" }], "cards[0].kind", /Unknown kind widget/);
  await invalid([{ ...add, kind: "app" }], "cards[0].kind", /not a node that a patch adds/);
  await invalid(
    [{ ...add, links: [{ to: handler, relation: "frobnicates" }] }],
    "cards[0].links[0].relation",
    /Unknown relation/,
  );
  await invalid([{ ...add, links: [{ to: "ghost", relation: "handler" }] }], "cards[0].links[0].to", /No other card/);
  await invalid(
    [{ ...add, links: [{ to: { kind: "command", name: "ghost" }, relation: "handler" }] }],
    "cards[0].links[0].to",
    /No such node/,
  );
  await invalid([{ ...add, name: "handler" }], "cards[0].name", /already has command handler/);
  await invalid([{ ...add, name: "not a name" }], "cards[0].name", /declaration in code/);
  await invalid([{ ...add, target: handler }], "cards[0].target", /no target/);
  await invalid(
    [{ ...remove, kind: "command", name: "ghost", target: { kind: "command", name: "ghost" } }],
    "cards[0].target",
    /No such node/,
  );
  await invalid([{ ...remove, action: "modify", target: undefined }], "cards[0].target", /existing node/);
  await invalid([{ ...remove, name: "handler", target: handler }], "cards[0].kind", /of kind command/);
  await invalid([add, add], "cards[1].name", /Another card is named audit/);
  // A relation that the graph does not make between these kinds can never be seen in a patch's graph.
  await invalid(
    [{ ...add, links: [{ to: { kind: "guard", name: "policy" }, relation: "handler" }] }],
    "cards[0].links[0].relation",
    /does not link a command to a guard by handler/,
  );
  // A node that has no identity cannot be named by a card: nothing could tell it from another in the patch's graph.
  await invalid(
    [
      {
        ...remove,
        kind: "unit-of-work",
        name: "defaultUnitOfWork",
        target: { kind: "unit-of-work", name: "defaultUnitOfWork" },
      },
    ],
    "cards[0].target",
    /no identity/,
  );
  // Two cards of one node, and a link to a node that another card removes.
  await invalid([remove, { ...remove, action: "modify" }], "cards[1].target", /Another card has this node/);
  await invalid(
    [
      remove,
      {
        action: "add",
        kind: "expose",
        name: "other",
        description: "d",
        links: [{ to: { kind: "guard", name: "policy" }, relation: "guards" }],
      },
    ],
    "cards[1].links[0].to",
    /A card removes this node/,
  );
  const duplicated = await dryRun.proposeArchitecture(selection, "", [add, add] as never);
  assert.ok("errors" in duplicated && duplicated.errors.some(({ field }) => field === "cards[1].name"));
  assert.equal(dryRun.status(selection).id, kept.id);
});

test("a target that the graph has twice is ambiguous", async (t) => {
  const { root, selection, dryRun } = await checkout(t);
  // Two guards of one name, which two files declare.
  await writeFile(
    join(root, "other.ts"),
    'import { guard } from "@openknot-ts/flow";\nexport const policy = guard()({ run() { return true; } });\n',
  );
  await writeFile(
    join(root, "app.ts"),
    source
      .replace("const receiver", "const second = expose({ guards: { access: other }, handler });\nconst receiver")
      .replace("import { command", 'import { policy as other } from "./other.ts";\nimport { command')
      .replace("inputs: [endpoint, receiver]", "inputs: [endpoint, second, receiver]"),
  );
  git(root, "add", ".");
  git(root, "commit", "--quiet", "-m", "Two guards of one name");
  const ambiguous = {
    action: "remove",
    kind: "guard",
    name: "policy",
    description: "d",
    target: { kind: "guard", name: "policy" },
  };

  const result = await dryRun.proposeArchitecture(selection, "", [ambiguous as never]);

  assert.ok("errors" in result);
  assert.equal(result.errors[0]?.field, "cards[0].target");
  assert.match(result.errors[0]?.message ?? "", /2 nodes .* match/);
  assert.deepEqual(dryRun.status(selection), { status: "none" });
});

test("a patch is proposed for an architecture only when the user approved it", async (t) => {
  const { root, selection, dryRun } = await checkout(t);
  const patch = await addRename(root);
  const proposed = await proposeCards(dryRun, selection);

  await assert.rejects(dryRun.propose(selection, patch, "", proposed.id!), /not approved/);
  await assert.rejects(dryRun.propose(selection, patch, "", "another"), /No such architecture/);
  await assert.rejects(dryRun.approveArchitecture("another"), /No such architecture/);
  assert.equal(dryRun.status(selection).status, "proposed");

  const approved = await dryRun.approveArchitecture(proposed.id!);
  assert.equal(approved.status, "approved");
  assert.equal(dryRun.status(selection).status, "approved");
  const report = await dryRun.propose(selection, patch, "Rename", proposed.id!);
  assert.equal(report.phase, "implementation");
  assert.equal(report.architecture?.id, proposed.id);
  // The architecture stays approved for a patch that is proposed again, and another architecture replaces both.
  await dryRun.propose(selection, patch, "Again", proposed.id!);
  assert.equal(dryRun.status(selection).architecture?.status, "approved");
  const next = await proposeCards(dryRun, selection, [cards[0]]);
  assert.equal(dryRun.status(selection).id, next.id);
  await assert.rejects(dryRun.propose(selection, patch, "", proposed.id!), /No such architecture/);
  // A proposal does not outlive the architecture that it was proposed for.
  await assert.rejects(dryRun.apply(report.id!, []), /No such proposal/);
});

test("a patch that conforms to the approved cards is applied", async (t) => {
  const { root, selection, dryRun } = await checkout(t);

  const report = await implement(dryRun, selection, await addRename(root));

  assert.equal(report.status, "ready");
  assert.deepEqual(report.conformance?.missing, []);
  assert.deepEqual(report.conformance?.unexpected, []);
  assert.deepEqual(
    report.conformance?.cards.map(({ name, status }) => [name, status]),
    [
      ["rename", "realised"],
      ["renameEndpoint", "realised"],
      ["App", "realised"],
    ],
  );
  const applied = await dryRun.apply(report.id!, []);
  assert.deepEqual(applied.files, ["app.ts"]);
  assert.match(await readFile(join(root, "app.ts"), "utf8"), /const renameEndpoint = expose/);
});

test("a patch with a command that no card has is not applied, and the refusal names it", async (t) => {
  const { root, selection, dryRun } = await checkout(t);
  const extra =
    "const extra = command()({ run() { return 3; } });\nconst extraListener = listener({ handler: extra });\n";
  const patch = await patchOf(root, (text) =>
    wire(text.replace("const receiver", `${rename}${extra}const receiver`), "renameEndpoint, extraListener"),
  );

  const report = await implement(dryRun, selection, patch);

  assert.deepEqual(report.conformance?.missing, []);
  assert.ok(report.conformance?.unexpected.includes("added command extra (app.ts)"));
  assert.ok(report.conformance?.unexpected.includes("added listener extraListener (app.ts)"));
  // The lines that declare them are unexpected too, where they are.
  assert.ok(report.conformance?.unexpected.some((line) => /^app\.ts:\d+-\d+$/.test(line)));
  await assert.rejects(dryRun.apply(report.id!, []), /does not conform.*Unexpected: .*added command extra/);
  assert.equal(await readFile(join(root, "app.ts"), "utf8"), source);
});

test("a patch that leaves out a card is not applied, and the refusal names it", async (t) => {
  const { root, selection, dryRun } = await checkout(t);
  // The endpoint serves the handler that exists: the command that the cards add is not there.
  const patch = await patchOf(root, (text) =>
    wire(text.replace("const receiver", "const renameEndpoint = expose({ handler });\nconst receiver")),
  );

  const report = await implement(dryRun, selection, patch);

  assert.deepEqual(report.conformance?.missing, [
    "add command rename: the node",
    "add expose renameEndpoint: handler rename",
  ]);
  assert.deepEqual(report.conformance?.unexpected, []);
  assert.deepEqual(
    report.conformance?.cards.map(({ name, status }) => [name, status]),
    [
      ["rename", "missing"],
      ["renameEndpoint", "missing"],
      ["App", "realised"],
    ],
  );
  await assert.rejects(
    dryRun.apply(report.id!, []),
    /does not conform.*Missing: add command rename: the node; add expose renameEndpoint: handler rename/,
  );
  assert.equal(await readFile(join(root, "app.ts"), "utf8"), source);
});

test("a patch changes the code of a node that no card has, or a file that is no node, and is not applied", async (t) => {
  const { root, selection, dryRun } = await checkout(t);
  // The guard is what the card says. The handler's body, and a script, are not.
  const patch = await patchOf(
    root,
    (text) =>
      text
        .replace("return true; } });\nconst outgoing", "return false; } });\nconst outgoing")
        .replace("run() { return 1; } });\nconst endpoint", "run() { return 2; } });\nconst endpoint"),
    { "scripts/deploy.sh": "#!/bin/sh\necho deploy\n" },
  );

  const report = await implement(dryRun, selection, patch, [policyCard]);

  assert.equal(report.status, "ready");
  assert.deepEqual(report.conformance?.missing, []);
  assert.deepEqual(report.conformance?.unexpected, ["app.ts:5 (removed)", "app.ts:5", "scripts/deploy.sh:1-2"]);
  await assert.rejects(
    dryRun.apply(report.id!, ["guard-1"]),
    /Unexpected: app\.ts:5 \(removed\); app\.ts:5; scripts\/deploy\.sh:1-2/,
  );
  assert.equal(await readFile(join(root, "app.ts"), "utf8"), source);
});

test("a modify card is realised by a change of the code of its node, and the patch is applied", async (t) => {
  const { root, selection, dryRun } = await checkout(t);
  const handlerCard = {
    action: "modify",
    kind: "command",
    name: "handler",
    description: "Returns another number.",
    target: { kind: "command", name: "handler" },
  };
  const patch = await patchOf(root, (text) =>
    text.replace("run() { return 1; } });\nconst endpoint", "run() { return 2; } });\nconst endpoint"),
  );

  const report = await implement(dryRun, selection, patch, [handlerCard]);

  assert.deepEqual(report.changes, []);
  assert.deepEqual(report.conformance?.missing, []);
  assert.deepEqual(report.conformance?.unexpected, []);
  assert.deepEqual(report.conformance?.cards[0]?.status, "realised");
  const applied = await dryRun.apply(report.id!, []);
  assert.deepEqual(applied.files, ["app.ts"]);
  assert.match(await readFile(join(root, "app.ts"), "utf8"), /run\(\) \{ return 2; \} \}\);\nconst endpoint/);
});

test("a modify card whose node is not changed is missing", async (t) => {
  const { selection, dryRun } = await checkout(t);
  const handlerCard = {
    action: "modify",
    kind: "command",
    name: "handler",
    description: "Returns another number.",
    target: { kind: "command", name: "handler" },
  };
  // Only the guard changes, which no card says.
  const report = await implement(dryRun, selection, changePolicy, [handlerCard]);

  assert.deepEqual(report.conformance?.missing, ["modify command handler: a change of the node"]);
  assert.deepEqual(report.conformance?.unexpected, [
    "modified guard policy (app.ts)",
    "app.ts:3 (removed)",
    "app.ts:3",
  ]);
  await assert.rejects(dryRun.apply(report.id!, ["guard-1"]), /does not conform/);
});

test("a changed line in a node that a card links to is covered only where it wires the node of a card", async (t) => {
  const { root, selection, dryRun } = await checkout(t);
  // The card adds an exposure that serves the handler that exists: the handler is where the card links to.
  const serve = [
    {
      action: "add",
      kind: "expose",
      name: "ep",
      description: "d",
      links: [{ to: { kind: "command", name: "handler" }, relation: "handler" }],
    },
  ];
  const added = (text: string) => text.replace("const receiver", "const ep = expose({ handler });\nconst receiver");
  const withInput = (text: string) => text.replace("inputs: [endpoint, receiver]", "inputs: [endpoint, receiver, ep]");
  // A change of the handler that does not name the node of a card is not the wiring of it.
  const edited = await patchOf(root, (text) => added(withInput(text)).replace("return 1; }", "return 2; }"));
  const card = await proposeCards(
    dryRun,
    selection,
    [...serve, cards[2]!].map((c, i) => (i ? { ...c, links: [{ to: "ep", relation: "inputs" }] } : c)),
  );
  assert.equal(card.status, "proposed");
  await dryRun.approveArchitecture(card.id!);
  const report = await dryRun.propose(selection, edited, "", card.id!);
  assert.ok(
    report.conformance?.unexpected.some((line) => /^app\.ts:\d+$/.test(line)),
    JSON.stringify(report.conformance),
  );
  assert.deepEqual(report.conformance?.missing, []);
  // The handler's own lines are the ones that are unexpected: the same patch without that edit conforms.
  const wired = await patchOf(root, (text) => added(withInput(text)));
  const fine = await dryRun.propose(selection, wired, "", card.id!);
  assert.deepEqual(fine.conformance?.unexpected, []);
  assert.deepEqual(fine.conformance?.missing, []);
});

test("two nodes that one add card could mean are ambiguous, and are all unexpected", async (t) => {
  const { root, selection, dryRun } = await checkout(t);
  const audit = (n: number) =>
    `import { command } from "@openknot-ts/flow";\nexport const audit = command()({ run() { return ${n}; } });\n`;
  const patch = await patchOf(
    root,
    (text) =>
      text
        .replace(
          "import { command",
          'import { audit as first } from "./a.ts";\nimport { audit as second } from "./b.ts";\nimport { command',
        )
        .replace(
          "const receiver",
          "const one = expose({ handler: first });\nconst two = expose({ handler: second });\nconst receiver",
        )
        .replace("inputs: [endpoint, receiver]", "inputs: [endpoint, receiver, one, two]"),
    { "a.ts": audit(1), "b.ts": audit(2) },
  );

  const report = await implement(dryRun, selection, patch, [
    { action: "add", kind: "command", name: "audit", description: "Audits." },
  ]);

  assert.deepEqual(report.conformance?.missing, ["add command audit: 2 added nodes have this kind and name"]);
  assert.ok(report.conformance?.unexpected.includes("added command audit (a.ts)"));
  assert.ok(report.conformance?.unexpected.includes("added command audit (b.ts)"));
  await assert.rejects(dryRun.apply(report.id!, []), /does not conform.*2 added nodes/);
});

test("a link is made to the node that the card names, and not to another node of the same name", async (t) => {
  const { root, selection, dryRun } = await checkout(t);
  const list = [
    {
      action: "add",
      kind: "expose",
      name: "ep",
      description: "Serves the handler that exists.",
      links: [{ to: { kind: "command", name: "handler" }, relation: "handler" }],
    },
    {
      action: "modify",
      kind: "app",
      name: "App",
      description: "Takes it.",
      target: { kind: "app", name: "App" },
      links: [{ to: "ep", relation: "inputs" }],
    },
  ];
  // The exposure serves a command that is named handler too, which another file declares.
  const patch = await patchOf(
    root,
    (text) =>
      text
        .replace("import { command", 'import { handler as other } from "./b.ts";\nimport { command')
        .replace("const receiver", "const ep = expose({ handler: other });\nconst receiver")
        .replace("inputs: [endpoint, receiver]", "inputs: [endpoint, receiver, ep]"),
    {
      "b.ts":
        'import { command } from "@openknot-ts/flow";\nexport const handler = command()({ run() { return 9; } });\n',
    },
  );

  const report = await implement(dryRun, selection, patch, list);

  assert.deepEqual(
    report.conformance?.cards.map(({ name, status }) => [name, status]),
    [
      ["ep", "missing"],
      ["App", "realised"],
    ],
  );
  assert.deepEqual(report.conformance?.missing, ["add expose ep: handler handler"]);
  assert.ok(report.conformance?.unexpected.includes("added command handler (b.ts)"));
  await assert.rejects(dryRun.apply(report.id!, []), /does not conform/);
});

/** The cards and the patch of a command that a new file declares, an exposure that serves it, and the app that takes the exposure. */
const auditCards = [
  { action: "add", kind: "command", name: "audit", description: "Audits." },
  {
    action: "add",
    kind: "expose",
    name: "auditEndpoint",
    description: "Serves the audit.",
    links: [{ to: "audit", relation: "handler" }],
  },
  {
    action: "modify",
    kind: "app",
    name: "App",
    description: "Takes the endpoint.",
    target: { kind: "app", name: "App" },
    links: [{ to: "auditEndpoint", relation: "inputs" }],
  },
] as const;

const auditFile =
  'import { command } from "@openknot-ts/flow";\nexport const audit = command()({ run() { return 3; } });\n';

const auditPatch = (root: string, imports = "", extra: Record<string, string> = { "audit.ts": auditFile }) =>
  patchOf(
    root,
    (text) =>
      text
        .replace("\nconst policy", `\nimport { audit } from "./audit.ts";\n${imports}const policy`)
        .replace("const receiver", "const auditEndpoint = expose({ handler: audit });\nconst receiver")
        .replace("inputs: [endpoint, receiver]", "inputs: [endpoint, receiver, auditEndpoint]"),
    extra,
  );

test("a node that a new file declares conforms with the imports and exports that put it in its place, and is applied", async (t) => {
  const { root, selection, dryRun } = await checkout(t);

  const report = await implement(dryRun, selection, await auditPatch(root), auditCards);

  assert.equal(report.status, "ready");
  assert.deepEqual(report.conformance?.missing, []);
  assert.deepEqual(report.conformance?.unexpected, []);
  assert.deepEqual(
    report.files?.map(({ path }) => path),
    ["app.ts", "audit.ts"],
  );
  await dryRun.apply(report.id!, []);
  assert.equal(await readFile(join(root, "audit.ts"), "utf8"), auditFile);
  assert.match(
    await readFile(join(root, "app.ts"), "utf8"),
    /^import .*\nimport \{ command.*\nimport \{ audit \} from "\.\/audit\.ts";\n/,
  );
});

test("an import or an export that names no node of a card, and that no node of a card uses, is unexpected", async (t) => {
  const { root, selection, dryRun } = await checkout(t);
  // An import that nothing of the cards uses, in the file that wires, and another in the new file.
  const extra = `import { query } from "@openknot-ts/flow";\n`;
  const unrelated = await implement(dryRun, selection, await auditPatch(root, extra), auditCards);
  assert.deepEqual(unrelated.conformance?.missing, []);
  assert.deepEqual(unrelated.conformance?.unexpected, ["app.ts:3-4"]);
  await assert.rejects(dryRun.apply(unrelated.id!, []), /Unexpected: app\.ts:3-4/);

  // A name that the new file exports, and that the wiring file imports, is no node of a card.
  const helper = `${auditFile}export const helper = 1;\n`;
  const other = await implement(
    dryRun,
    selection,
    await auditPatch(root, `import { helper } from "./audit.ts";\n`, { "audit.ts": helper }),
    auditCards,
  );
  assert.deepEqual(other.conformance?.missing, []);
  assert.deepEqual(other.conformance?.unexpected, ["app.ts:3-4", "audit.ts:2-3"]);
  await assert.rejects(dryRun.apply(other.id!, []), /Unexpected: app\.ts:3-4; audit\.ts:2-3/);
  assert.equal(await readFile(join(root, "app.ts"), "utf8"), source);
});

test("an architecture whose cards mean something else in the graph now is not implemented", async (t) => {
  const { root, selection, dryRun } = await checkout(t);
  const patch = await addRename(root);
  const proposed = await proposeCards(dryRun, selection);
  await dryRun.approveArchitecture(proposed.id!);
  // The workspace changed after the user approved: the node that the first card adds is there already.
  await writeFile(join(root, "app.ts"), wire(source.replace("const receiver", `${rename}const receiver`)));

  await assert.rejects(dryRun.propose(selection, patch, "", proposed.id!), /no longer means what it meant/);
  assert.equal(dryRun.status(selection).status, "approved");
});

test("an architecture that was approved is checked against the graph that it was proposed for", async (t) => {
  const { root, selection, dryRun } = await checkout(t);
  const guarded = [policyCard];
  const proposed = await proposeCards(dryRun, selection, guarded);
  await dryRun.approveArchitecture(proposed.id!);
  await writeFile(
    join(root, "app.ts"),
    source.replace("const policy = guard", "const strict = guard").replace("access: policy", "access: strict"),
  );

  await assert.rejects(dryRun.propose(selection, changePolicy, "", proposed.id!), /no longer means what it meant/);
});

test("the turns of a selection are taken one after another, and a proposal is applied once", async (t) => {
  const { root, selection, dryRun } = await checkout(t);
  const patch = await addRename(root);
  const proposed = await proposeCards(dryRun, selection);
  await dryRun.approveArchitecture(proposed.id!);

  // The dry run is under way when the cards are proposed again: the dry run ends first, and the new cards replace it.
  const [report, next] = await Promise.all([
    dryRun.propose(selection, patch, "", proposed.id!),
    dryRun.proposeArchitecture(selection, "Again", [cards[0]] as never),
  ]);
  assert.ok("report" in next);
  assert.equal(report.phase, "implementation");
  assert.equal(dryRun.status(selection).id, next.report.id);
  await assert.rejects(dryRun.apply(report.id!, []), /No such proposal/);

  // Two applies of one proposal: one applies it, the other is told that it is no more.
  await dryRun.approveArchitecture((await proposeCards(dryRun, selection)).id!);
  const second = await dryRun.propose(selection, patch, "", dryRun.status(selection).id!);
  const settled = await Promise.allSettled([dryRun.apply(second.id!, []), dryRun.apply(second.id!, [])]);
  assert.deepEqual(settled.map(({ status }) => status).sort(), ["fulfilled", "rejected"]);
  const refused = settled.find(({ status }) => status === "rejected");
  assert.match(String((refused as PromiseRejectedResult).reason), /No such proposal/);
  assert.match(await readFile(join(root, "app.ts"), "utf8"), /const renameEndpoint = expose/);
});

test("the tools propose an architecture, approve it, and propose and apply the patch that conforms to it", async (t) => {
  const { root, selection } = await checkout(t);
  const { client, errors } = await connectStudioIn(root);
  t.after(() => client.close());
  const call = (name: string, args: Record<string, unknown>) => client.callTool({ name, arguments: args });

  const invalid = await call("blueprint_propose_architecture", {
    ...selection,
    summary: "",
    cards: [{ ...cards[0], kind: "widget" }],
  });
  assert.equal(invalid.isError, true);
  assert.deepEqual(
    (invalid.structuredContent as { errors: { field: string }[] }).errors.map(({ field }) => field),
    ["cards[0].kind"],
  );
  assert.deepEqual((await call("blueprint_status", selection)).structuredContent, { status: "none" });

  const proposed = (await call("blueprint_propose_architecture", { ...selection, summary: "Rename", cards }))
    .structuredContent as { id: string; status: string; phase: string };
  assert.deepEqual([proposed.status, proposed.phase], ["proposed", "architecture"]);
  const patch = await addRename(root);
  const unapproved = await call("blueprint_propose", { ...selection, patch, summary: "", architecture: proposed.id });
  assert.equal(unapproved.isError, true);
  assert.match(JSON.stringify(unapproved.content), /not approved/);
  // A patch is for an architecture: the tool does not take one without.
  const bare = await call("blueprint_propose", { ...selection, patch, summary: "" });
  assert.equal(bare.isError, true);

  const approved = await call("blueprint_approve_architecture", { id: proposed.id });
  assert.equal((approved.structuredContent as { status: string }).status, "approved");
  const report = (
    await call("blueprint_propose", { ...selection, patch, summary: "Rename", architecture: proposed.id })
  ).structuredContent as { id: string; status: string; conformance: { missing: string[]; unexpected: string[] } };
  assert.equal(report.status, "ready");
  assert.deepEqual([report.conformance.missing, report.conformance.unexpected], [[], []]);
  const applied = await call("blueprint_apply", { id: report.id, approvedGuards: [] });
  assert.equal(applied.isError, undefined);
  assert.match(await readFile(join(root, "app.ts"), "utf8"), /const renameEndpoint = expose/);
  assert.deepEqual(errors, []);
});
