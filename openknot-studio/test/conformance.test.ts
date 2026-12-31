import type { Graph } from "../src/graph.ts";
import { texts } from "../src/texts/index.ts";
import { appInputs, checkout, knots, patchApp, rename, source, wire } from "./fixtures/app.ts";
import { checkout as checkoutOf, git, judge, patchOf, strays } from "./fixtures/conformance.ts";
import { applicationGraph, containerSelections } from "./fixtures/containers.ts";
import { policyKnot, resolveIn } from "./fixtures/plan.ts";
import type { PlannedKnot } from "./fixtures/plan.ts";
import assert from "node:assert/strict";
import { mkdir, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";

/** The guard of the app is flipped, which the policy knot covers. */
const flipPolicy = (text: string) =>
  text.replace("return true; } });\nconst outgoing", "return false; } });\nconst outgoing");

const graphOf = async (root: string, applicationId: string) => {
  const { structuredContent } = await applicationGraph(root, applicationId);
  assert.ok("descriptionGraph" in structuredContent);
  return structuredContent.descriptionGraph as Graph;
};

test("the architecture resolver reports invalid knots by their place", async (t) => {
  const { root, selection } = await checkout(t);
  const graph = await graphOf(root, selection.applicationId);
  const handler = { kind: "command", name: "handler" };
  const invalid = (list: Record<string, unknown>[], knot: number, message: RegExp) => {
    const result = resolveIn(graph, list as never);
    assert.ok("errors" in result, String(message));
    assert.ok(
      result.errors.some((error) => error.knot === knot && "message" in error && message.test(error.message)),
      JSON.stringify(result.errors),
    );
  };
  const add = { action: "add", kind: "command", name: "audit", description: "d" };
  const remove = {
    action: "remove",
    kind: "guard",
    name: "policy",
    description: "d",
    target: { kind: "guard", name: "policy" },
  };

  invalid([{ ...add, kind: "widget" }], 0, /Unknown kind widget/);
  invalid([{ ...add, kind: "app" }], 0, /not a node that a patch adds/);
  invalid([{ ...add, links: [{ to: handler, relation: "frobnicates" }] }], 0, /Unknown relation/);
  invalid([{ ...add, links: [{ to: "ghost", relation: "handler" }] }], 0, /No other knot/);
  invalid([{ ...add, links: [{ to: { kind: "command", name: "ghost" }, relation: "handler" }] }], 0, /No such node/);
  invalid([{ ...add, name: "handler" }], 0, /already has command handler/);
  invalid([{ ...add, name: "not a name" }], 0, /declaration in code/);
  invalid([{ ...add, target: handler }], 0, /no target/);
  invalid(
    [{ ...remove, kind: "command", name: "ghost", target: { kind: "command", name: "ghost" } }],
    0,
    /No such node/,
  );
  invalid([{ ...remove, action: "modify", target: undefined }], 0, /existing node/);
  invalid([{ ...remove, name: "handler", target: handler }], 0, /of kind command/);
  invalid([add, add], 1, /Another knot is named audit/);
  // A relation that the graph does not make between these kinds can never be seen in a patch's graph.
  invalid(
    [{ ...add, links: [{ to: { kind: "guard", name: "policy" }, relation: "handler" }] }],
    0,
    /does not link a command to a guard by handler/,
  );
  // Two knots of one node, and a link to a node that another knot removes.
  invalid([remove, { ...remove, action: "modify" }], 1, /Another knot has this node/);
  invalid(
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
    1,
    /A knot removes this node/,
  );
});

test("a patch that makes the knots conforms", async (t) => {
  const { root, selection } = await checkout(t);

  const report = await judge(
    root,
    selection,
    await patchApp(root, (text) => wire(text.replace("const receiver", `${rename}const receiver`))),
    knots,
  );

  assert.deepEqual(report.conformance.missing, []);
  assert.deepEqual(strays(report.conformance), []);
  assert.deepEqual(
    report.conformance.knots.map(({ name, status }) => [name, status]),
    [
      ["rename", "realised"],
      ["renameEndpoint", "realised"],
      ["app.ts · (module)", "realised"],
    ],
  );
});

test("a patch with a command that no knot has is told by its name", async (t) => {
  const { root, selection } = await checkout(t);
  const extra =
    "const extra = command()({ run() { return 3; } });\nconst extraListener = listener({ handler: extra });\n";
  const patch = await patchApp(root, (text) =>
    wire(text.replace("const receiver", `${rename}${extra}const receiver`), "renameEndpoint, extraListener"),
  );

  const report = await judge(root, selection, patch, knots);

  assert.deepEqual(report.conformance.missing, [
    "modify app app.ts · (module) (app.ts): inputs extraListener, which is not in the plan",
  ]);
  assert.ok(strays(report.conformance).includes("added command extra (app.ts)"));
  assert.ok(strays(report.conformance).includes("added listener extraListener (app.ts)"));
  // The lines that declare them are unexpected too, where they are.
  assert.ok(strays(report.conformance).some((line) => /^app\.ts:\d+-\d+$/.test(line)));
});

test("a patch that leaves out a knot says so", async (t) => {
  const { root, selection } = await checkout(t);
  // The endpoint serves the handler that exists: the command that the knots add is not there.
  const patch = await patchApp(root, (text) =>
    wire(text.replace("const receiver", "const renameEndpoint = expose({ handler });\nconst receiver")),
  );

  const report = await judge(root, selection, patch, knots);

  assert.deepEqual(report.conformance.missing, [
    "add command rename: the node",
    "add expose renameEndpoint: handler rename",
    "add expose renameEndpoint: handler handler, which is not in the plan",
  ]);
  assert.deepEqual(strays(report.conformance), []);
  assert.deepEqual(
    report.conformance.knots.map(({ name, status }) => [name, status]),
    [
      ["rename", "missing"],
      ["renameEndpoint", "missing"],
      ["app.ts · (module)", "realised"],
    ],
  );
});

test("a patch changes the code of a node that no knot has, or a file that is no node: it is outside the plan", async (t) => {
  const { root, selection } = await checkout(t);
  // The guard is what the knot says. The handler's body, and a script, are not.
  const patch = await patchApp(
    root,
    (text) =>
      text
        .replace("return true; } });\nconst outgoing", "return false; } });\nconst outgoing")
        .replace("run() { return 1; } });\nconst endpoint", "run() { return 2; } });\nconst endpoint"),
    { "scripts/deploy.sh": "#!/bin/sh\necho deploy\n" },
  );

  const report = await judge(root, selection, patch, [policyKnot]);

  assert.deepEqual(report.conformance.missing, []);
  assert.deepEqual(strays(report.conformance), ["app.ts:5 (removed)", "app.ts:5", "scripts/deploy.sh:1-2"]);
});

test("a modify knot is realised by a change of the code of its node", async (t) => {
  const { root, selection } = await checkout(t);
  const handlerKnot = {
    action: "modify",
    kind: "command",
    name: "handler",
    description: "Returns another number.",
    target: { kind: "command", name: "handler" },
  };
  const patch = await patchApp(root, (text) =>
    text.replace("run() { return 1; } });\nconst endpoint", "run() { return 2; } });\nconst endpoint"),
  );

  const report = await judge(root, selection, patch, [handlerKnot]);

  assert.deepEqual(report.conformance.missing, []);
  assert.deepEqual(strays(report.conformance), []);
  assert.deepEqual(report.conformance.knots[0]?.status, "realised");
});

test("a knot that the plan renames is realised by its new name, and what uses it is as it was but for the lines that name it", async (t) => {
  const { root, selection } = await checkout(t);
  const renaming = {
    action: "modify",
    kind: "command",
    name: "handler",
    renamed: "answerCommand",
    description: "Its name says what it does.",
    target: { kind: "command", name: "handler" },
  };
  // Nothing is renamed: the change of the declaration is not the name that it was to get.
  const other = await judge(root, selection, await patchApp(root, (text) => text.replace("return 1;", "return 2;")), [
    renaming,
  ]);
  assert.deepEqual(other.conformance.missing, ["modify command handler (app.ts): its new name answerCommand"]);

  const patch = await patchApp(root, (text) =>
    text
      .replace("const handler = command", "const answerCommand = command")
      .replaceAll(/\bhandler \}/g, "handler: answerCommand }"),
  );
  const report = await judge(root, selection, patch, [renaming]);
  assert.deepEqual(report.conformance.missing, []);
  assert.deepEqual(report.conformance.unexpected, []);
  assert.deepEqual(report.guards, []);
});

