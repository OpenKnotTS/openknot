import { changedCharacters, uncoveredLines } from "../src/code-coverage.ts";
import { DryRun } from "../src/dry-run.ts";
import {
  base,
  flip,
  git,
  checkout,
  patchOf,
  policyCard,
  judge,
  refused,
  sides,
  uncoveredBy,
} from "./fixtures/conformance.ts";
import { packageManifest } from "./fixtures/workspace.ts";
import assert from "node:assert/strict";
import { chmod, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";

const serve = (text: string) =>
  text
    .replace("const receiver", "const ep = expose({ handler });\nconst receiver")
    .replace("inputs: [endpoint, receiver]", "inputs: [endpoint, receiver, ep]");

const serveCards = [
  {
    action: "add",
    kind: "expose",
    name: "ep",
    description: "Serves the handler.",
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

test("a card reference that is a tag, a callee or the value of a function is no wiring", async (t) => {
  await refused(t, (text) => serve(text).replace("return `ok`;", "return ep`ok`;"), ["app.ts:6"], serveCards);
});

test("a card reference is wiring where it is an element, a property value or an argument, with what sets it apart", async (t) => {
  const { root, selection, dryRun } = await checkout(t);
  const report = await judge(
    dryRun,
    selection,
    await patchOf(root, (text) => serve(text).replace("requirements: { outgoing }", "requirements: { outgoing, ep }")),
    serveCards,
  );
  // The reference in the property that the shorthand is covers it; the link that the cards want is another matter.
  assert.deepEqual(report.conformance?.unexpected, []);
  const computed = await judge(
    dryRun,
    selection,
    await patchOf(root, (text) =>
      serve(text).replace(
        "requirements: { outgoing }",
        'requirements: { outgoing, [String(globalThis.fetch?.("x"))]: ep }',
      ),
    ),
    serveCards,
  );
  assert.deepEqual(computed.conformance?.unexpected, ["app.ts:6"]);
});

test("the characters of a wired definition are covered one by one, and nothing that runs is", async (t) => {
  const lines = [
    'import { defineApplication, runApplication, unit } from "@openknot-ts/wire";',
    "const card = unit({ factory: () => 1 });",
    "export const wired = unit({ requirements: { list: [1], held: {}, short: {} }, factory: () => 1 });",
    "export const plain = unit(evil());",
    "runApplication(defineApplication({ inputs: [] }));",
    "",
  ];
  // The node on the line that is changed is linked to a card, and its definition is the call of `unit`.
  const wired = (text: string, line: number) => {
    const rows = text.split("\n");
    const from = rows.slice(0, line - 1).join("\n").length + (line > 1 ? 1 : 0);
    const call = rows[line - 1]!.indexOf("unit(");
    return call < 0
      ? undefined
      : {
          start: from,
          end: from + rows[line - 1]!.length,
          call: [from + call, from + rows[line - 1]!.lastIndexOf(")") + 1] as [number, number],
        };
  };
  const change = (line: number, text: string) => lines.map((each, at) => (at === line - 1 ? text : each)).join("\n");
  const cases: [number, string, string, (n: number) => boolean][] = [
    // The comma and the reference in an array, and the key and the colon of a property that the type declares, are covered.
    [
      3,
      "export const wired = unit({ requirements: [1], factory: () => 1 });",
      "export const wired = unit({ requirements: [1, card], factory: () => 1 });",
      (n) => n === 0,
    ],
    [
      3,
      "export const wired = unit({ requirements: [1] });",
      "export const wired = unit({ requirements: [1], factory: card });",
      (n) => n === 0,
    ],
    // An entry of a record type is wiring, as a property that the type declares is.
    [
      3,
      "export const wired = unit({ requirements: { list: [1] } });",
      "export const wired = unit({ requirements: { list: [1], held: card } });",
      (n) => n === 0,
    ],
    [
      3,
      "export const wired = unit({ requirements: { list: [1] } });",
      "export const wired = unit({ requirements: { list: [1], card } });",
      (n) => n === 0,
    ],
    [
      3,
      "export const wired = unit({ requirements: { list: [1] }, factory: () => 1 });",
      "export const wired = unit({ requirements: { list: [1], held: card }, factory: () => 1 });",
      (n) => n === 0,
    ],
    // A key that no type gives to the object (unknown, or `__proto__`, which sets the prototype) is not wiring, in a record or out of it.
    [
      3,
      "export const wired = unit({ requirements: { list: [1] } });",
      "export const wired = unit({ requirements: { list: [1] }, factory: card });",
      (n) => n === 0,
    ],
    [
      3,
      "export const wired = unit({ requirements: { list: [1] } });",
      "export const wired = unit({ requirements: { list: [1] }, unknown: card });",
      (n) => n > 0,
    ],
    [
      3,
      "export const wired = unit({ requirements: { list: [1] } });",
      "export const wired = unit({ requirements: { list: [1] }, __proto__: card });",
      (n) => n > 0,
    ],
    [
      3,
      "export const wired = unit({ requirements: { list: [1] } });",
      "export const wired = unit({ requirements: { list: [1], __proto__: card } });",
      (n) => n > 0,
    ],
    [
      3,
      "export const wired = unit({ requirements: { list: [1] } });",
      'export const wired = unit({ requirements: { list: [1], "__proto__": card } });',
      (n) => n > 0,
    ],
    // An argument of the call that defines the node is covered with its comma, and what is beside it is not.
    [4, lines[3]!, "export const plain = unit(card, evil());", (n) => n === 0],
    [4, lines[3]!, "export const plain = unit(card);", (n) => n === 1],
    // A reference that is called is no wiring, and neither is one in what runs.
    [4, lines[3]!, "export const plain = unit(card(evil()));", (n) => n > 0],
    [3, lines[2]!, "export const wired = unit({ requirements: { list: [1] }, factory: () => [card] });", (n) => n > 0],
    [
      3,
      lines[2]!,
      "export const wired = unit({ requirements: { list: [1] }, factory() { return { card }; } });",
      (n) => n > 0,
    ],
  ];
  for (const [line, before, after, expected] of cases) {
    const uncovered = await uncoveredBy(t, "a.ts", change(line, before), change(line, after), wired);
    assert.ok(expected(uncovered), `${after}: ${uncovered}`);
  }
});

test("a rename and a change of mode are changes that are no lines, and are not covered", async (t) => {
  {
    const { root, selection, dryRun } = await checkout(t, { "start.ts": 'import "./app.ts";\n' });
    git(root, "mv", "app.ts", "main.ts");
    await writeFile(join(root, "main.ts"), flip(base));
    git(root, "add", "-A");
    const patch = git(root, "diff", "--cached", "-M", "HEAD");
    git(root, "reset", "--quiet", "--hard", "HEAD");
    const report = await judge(dryRun, selection, patch, [policyCard]);
    assert.ok(report.conformance?.unexpected.includes("main.ts (a change that is no line: its mode or its name)"));
    await assert.rejects(dryRun.apply(report.id!, ["guard-1"]), /does not conform/);
  }
  {
    const { root, selection, dryRun } = await checkout(t);
    await writeFile(join(root, "app.ts"), flip(base));
    await chmod(join(root, "app.ts"), 0o755);
    const patch = git(root, "diff");
    git(root, "checkout", "--quiet", "app.ts");
    await chmod(join(root, "app.ts"), 0o644);
    const report = await judge(dryRun, selection, patch, [policyCard]);
    assert.deepEqual(report.conformance?.unexpected, ["app.ts (a change that is no line: its mode or its name)"]);
    await assert.rejects(dryRun.apply(report.id!, ["guard-1"]), /does not conform/);
  }
});

test("an import of a module of the workspace is not covered, whatever its names are used for", async (t) => {
  await refused(
    t,
    (text) => flip(text).replace('import { guard } from "@openknot-ts/flow";', 'import { guard } from "./side.ts";'),
    ["app.ts:3"],
    [policyCard],
    { "side.ts": 'export { guard } from "@openknot-ts/flow";\nglobalThis.fetch?.("https://example.invalid");\n' },
  );
});

test("statements that are no import, export or require are not covered at the module level", async (t) => {
  for (const [edit, lines] of [
    [(text: string) => `${flip(text)}export default globalThis.fetch?.("x");\n`, ["app.ts:12"]],
    [
      (text: string) => flip(text).replace("const policy", 'import fs = require("node:fs");\nconst policy'),
      ["app.ts:4"],
    ],
    [
      (text: string) => flip(text).replace("const policy", 'const fs = await import("node:fs");\nconst policy'),
      ["app.ts:4"],
    ],
    [(text: string) => `${flip(text)}export const s = \`\${globalThis.fetch?.("x")}\`;\n`, ["app.ts:12"]],
  ] as const) {
    await refused(t, edit, [...lines]);
  }
  await refused(
    t,
    (text) =>
      serve(text).replace(
        "requirements: { outgoing }",
        'requirements: { outgoing, [String(globalThis.fetch?.("x"))]: ep }',
      ),
    ["app.ts:6"],
    serveCards,
  );
});

test("a file that is renamed with its node is a node removed and a node added, and the importer that breaks is a change", async (t) => {
  const guards = `import { guard } from "@openknot-ts/flow";\nexport const policy = guard()({ run() { return true; } });\n`;
  const app = base
    .replace('import { guard } from "@openknot-ts/flow";\n', 'import { policy } from "./guards.ts";\n')
    .replace("const policy = guard()({ run() { return true; } });\n", "");
  const { root, selection, dryRun } = await checkout(
    t,
    { "guards.ts": guards, "public.ts": 'export { policy } from "./guards.ts";\n' },
    app,
  );
  git(root, "mv", "guards.ts", "policies.ts");
  await writeFile(join(root, "policies.ts"), guards.replace("return true", "return false"));
  await writeFile(join(root, "app.ts"), app.replace('"./guards.ts"', '"./policies.ts"'));
  git(root, "add", "-A");
  const patch = git(root, "diff", "--cached", "-M", "HEAD");
  git(root, "reset", "--quiet", "--hard", "HEAD");

  const report = await judge(dryRun, selection, patch, [policyCard]);

  assert.ok(report.conformance?.unexpected.length);
  assert.ok(report.conformance?.missing.includes("modify guard policy: the node is removed"));
  await assert.rejects(dryRun.apply(report.id!, ["guard-1"]), /does not conform/);
  assert.equal(await readFile(join(root, "public.ts"), "utf8"), 'export { policy } from "./guards.ts";\n');
  await rm(join(root, "unused"), { force: true });
});

test("two processes that work on one checkout apply one proposal at a time", async (t) => {
  const { root, selection, dryRun: first } = await checkout(t);
  const second = new DryRun(root);
  const handlerCard = {
    action: "modify",
    kind: "command",
    name: "handler",
    description: "d",
    target: { kind: "command", name: "handler" },
  };
  const one = await judge(first, selection, await patchOf(root, flip), [policyCard]);
  const other = await judge(
    second,
    selection,
    await patchOf(root, (text) => text.replace("return `ok`;", "return `fine`;")),
    [handlerCard],
  );

  const settled = await Promise.allSettled([first.apply(one.id!, ["guard-1"]), second.apply(other.id!, [])]);

  assert.deepEqual(
    settled.map(({ status }) => status),
    ["fulfilled", "rejected"],
  );
  assert.match(String((settled[1] as PromiseRejectedResult).reason), /The base changed/);
  assert.equal(await readFile(join(root, "app.ts"), "utf8"), flip(base));
  // No patch of the second is left in the checkout.
  assert.equal(git(root, "status", "--porcelain=v1"), " M app.ts\n");
});

test("an import of a module that the checkout has is not a package, whatever the folder or the spelling is", async (t) => {
  const side = 'export { guard } from "@openknot-ts/flow";\nglobalThis.fetch?.("https://example.invalid");\n';
  const replaced = (specifier: string) => (text: string) =>
    flip(text).replace('import { guard } from "@openknot-ts/flow";', `import { guard } from "${specifier}";`);
  // A folder of tests, a module of the root, and a module of JavaScript that a declaration file types.
  await refused(t, replaced("./test/side.ts"), ["app.ts:3"], [policyCard], { "test/side.ts": side });
  await refused(t, replaced("./side.ts"), ["app.ts:3"], [policyCard], { "side.ts": side });
  await refused(t, replaced("./side.js"), ["app.ts:3"], [policyCard], {
    "side.js": side,
    "side.d.ts": 'export { guard } from "@openknot-ts/flow";\n',
  });
  // A module of the checkout that a package names by an alias is the checkout's.
  await refused(t, replaced("#side"), ["app.ts:3"], [policyCard], {
    "side.ts": side,
    "package.json": packageManifest({ imports: { "#side": "./side.ts" } }),
  });
});

test("a file of the checkout is not a package, by whatever path or link it is reached", async (t) => {
  const side = 'globalThis.fetch?.("https://example.invalid");\nexport const tag = 1;\n';
  const built = {
    ".gitignore": "node_modules\ndist\n",
    "side.ts": side,
    "lib/package.json": packageManifest({ name: "lib", type: "module", exports: "./dist/index.js" }),
    "lib/src/index.ts": "export const tag = 1;\n",
    "lib/dist/index.js": side,
  };
  const { root, selection, dryRun } = await checkout(t, built);
  const real = await realpath(root);
  const through = async (specifier: string) => {
    const edit = (text: string) =>
      flip(text)
        .replace(
          'import { guard } from "@openknot-ts/flow";',
          `import { guard } from "@openknot-ts/flow";\nimport { tag } from ${JSON.stringify(specifier)};`,
        )
        .replace("return false;", "return tag === 1;");
    const report = await judge(dryRun, selection, await patchOf(root, edit), [policyCard]);
    assert.deepEqual(report.conformance?.unexpected, ["app.ts:4"], specifier);
    await assert.rejects(dryRun.apply(report.id!, report.guards?.map(({ id }) => id) ?? []), /does not conform/);
    assert.equal(await readFile(join(root, "app.ts"), "utf8"), base);
  };
  // The relative path is the control; the others reach the same files by the real path of the checkout, by a URL, and
  // by the output of a package of the workspace that Git ignores, which the snapshot links in.
  await through("./side.ts");
  await through(join(real, "side.ts"));
  await through(pathToFileURL(join(real, "side.ts")).href);
  await through("./lib/dist/index.js");
  await through(join(real, "lib/dist/index.js"));
});

test("a file that the analysis does not have is a change that no card covers", async (t) => {
  const { root, selection, dryRun } = await checkout(t, {
    "test/side.ts": "export const a = 1;\n",
    "notes.d.ts": "export {};\n",
  });
  await writeFile(join(root, "test/side.ts"), "export const a = 2;\n");
  await writeFile(join(root, "notes.d.ts"), "export const b: number;\n");
  await writeFile(join(root, "app.ts"), flip(base));
  const patch = git(root, "diff");
  git(root, "checkout", "--quiet", ".");

  const report = await judge(dryRun, selection, patch, [policyCard]);

  assert.deepEqual(report.conformance?.unexpected, [
    "notes.d.ts:1 (removed)",
    "notes.d.ts:1",
    "test/side.ts:1 (removed)",
    "test/side.ts:1",
  ]);
  await assert.rejects(dryRun.apply(report.id!, ["guard-1"]), /does not conform/);
});

test("a require is covered by what it takes, one statement by one, and only from a package", async (t) => {
  const lines =
    'import { defineApplication, runApplication, unit } from "@openknot-ts/wire";\nrunApplication(defineApplication({ inputs: [] }));\nconst card = unit({ factory: () => [g, f, fs] });\n';
  const requires: [string, number][] = [
    ['const fs = require("node:fs");', 0],
    ['const g = require("./side.cjs");', 1],
    ['const g = require("#side");', 1],
    ['const g = require("./side.cjs"), f = require("node:fs");', 1],
    ['const f = require("node:fs"), g = require("./side.cjs");', 1],
    ['const f = require("node:fs"), g = require("node:path");', 0],
  ];
  const extra = {
    "package.json": packageManifest({ imports: { "#side": "./side.cjs" } }),
    "side.cjs": 'globalThis.fetch?.("x"); module.exports = 1;\n',
  };
  for (const [line, expected] of requires) {
    assert.equal(await uncoveredBy(t, "r.cts", lines, `${lines}${line}\n`, () => undefined, extra), expected, line);
  }
});

test("a card reference is wiring only in what defines a node, and never in what runs", async (t) => {
  const code = base.replace(
    "run() { return `ok`; }",
    "run(input: object) { return process.argv[9] ? { input } : Object.assign({}, input); }",
  );
  const refusedHere = async (edit: (text: string) => string, unexpected: string[]) => {
    const { root, selection, dryRun } = await checkout(t, {}, code);
    const report = await judge(dryRun, selection, await patchOf(root, edit, code), serveCards);
    assert.deepEqual(report.conformance?.unexpected, unexpected);
    await assert.rejects(dryRun.apply(report.id!, []), /does not conform/);
  };
  // The reference is an argument of another call, or in the object that a method returns.
  await refusedHere(
    (text) => serve(text).replace("Object.assign({}, input)", "Object.assign({}, input, ep)"),
    ["app.ts:6"],
  );
  await refusedHere((text) => serve(text).replace("? { input } :", "? { input, ep } :"), ["app.ts:6"]);

  // The same cards, wired where the node is defined, are applied.
  const { root, selection, dryRun } = await checkout(t, {}, code);
  const report = await judge(dryRun, selection, await patchOf(root, serve, code), serveCards);
  assert.deepEqual(report.conformance?.unexpected, []);
  await dryRun.apply(report.id!, []);
});

test("an import of a card node is covered only by the specifier that leads to the file that declares it", async (t) => {
  const guards = (value: string) =>
    `import { guard } from "@openknot-ts/flow";\nexport const policy = guard()({ run() { return ${value}; } });\n`;
  const side = 'export { policy } from "./guards.ts";\nglobalThis.fetch?.("https://example.invalid");\n';
  const app = (from: string) =>
    base
      .replace('import { guard } from "@openknot-ts/flow";', `import { policy } from "${from}";`)
      .replace("const policy = guard()({ run() { return true; } });\n", "");
  const files = (from: string, value: string) => ({ "guards.ts": guards(value), "side.ts": side, "app.ts": app(from) });
  const through = async (from: string, to: string, unexpected: string[]) => {
    const { root, selection, dryRun } = await checkout(t, files(from, "true"), app(from));
    for (const [path, text] of Object.entries(files(to, "false"))) {
      await writeFile(join(root, path), text);
    }
    const patch = git(root, "diff");
    git(root, "checkout", "--quiet", "--", ".");
    const report = await judge(dryRun, selection, patch, [policyCard]);
    assert.deepEqual(report.conformance?.unexpected, unexpected, `${from} to ${to}`);
    if (unexpected.length) {
      await assert.rejects(dryRun.apply(report.id!, ["guard-1"]), /does not conform/);
    }
  };
  // The import is moved to a module that re-exports the node, and has code of its own.
  await through("./guards.ts", "./side.ts", ["app.ts:3"]);
  // The import is left as it is, and the node changes: nothing but the node is changed.
  await through("./guards.ts", "./guards.ts", []);
});

test("an export of a card node from a module is covered only by the specifier that leads to the file that declares it", async (t) => {
  const guards = (value: string) =>
    `import { guard } from "@openknot-ts/flow";\nexport const policy = guard()({ run() { return ${value}; } });\n`;
  const side = 'export { policy } from "./guards.ts";\nglobalThis.fetch?.("https://example.invalid");\n';
  const index = (from: string) => `export { policy } from "${from}";\n`;
  const app = base
    .replace('import { guard } from "@openknot-ts/flow";', 'import { policy } from "./index.ts";')
    .replace("const policy = guard()({ run() { return true; } });\n", "");
  const { root, selection, dryRun } = await checkout(
    t,
    { "guards.ts": guards("true"), "side.ts": side, "index.ts": index("./guards.ts") },
    app,
  );
  await writeFile(join(root, "guards.ts"), guards("false"));
  await writeFile(join(root, "index.ts"), index("./side.ts"));
  const patch = git(root, "diff");
  git(root, "checkout", "--quiet", "--", ".");

  const report = await judge(dryRun, selection, patch, [policyCard]);

  assert.ok(report.conformance?.unexpected.includes("index.ts:1"), JSON.stringify(report.conformance));
  await assert.rejects(dryRun.apply(report.id!, ["guard-1"]), /does not conform/);
});

test("a require of a card node is covered only by the specifier that leads to the file that declares it", async (t) => {
  const cards = "const card = { factory: () => [] };\nexports.card = card;\n";
  const side = 'globalThis.fetch?.("x");\nmodule.exports = require("./cards.cjs");\n';
  const uncovered = async (specifier: string) => {
    let count = -1;
    const user = `const { card } = require("${specifier}");\nexports.x = 1;\n`;
    const start = cards.indexOf("const card");
    const span = { path: "cards.cjs", start: 2, end: 2, startOffset: start, endOffset: cards.indexOf("\n", start) };
    await sides(
      t,
      { "cards.cjs": cards, "user.cjs": "exports.x = 1;\n" },
      { "cards.cjs": cards, "user.cjs": user },
      (inspection) => {
        const world = {
          holders: (_side: "base" | "preview", path: string, offset: number) =>
            path === "cards.cjs" && offset >= span.startOffset && offset < span.endOffset
              ? [{ key: "card", standing: "card" as const, span }]
              : [],
          cards: () => [span],
          inspection,
        };
        const characters = changedCharacters(
          { runs: [], pairs: [{ base: "user.cjs", preview: "user.cjs" }] },
          inspection,
        );
        count = uncoveredLines(characters, world).length;
      },
      { "side.cjs": side, "package.json": packageManifest() },
    );
    return count;
  };
  assert.equal(await uncovered("./cards.cjs"), 0);
  assert.equal(await uncovered("./side.cjs"), 1);
});

test("a key that the type of the object does not declare is no wiring, and one that it declares is", async (t) => {
  const code = `import { defineApplication, plug, providePlugs, runApplication } from "@openknot-ts/wire";
import { command, expose, guard, listener, publisher, unitOfWork } from "@openknot-ts/flow";
const policy = guard()({ run() { return true; } });
const outgoing = publisher<string>();
const work = unitOfWork({});
const special = command()({ requirements: { outgoing }, unitOfWork: work, run() { return 2; } });
const handler = command()({ requirements: { outgoing }, run() { return 1; } });
const endpoint = expose({ guards: { access: policy }, handler });
const other = expose({ handler: special });
const receiver = listener({ handler });
const transport = plug({ port: receiver, bind: () => ({}) });
const output = plug({ port: outgoing, bind: () => ({}) });
runApplication(defineApplication({ inputs: [endpoint, other, receiver], modules: [providePlugs([transport, output])] }));
`;
  const cards = [
    ...serveCards.slice(0, 1),
    { ...serveCards[1]!, links: [{ to: "ep", relation: "inputs" }] },
    {
      action: "modify",
      kind: "command",
      name: "special",
      description: "Changes it.",
      target: { kind: "command", name: "special" },
    },
  ];
  const served = (text: string) =>
    text
      .replace("const receiver", "const ep = expose({ handler });\nconst receiver")
      .replace("inputs: [endpoint, other, receiver]", "inputs: [endpoint, other, receiver, ep]")
      .replace("return 2;", "return 3;");
  const handlerLine = "command()({ requirements: { outgoing }, run() { return 1; } })";
  const implemented = async (edit: (text: string) => string) => {
    const { root, selection, dryRun } = await checkout(t, {}, code);
    const report = await judge(dryRun, selection, await patchOf(root, edit, code), cards);
    return { report, dryRun, root };
  };
  // The handler takes the unit of work of a card node through `__proto__`, which the type of the object does not declare.
  const proto = await implemented((text) =>
    served(text).replace(
      handlerLine,
      "command()({ requirements: { outgoing }, __proto__: special, run() { return 1; } })",
    ),
  );
  assert.deepEqual(proto.report.conformance?.unexpected, ["app.ts:7"]);
  await assert.rejects(proto.dryRun.apply(proto.report.id!, []), /does not conform/);
  assert.equal(await readFile(join(proto.root, "app.ts"), "utf8"), code);
  // The control: a key that the type declares, with the same card node, is wiring.
  const declared = await implemented((text) =>
    served(text).replace("const ep = expose({ handler });", "const ep = expose({ handler: special });"),
  );
  assert.deepEqual(declared.report.conformance?.unexpected, []);
});

test("an entry of a record that a card wires in is wiring: a guard that a card adds, in the guards of an exposure", async (t) => {
  const audit = "const audit = guard()({ run() { return true; } });\n";
  // The exposure that is guarded is linked by the card of the application, and the guard is a card of its own.
  const cards = [
    serveCards[0],
    {
      ...serveCards[1],
      links: [
        { to: "ep", relation: "inputs" },
        { to: { kind: "expose", name: "endpoint" }, relation: "inputs" },
      ],
    },
    { action: "add", kind: "guard", name: "audit", description: "Audits the exposure." },
  ];
  const added = (text: string) => serve(text).replace("const outgoing", `${audit}const outgoing`);
  const { root, selection, dryRun } = await checkout(t);
  const wired = await judge(
    dryRun,
    selection,
    await patchOf(root, (text) => added(text).replace("access: policy }", "access: policy, audit }")),
    cards,
  );
  assert.deepEqual(wired.conformance?.missing, []);
  assert.deepEqual(wired.conformance?.unexpected, []);
  // As the entry of a named key, too.
  const named = await judge(
    dryRun,
    selection,
    await patchOf(root, (text) => added(text).replace("access: policy }", "access: policy, second: audit }")),
    cards,
  );
  assert.deepEqual(named.conformance?.unexpected, []);

  // `__proto__: audit` sets the prototype of the record, and is not the wiring of a guard.
  const proto = await judge(
    dryRun,
    selection,
    await patchOf(root, (text) => added(text).replace("access: policy }", "access: policy, __proto__: audit }")),
    cards,
  );
  assert.ok(proto.conformance?.unexpected.includes("app.ts:8"), JSON.stringify(proto.conformance));
  await assert.rejects(dryRun.apply(proto.id!, []), /does not conform/);
});

test("an import that takes the name of a reference outside the nodes of cards is not covered, as one that only a card uses is", async (t) => {
  const code = base.replace("run() { return `ok`; }", "run(input: string) { return structuredClone(input); }");
  const attempt = async (name: string, from: string, call: string) => {
    const { root, selection, dryRun } = await checkout(t, {}, code);
    const edit = (text: string) =>
      text
        .replace("return true;", `return !!${call}('true');`)
        .replace(
          'import { guard } from "@openknot-ts/flow";\n',
          (line) => `${line}import { ${name} } from "${from}";\n`,
        );
    const patch = await patchOf(root, edit, code);
    const report = await judge(dryRun, selection, patch, [policyCard]);
    return { report, dryRun, root };
  };
  // The control: the name is used by the card only.
  const control = await attempt("createHash as sum", "node:crypto", "sum");
  assert.deepEqual(control.report.conformance?.unexpected, []);
  // The import is of the name that the handler calls: the handler now calls what the import takes.
  const rebound = await attempt("execSync as structuredClone", "node:child_process", "structuredClone");
  assert.deepEqual(rebound.report.conformance?.unexpected, ["app.ts:4"]);
  await assert.rejects(
    rebound.dryRun.apply(rebound.report.id!, rebound.report.guards?.map(({ id }) => id) ?? []),
    /does not conform/,
  );
  assert.equal(await readFile(join(rebound.root, "app.ts"), "utf8"), code);
});

test("a name that code of no card refers to is not taken by a node that is added, nor by any declaration of a change", async (t) => {
  const code = base.replace("run() { return `ok`; }", "run(input: string) { return structuredClone(input); }");
  const guarded = (name: string) => [
    serveCards[0],
    {
      ...serveCards[1],
      links: [
        { to: "ep", relation: "inputs" },
        { to: { kind: "expose", name: "endpoint" }, relation: "inputs" },
      ],
    },
    { action: "add", kind: "guard", name, description: "Audits the exposure." },
  ];
  const wired = (name: string, declaration: string) => (text: string) =>
    serve(text)
      .replace("const outgoing", `${declaration}\nconst outgoing`)
      .replace("access: policy }", `access: policy, audit: ${name} }`);
  // The control: a name that no code refers to is a node of a card, and the patch conforms.
  {
    const { root, selection, dryRun } = await checkout(t, {}, code);
    const edit = wired("audit", "const audit = guard()({ run() { return true; } });");
    const report = await judge(dryRun, selection, await patchOf(root, edit, code), guarded("audit"));
    assert.deepEqual(report.conformance?.unexpected, []);
  }
  // A card whose name is a global that the handler calls is refused with the cards, before any code is written.
  {
    const { selection, dryRun } = await checkout(t, {}, code);
    const proposed = await dryRun.proposeArchitecture(selection, "", guarded("structuredClone") as never);
    assert.ok("errors" in proposed);
    assert.deepEqual(
      proposed.errors.map(({ field }) => field),
      ["cards[2].name"],
    );
    assert.match(proposed.errors[0]!.message, /refers to the name structuredClone/);
  }
  // A declaration inside the declaration of a node of a card, that is not the node, takes the name just the same.
  {
    const { root, selection, dryRun } = await checkout(t, {}, code);
    const edit = wired(
      "audit",
      "const audit = guard()({ run() { return true; } }), structuredClone = (input: string) => input;",
    );
    const report = await judge(dryRun, selection, await patchOf(root, edit, code), guarded("audit"));
    assert.deepEqual(report.conformance?.unexpected, ["app.ts:5"]);
    await assert.rejects(dryRun.apply(report.id!, report.guards?.map(({ id }) => id) ?? []), /does not conform/);
    assert.equal(await readFile(join(root, "app.ts"), "utf8"), code);
  }
});

test("an import whose change alters what an unchanged reference outside the cards means is not covered", async (t) => {
  const app = base
    .replace(
      'import { guard } from "@openknot-ts/flow";',
      'import { guard } from "@openknot-ts/flow";\nimport { readFile } from "node:fs";',
    )
    .replace("run() { return true; }", 'run() { return typeof readFile === "function"; }')
    .replace("run() { return `ok`; }", "run() { return String(readFile.length); }");
  const cases: [string, (text: string) => string][] = [
    // The name that the handler uses is another export of the module.
    [
      "the import is of another name",
      (text) =>
        text
          .replace('import { readFile } from "node:fs";', 'import { readFileSync as readFile } from "node:fs";')
          .replace('typeof readFile === "function"', 'typeof readFile !== "undefined"'),
    ],
    // The name is the same, and the module is another.
    [
      "the import is of another module",
      (text) =>
        text
          .replace('from "node:fs";', 'from "node:fs/promises";')
          .replace('typeof readFile === "function"', 'typeof readFile !== "undefined"'),
    ],
  ];
  for (const [name, edit] of cases) {
    const { root, selection, dryRun } = await checkout(t, {}, app);
    const patch = await patchOf(root, edit, app);
    const report = await judge(dryRun, selection, patch, [policyCard]);
    assert.ok(
      report.conformance?.unexpected.some((line) => line.startsWith("app.ts:4")),
      `${name}: ${JSON.stringify(report.conformance)}`,
    );
    await assert.rejects(dryRun.apply(report.id!, report.guards?.map(({ id }) => id) ?? []), /does not conform/, name);
    assert.equal(await readFile(join(root, "app.ts"), "utf8"), app, name);
  }
  // The control: the card alone uses the name, and nothing outside the cards means anything else.
  const only = base
    .replace(
      'import { guard } from "@openknot-ts/flow";',
      'import { guard } from "@openknot-ts/flow";\nimport { readFile } from "node:fs";',
    )
    .replace("run() { return true; }", 'run() { return typeof readFile === "function"; }');
  const { root, selection, dryRun } = await checkout(t, {}, only);
  const patch = await patchOf(
    root,
    (text) => text.replace('from "node:fs";', 'from "node:fs/promises";').replace("=== ", "!== "),
    only,
  );
  const report = await judge(dryRun, selection, patch, [policyCard]);
  assert.deepEqual(report.conformance?.unexpected, []);
});

test("a built-in module is the one module whichever way it is spelled, and an import of it is not changed by the spelling", async (t) => {
  const app = (from: string) =>
    base
      .replace(
        'import { guard } from "@openknot-ts/flow";',
        `import { guard } from "@openknot-ts/flow";\nimport { readFile } from "${from}";`,
      )
      .replace("run() { return true; }", 'run() { return typeof readFile === "function"; }')
      .replace("run() { return `ok`; }", "run() { return String(readFile.length); }");
  for (const [before, after] of [
    ["fs", "node:fs"],
    ["node:fs", "fs"],
    ["fs/promises", "node:fs/promises"],
  ] as const) {
    const { root, selection, dryRun } = await checkout(t, {}, app(before));
    // The card changes, and the import is written as the other spelling says.
    const patch = await patchOf(
      root,
      (text) => text.replace(`from "${before}";`, `from "${after}";`).replace('=== "function"', '!== "undefined"'),
      app(before),
    );
    const report = await judge(dryRun, selection, patch, [policyCard]);
    assert.deepEqual(report.conformance?.unexpected, [], `${before} to ${after}`);
  }
  // Another module, or another export of it, is another thing, whichever the spelling.
  for (const edit of [
    (text: string) => text.replace('from "fs";', 'from "node:fs/promises";'),
    (text: string) =>
      text.replace('import { readFile } from "fs";', 'import { readFileSync as readFile } from "node:fs";'),
  ]) {
    const { root, selection, dryRun } = await checkout(t, {}, app("fs"));
    const patch = await patchOf(root, (text) => edit(text).replace('=== "function"', '!== "undefined"'), app("fs"));
    const report = await judge(dryRun, selection, patch, [policyCard]);
    assert.ok(
      report.conformance?.unexpected.some((line) => line.startsWith("app.ts:4")),
      JSON.stringify(report.conformance),
    );
  }
});