test("a knot that its tag names is renamed in the code, where its tag stays as it is", async (t) => {
  const tagged = `import { defineApplication, runApplication } from "@openknot-ts/wire";
import { command, expose } from "@openknot-ts/flow";
const defineAccess = (tag: string) => {
  const assign = command()({ tag: \`\${tag}.assign\`, run() { return 1; } });
  return { commands: { assign } };
};
const access = defineAccess("access");
const nightly = command()({ requirements: { assign: access.commands.assign }, run() { return 2; } });
const endpoint = expose({ handler: nightly });
runApplication(defineApplication({ inputs: [endpoint] }));
`;
  const { root, selection } = await checkoutOf(t, {}, tagged);
  const renaming = {
    action: "modify",
    kind: "command",
    name: "access.assign",
    renamed: "assignCommand",
    description: "Its name says what it is.",
    target: { kind: "command", name: "access.assign" },
  };
  const patch = await patchOf(root, (text) => text.replaceAll(/\bassign\b(?!`)/g, "assignCommand"), tagged);
  const report = await judge(root, selection, patch, [renaming]);
  assert.deepEqual(report.conformance.missing, []);
  assert.deepEqual(report.conformance.unexpected, []);

  const kept = await patchOf(root, (text) => text.replace("return 1;", "return 3;"), tagged);
  const other = await judge(root, selection, kept, [renaming]);
  assert.deepEqual(other.conformance.missing, ["modify command access.assign (app.ts): its new name assignCommand"]);
});

test("a link that the plan drops and the code keeps is told, and so is one that the code has besides the plan", async (t) => {
  const { root, selection } = await checkout(t);
  const answers = (links?: PlannedKnot["links"]): PlannedKnot => ({
    action: "modify",
    kind: "command",
    name: "handler",
    description: "Answers with another number.",
    target: { kind: "command", name: "handler" },
    ...(links ? { links } : {}),
  });
  const other = (text: string) => text.replace("return 1;", "return 2;");
  const { missing, unplannedLink } = texts.architecture;
  const told = [missing("modify", "command", "handler", unplannedLink("requirements", "outgoing"), "app.ts")];

  const kept = await judge(root, selection, await patchApp(root, other), [answers([])]);
  assert.deepEqual(kept.conformance.missing, told);
  const dropped = await patchApp(root, (text) => other(text).replace("requirements: { outgoing }, ", ""));
  assert.deepEqual((await judge(root, selection, dropped, [answers([])])).conformance.missing, []);

  const added = await patchApp(root, (text) =>
    other(text)
      .replace("requirements: { outgoing }", "requirements: { outgoing, more }")
      .replace("const handler", "const more = publisher<string>();\nconst handler"),
  );
  assert.deepEqual((await judge(root, selection, added, [answers()])).conformance.missing, [
    missing("modify", "command", "handler", unplannedLink("requirements", "more"), "app.ts"),
  ]);
});

test("a modify knot whose node is not changed is missing", async (t) => {
  const { root, selection } = await checkout(t);
  const handlerKnot = {
    action: "modify",
    kind: "command",
    name: "handler",
    description: "Returns another number.",
    target: { kind: "command", name: "handler" },
  };
  // Only the guard changes, which no knot says.
  const report = await judge(root, selection, await patchApp(root, flipPolicy), [handlerKnot]);

  assert.deepEqual(report.conformance.missing, ["modify command handler (app.ts): a change of the node"]);
  assert.deepEqual(strays(report.conformance), ["app.ts:3 (removed)", "app.ts:3"]);
});

test("a changed line in a node that a knot links to is covered only where it wires the node of a knot", async (t) => {
  const { root, selection } = await checkout(t);
  // The knot adds an exposure that serves the handler that exists: the handler is where the knot links to.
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
  // A change of the handler that does not name the node of a knot is not the wiring of it.
  const edited = await patchApp(root, (text) => added(withInput(text)).replace("return 1; }", "return 2; }"));
  const planned = [...serve, { ...knots[2], links: [...appInputs, { to: "ep", relation: "inputs" }] }];
  const report = await judge(root, selection, edited, planned);
  assert.ok(
    strays(report.conformance).some((line) => /^app\.ts:\d+$/.test(line)),
    JSON.stringify(report.conformance),
  );
  assert.deepEqual(report.conformance.missing, []);
  // The handler's own lines are the ones that are unexpected: the same patch without that edit conforms.
  const wired = await patchApp(root, (text) => added(withInput(text)));
  const fine = await judge(root, selection, wired, planned);
  assert.deepEqual(strays(fine.conformance), []);
  assert.deepEqual(fine.conformance.missing, []);
});

test("two nodes that one add knot could mean are ambiguous, and are all unexpected", async (t) => {
  const { root, selection } = await checkout(t);
  const audit = (n: number) =>
    `import { command } from "@openknot-ts/flow";\nexport const audit = command()({ run() { return ${n}; } });\n`;
  const patch = await patchApp(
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

  const report = await judge(root, selection, patch, [
    { action: "add", kind: "command", name: "audit", description: "Audits." },
  ]);

  assert.deepEqual(report.conformance.missing, ["add command audit: 2 added nodes have this kind and name"]);
  assert.ok(strays(report.conformance).includes("added command audit (a.ts)"));
  assert.ok(strays(report.conformance).includes("added command audit (b.ts)"));
});

test("a link is made to the node that the knot names, and not to another node of the same name", async (t) => {
  const { root, selection } = await checkout(t);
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
      name: "app.ts · (module)",
      description: "Takes it.",
      target: { kind: "app", name: "app.ts · (module)" },
      links: [...appInputs, { to: "ep", relation: "inputs" }],
    },
  ];
  // The exposure serves a command that is named handler too, which another file declares.
  const patch = await patchApp(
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

  const report = await judge(root, selection, patch, list);

  assert.deepEqual(
    report.conformance.knots.map(({ name, status }) => [name, status]),
    [
      ["ep", "missing"],
      ["app.ts · (module)", "realised"],
    ],
  );
  assert.deepEqual(report.conformance.missing, [
    "add expose ep: handler handler",
    "add expose ep: handler handler, which is not in the plan",
  ]);
  assert.ok(strays(report.conformance).includes("added command handler (b.ts)"));
});

/** The knots and the patch of a command that a new file declares, an exposure that serves it, and the app that takes the exposure. */
const auditKnots = [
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
    name: "app.ts · (module)",
    description: "Takes the endpoint.",
    target: { kind: "app", name: "app.ts · (module)" },
    links: [...appInputs, { to: "auditEndpoint", relation: "inputs" }],
  },
] as const;

const auditFile =
  'import { command } from "@openknot-ts/flow";\nexport const audit = command()({ run() { return 3; } });\n';

const auditPatch = (root: string, imports = "", extra: Record<string, string> = { "audit.ts": auditFile }) =>
  patchApp(
    root,
    (text) =>
      text
        .replace("\nconst policy", `\nimport { audit } from "./audit.ts";\n${imports}const policy`)
        .replace("const receiver", "const auditEndpoint = expose({ handler: audit });\nconst receiver")
        .replace("inputs: [endpoint, receiver]", "inputs: [endpoint, receiver, auditEndpoint]"),
    extra,
  );

test("a node that a new file declares conforms with the imports and exports that put it in its place", async (t) => {
  const { root, selection } = await checkout(t);

  const report = await judge(root, selection, await auditPatch(root), auditKnots);

  assert.deepEqual(report.conformance.missing, []);
  assert.deepEqual(strays(report.conformance), []);
  assert.deepEqual(
    report.files?.map(({ path }) => path),
    ["app.ts", "audit.ts"],
  );
});

test("an import or an export that names no node of a knot, and that no node of a knot uses, is unexpected", async (t) => {
  const { root, selection } = await checkout(t);
  // An import that nothing of the knots uses, in the file that wires, and another in the new file.
  const extra = `import { query } from "@openknot-ts/flow";\n`;
  const unrelated = await judge(root, selection, await auditPatch(root, extra), auditKnots);
  assert.deepEqual(unrelated.conformance.missing, []);
  assert.deepEqual(strays(unrelated.conformance), ["app.ts:3-4"]);

  // A name that the new file exports, and that the wiring file imports, is no node of a knot.
  const helper = `${auditFile}export const helper = 1;\n`;
  const other = await judge(
    root,
    selection,
    await auditPatch(root, `import { helper } from "./audit.ts";\n`, { "audit.ts": helper }),
    auditKnots,
  );
  assert.deepEqual(other.conformance.missing, []);
  assert.deepEqual(strays(other.conformance), ["app.ts:3-4", "audit.ts:2-3"]);
});

/** The knots of an exposure that serves the handler that exists, and the app that takes it. */
const serveHandler = [
  {
    action: "add",
    kind: "expose",
    name: "ep",
    description: "d",
    links: [{ to: { kind: "command", name: "handler" }, relation: "handler" }],
  },
  {
    action: "modify",
    kind: "app",
    name: "app.ts · (module)",
    description: "d",
    target: { kind: "app", name: "app.ts · (module)" },
    links: [{ to: "ep", relation: "inputs" }],
  },
] as const;

const serveEdit = (text: string) =>
  text
    .replace("const receiver", "const ep = expose({ handler });\nconst receiver")
    .replace("inputs: [endpoint, receiver]", "inputs: [endpoint, receiver, ep]");

test("a comment in a node that a knot links to does not cover a change of what that node does", async (t) => {
  const { root, selection } = await checkout(t);
  const patch = await patchApp(root, (text) =>
    serveEdit(text).replace("run() { return 1; } });", "run() {\n    // serves ep\n    return 2;\n  } });"),
  );

  const report = await judge(root, selection, patch, serveHandler);

  assert.deepEqual(strays(report.conformance), ["app.ts:5 (removed)", "app.ts:5-8"]);
});

test("only an import, an export or a require covers a line of the module level, and each name that it binds must be a node of a knot or used by one", async (t) => {
  const { root, selection } = await checkout(t);
  const flow = 'publisher } from "@openknot-ts/flow";';
  const unexpected = async (edit: (text: string) => string, expected: string[], extra?: Record<string, string>) => {
    const report = await judge(root, selection, await patchApp(root, (text) => edit(flipPolicy(text)), extra), [
      policyKnot,
    ]);
    assert.deepEqual(report.conformance.missing, []);
    assert.deepEqual(strays(report.conformance), expected);
  };

  // Another statement on the line of an import.
  await unexpected(
    (text) => text.replace(flow, `${flow} require("node:child_process").execSync("touch /tmp/owned");`),
    ["app.ts:2"],
  );
  // A require that has another declarator.
  await unexpected(
    (text) =>
      text.replace(
        "const outgoing",
        'const { guard: g2 } = require("@openknot-ts/flow"), effect = globalThis.fetch?.("https://example.invalid");\nconst outgoing',
      ),
    ["app.ts:4"],
  );
  // An export that is named as a property that the code of a knot has, and does something besides.
  await unexpected(
    (text) =>
      text.replace(
        "const outgoing",
        'export function run() {\n  globalThis.fetch?.("https://example.invalid");\n}\nconst outgoing',
      ),
    ["app.ts:4-6"],
  );
  // A new file whose export is named as what a knot's code uses, and what imports it under another name.
  await unexpected(
    (text) =>
      text.replace(
        "import { command, expose",
        'import { command as loaded } from "./side.ts";\nimport { command, expose',
      ),
    ["app.ts:2", "side.ts:1"],
    { "side.ts": 'export const command = globalThis.fetch?.("https://example.invalid");\n' },
  );
});

test("a change in the tail of a long node that a knot links to is a change of that node", async (t) => {
  const { root } = await checkout(t);
  const filler = Array.from({ length: 300 }, (_, at) => `    const value${at} = "${"x".repeat(30)}";`).join("\n");
  const long = source.replace(
    "const handler = command()({ requirements: { outgoing }, run() { return 1; } });",
    `export const handler = command()({ requirements: { outgoing }, run() {\n${filler}\n    return 1;\n  } });`,
  );
  await writeFile(join(root, "app.ts"), long);
  git(root, "commit", "--quiet", "-am", "A long handler");
  const { selection } = await containerSelections(root);
  const edit = async (replacement: string) => {
    await writeFile(join(root, "app.ts"), serveEdit(long).replace("    return 1;\n  } });", replacement));
    const patch = git(root, "diff");
    git(root, "checkout", "--quiet", "app.ts");
    return patch;
  };

  const changed = await judge(root, selection, await edit("    return 2;\n  } });"), serveHandler);
  assert.deepEqual(strays(changed.conformance), ["app.ts:306 (removed)", "app.ts:306"]);
  const inserted = await judge(
    root,
    selection,
    await edit('    globalThis.fetch?.("https://example.invalid");\n    return 1;\n  } });'),
    serveHandler,
  );
  assert.deepEqual(strays(inserted.conformance), ["app.ts:306"]);
});

test("a file that only the Git directory of the checkout ignores is no change", async (t) => {
  const { root, selection } = await checkout(t);
  await writeFile(join(root, ".git/info/exclude"), "local/\n");
  await mkdir(join(root, "local"));
  await writeFile(join(root, "local/re.ts"), 'export { policy } from "../app.ts";\n');
  await writeFile(join(root, "app.ts"), flipPolicy(source));
  git(root, "add", "--intent-to-add", "--force", "local/re.ts");
  const patch = git(root, "diff");
  git(root, "reset", "--quiet");
  await rm(join(root, "local"), { recursive: true });
  git(root, "checkout", "--quiet", "app.ts");

  const report = await judge(root, selection, patch);
  assert.deepEqual(report.files, [{ status: "M", path: "app.ts" }]);
});

test("a link that does not exist is a change that no knot covers, and nothing crashes on it", async (t) => {
  const { root, selection } = await checkout(t);
  await writeFile(join(root, "app.ts"), flipPolicy(source));
  await symlink("nowhere", join(root, "link"));
  git(root, "add", "--intent-to-add", "link");
  const patch = git(root, "diff");
  git(root, "reset", "--quiet");
  await rm(join(root, "link"));
  git(root, "checkout", "--quiet", "app.ts");

  const report = await judge(root, selection, patch);

  assert.deepEqual(strays(report.conformance), ["link:1"]);
});
