import { changedCharacters, uncoveredLines } from "../src/code-coverage.ts";
import { inspectSelection } from "../src/plan-analysis.ts";
import { decide, planContext } from "../src/plan.ts";
import type { Decision, PlanContext } from "../src/plan.ts";
import { texts } from "../src/texts/index.ts";
import {
  base,
  flip,
  git,
  checkout,
  patchOf,
  judge,
  strayed,
  sides,
  uncoveredBy,
  strays,
} from "./fixtures/conformance.ts";
import { applicationGraph } from "./fixtures/containers.ts";
import { decisionsOf, policyKnot, referenceTo } from "./fixtures/plan.ts";
import { packageManifest } from "./fixtures/workspace.ts";
import assert from "node:assert/strict";
import { chmod, mkdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { API } from "typescript/unstable/sync";

test("a comment-only preview opens only the graph's sources", async (t) => {
  const { root, selection } = await checkout(t, {
    "other/package.json": JSON.stringify({ name: "unrelated" }),
    "other/outside.ts": "export const unrelated = 1;\n",
  });
  const patch = await patchOf(root, (text) => text + "// Review.\n");
  const ours = (files: string[]) =>
    new Set(
      files
        .filter((file) => !file.includes("/node_modules/") && !file.includes("/__openknot_"))
        .map((file) => file.replace(/^.*\/(?:base|preview)\//, "").replace(root + "/", "")),
    );
  const updateSnapshot = API.prototype.updateSnapshot;
  const read: string[] = [];
  const collect = t.mock.method(
    API.prototype,
    "updateSnapshot",
    function (this: API, ...args: Parameters<API["updateSnapshot"]>) {
      read.push(...(args[0]?.openFiles ?? []).filter((file) => typeof file === "string"));
      return updateSnapshot.apply(this, args);
    },
  );
  await applicationGraph(root, selection.applicationId);
  collect.mock.restore();
  const graphFiles = ours(read);
  assert.ok(graphFiles.has("app.ts"));

  // The comparison reads the checkouts in processes of its own: each tells what it opens.
  const log = join(await realpath(root), "..", `opened-${process.pid}.txt`);
  await writeFile(log, "");
  t.after(() => rm(log, { force: true }));
  const flags = [...process.execArgv];
  process.execArgv.push(`--import=${pathToFileURL(join(import.meta.dirname, "fixtures/opened-files.ts"))}`);
  process.env.OPENKNOT_OPENED_FILES = log;
  try {
    await judge(root, selection, patch, [policyKnot]);
  } finally {
    process.execArgv.splice(0, process.execArgv.length, ...flags);
    delete process.env.OPENKNOT_OPENED_FILES;
  }
  assert.deepEqual(ours((await readFile(log, "utf8")).split("\n").filter(Boolean)), graphFiles);
});

/** What a plan names an internal declaration by. */
const declarationOf = ({ declarations }: PlanContext, name: string) =>
  [...declarations.byIdentity].find(([, declaration]) => declaration.name === name)![0];

test("an approved declaration and a model of its name each require a change", async (t) => {
  const app = base
    .replace(
      "const policy",
      'import { model, operation, success } from "@openknot-ts/behavior";\ntype Ledger = { amount: number };\nconst useLedger = operation<Ledger>()({ run: (input) => success(input.amount) });\nconst policy',
    )
    .replace("requirements: { outgoing }", "requirements: { outgoing, useLedger }");
  const { root, selection } = await checkout(t, {}, app);
  /** The operation takes another input, which is agreed, or the same one. */
  const planned =
    (input = "Ledger") =>
    (context: PlanContext): Decision[] => [
      { status: "new", kind: "model", names: ["Ledger"], does: "Models a ledger.", links: [] },
      { status: "modify", identities: [declarationOf(context, "Ledger")], does: "Records the currency." },
      {
        status: "modify",
        identities: [referenceTo(context, "operation", "useLedger")],
        does: "Reads the new model.",
        contract: { input },
        add: [{ rel: "models", to: ["Ledger"] }],
      },
    ];
  const addModel = (text: string) =>
    text
      .replace(
        "const useLedger =",
        "const Ledger = model<{ amount: number }>()({ queries: { amount: (input: { amount: number }) => input.amount } });\nconst useLedger =",
      )
      .replace("operation<Ledger>()", "operation<{ amount: number }>()")
      .replace("success(input.amount)", "success(Ledger.amount(input))");
  const onlyModel = await judge(root, selection, await patchOf(root, addModel, app), planned("{ amount: number }"));
  assert.deepEqual(onlyModel.conformance?.missing, [
    texts.architecture.missing(
      "modify",
      "declaration",
      "Ledger",
      texts.architecture.missingDeclarationChange,
      "app.ts",
    ),
  ]);
  const merged = (text: string) =>
    text
      .replace(
        "const useLedger =",
        "const Ledger = model<Ledger>()({ queries: { amount: (input: Ledger) => input.amount } });\nconst useLedger =",
      )
      .replace("success(input.amount)", "success(Ledger.amount(input))")
      .replace("amount: number", "amount: number; currency: string");
  const sharedName = await judge(root, selection, await patchOf(root, merged, app), planned());
  assert.deepEqual(sharedName.conformance?.missing, []);
  assert.deepEqual(strays(sharedName.conformance), []);
  const edit = (text: string) => addModel(text).replace("amount: number", "amount: number; currency: string");
  const both = await judge(root, selection, await patchOf(root, edit, app), planned("{ amount: number }"));
  assert.deepEqual(both.conformance?.missing, []);
  assert.deepEqual(strays(both.conformance), []);
});

// Each case is a test of its own: the limit of a test is then for one case, and not for all of them together.
{
  const source = base
    .replace("const policy", "export type Ledger = number;\nconst policy")
    .replace("run() { return true; }", "run(input: Ledger) { return input > 0; }");
  for (const [label, app, extra, conforms, file] of [
    ["one reader", source, {}, true, "app.ts"],
    [
      "second graph reader",
      source.replace("run() { return `ok`; }", "run(input: Ledger) { return String(input); }"),
      {},
      false,
      "app.ts",
    ],
    ["module-level reader", source + "const sample: Ledger = 1;\n", {}, false, "app.ts"],
    [
      "workspace reader outside the application",
      source,
      { "side.ts": 'import type { Ledger as Local } from "./app.ts";\nexport const sample: Local = 1;\n' },
      false,
      "app.ts",
    ],
    ...(
      [
        [
          "plain import in a package without OpenKnot",
          'import type { Ledger } from "../host/app.ts";\nexport const sample: Ledger = 1;\n',
        ],
        ["aliased import", 'import type { Ledger as Local } from "../host/app.ts";\nexport const sample: Local = 1;\n'],
        ["barrel", 'export type { Ledger as Local } from "../host/app.ts";\n'],
        ["namespace", 'import type * as ns from "../host/app.ts";\nexport const sample: ns.Ledger = 1;\n'],
        ["import type expression", 'export const sample: import("../host/app.ts").Ledger = 1;\n'],
      ] as const
    ).map(
      ([label, code]) =>
        [
          label,
          source,
          {
            "package.json": "{}",
            "host/package.json": packageManifest(),
            "other/package.json": "{}",
            "other/consumer.ts": code,
          },
          false,
          "host/app.ts",
        ] as const,
    ),
  ] as const) {
    test(`only an exclusive modified reader covers an internal declaration: ${label}`, async (t) => {
      const { root, selection } = await checkout(t, extra, app, file);
      const edit = (text: string) => text.replace("Ledger = number", "Ledger = number | bigint");
      const report = await judge(root, selection, await patchOf(root, edit, app, file), [policyKnot]);
      if (conforms) {
        assert.deepEqual(report.conformance.missing, []);
        assert.deepEqual(strays(report.conformance), []);
      } else {
        assert.deepEqual(strays(report.conformance), [`${file}:4`]);
      }
    });
  }
}

test("a default interface read under an alias in another package is shared on either side", async (t) => {
  const ledger = "export default interface Ledger { value: number }\n";
  const aliased = 'import type Local from "../host/ledger.ts";\nexport type Public = Local;\n';
  const unrelated = "export interface Ledger { value: string }\nexport type Public = Ledger;\n";
  const app = base
    .replace("const policy", 'import type Ledger from "./ledger.ts";\nconst policy')
    .replace("run() { return true; }", "run(input: Ledger) { return input.value > 0; }");
  for (const [label, before, after] of [
    ["both snapshots read the default interface", aliased, aliased],
    ["only the baseline reads the default interface", aliased, unrelated],
    ["only the preview reads the default interface", unrelated, aliased],
    ["both snapshots read an unrelated Ledger", unrelated, unrelated],
  ] as const) {
    await t.test(label, async (t) => {
      const { root, selection } = await checkout(
        t,
        {
          "package.json": "{}",
          "host/package.json": packageManifest(),
          "host/ledger.ts": ledger,
          "other/package.json": "{}",
          "other/consumer.ts": before,
        },
        app,
        "host/app.ts",
      );
      const edited = ledger.replace("value: number", "value: number | bigint");
      await writeFile(join(root, "host/ledger.ts"), edited);
      await writeFile(join(root, "other/consumer.ts"), after);
      const patch = git(root, "diff");
      git(root, "checkout", "--quiet", "host/ledger.ts", "other/consumer.ts");
      const report = await judge(root, selection, patch, [policyKnot]);
      if (before === aliased || after === aliased) {
        assert.deepEqual(
          strays(report.conformance).filter((line) => line.startsWith("host/ledger.ts:")),
          ["host/ledger.ts:1"],
        );
      } else {
        assert.deepEqual(report.conformance.missing, []);
        assert.deepEqual(strays(report.conformance), []);
      }
    });
  }
});

test("a type that a second project reads through the generated output is not exclusive to the operation that reads its source", async (t) => {
  const type = "export type Ledger = number;\n";
  // The output of the first project maps back to its source by its declaration map, or by where the project emits it.
  const outputs = {
    "the declaration map": {
      "a/tsconfig.json": JSON.stringify({
        compilerOptions: { rootDir: "src", outDir: "dist", declarationMap: true },
        include: ["src"],
      }),
      "a/dist/types.d.ts": type + "//# sourceMappingURL=types.d.ts.map",
      "a/dist/types.d.ts.map": JSON.stringify({
        version: 3,
        file: "types.d.ts",
        sourceRoot: "",
        sources: ["../src/types.ts"],
        names: [],
        mappings: "AAAA,MAAM,MAAM,MAAM,GAAG,MAAM,CAAC",
      }),
    },
    "the output of the project": {
      "a/tsconfig.json": JSON.stringify({
        compilerOptions: { composite: true, rootDir: "src", outDir: "dist" },
        include: ["src"],
      }),
      "a/dist/types.d.ts": type,
    },
    "the output of a project that names no root": {
      "a/tsconfig.json": JSON.stringify({ files: [], references: [{ path: "./src" }] }),
      "a/src/tsconfig.json": JSON.stringify({ compilerOptions: { declaration: true, outDir: "../dist" } }),
      "a/dist/types.d.ts": type,
    },
  };
  const second = {
    "a/src/types.ts": type,
    "b/tsconfig.json": JSON.stringify({
      compilerOptions: { disableSourceOfProjectReferenceRedirect: true },
      references: [{ path: "../a" }],
      include: ["*.ts"],
    }),
  };
  const consumers = {
    "an operation": {
      files: {
        "b/audit.ts":
          'import { guard } from "@openknot-ts/flow";\nimport type { Ledger } from "../a/dist/types.js";\nexport const audit = guard()({ run(input: Ledger) { return input > 1; } });\n',
      },
      readers: 2,
      operation: true,
    },
    "a module": {
      files: {
        "b/consumer.ts": 'import type { Ledger } from "../a/dist/types.js";\nexport const sample: Ledger = 1;\n',
      },
      readers: 1,
      operation: false,
    },
  };
  for (const [through, outputFiles] of Object.entries(outputs)) {
    for (const [consumer, { files, readers, operation }] of Object.entries(consumers)) {
      await t.test(`${consumer} of the second project, through ${through}`, async (t) => {
        const app = base
          .replace(
            "const policy",
            `import type { Ledger } from "./a/src/types.ts";\n${operation ? 'import { audit } from "./b/audit.ts";\n' : ""}const policy`,
          )
          .replace("run() { return true; }", "run(input: Ledger) { return input > 0; }")
          .replace("access: policy", operation ? "access: policy, audit" : "access: policy");
        const { root, selection } = await checkout(t, { ...outputFiles, ...second, ...files }, app);
        // Both ways to the type are the one declaration, which the nodes that read it count.
        const { references } = await inspectSelection(root, selection);
        assert.deepEqual(
          references.declarations.map(({ spans, readers }) => [spans[0]?.path, readers.length]),
          [["a/src/types.ts", readers]],
        );
        const report = await judge(
          root,
          selection,
          await patchOf(root, (text) => text.replace("number", "bigint"), type, "a/src/types.ts"),
          [policyKnot],
        );
        assert.deepEqual(strays(report.conformance), ["a/src/types.ts:1 (removed)", "a/src/types.ts:1"]);
        assert.deepEqual(report.conformance.missing, [
          texts.architecture.missing("modify", "guard", "policy", texts.architecture.missingChange, "app.ts"),
        ]);
      });
    }
  }
});

test("an explicitly approved declaration can be renamed with its reader", async (t) => {
  const app = base
    .replace("const policy", "type Ledger = number;\nconst policy")
    .replace("run() { return true; }", "run(input: Ledger) { return input > 0; }");
  const { root, selection } = await checkout(t, {}, app);
  const planned = (context: PlanContext): Decision[] => [
    { status: "modify", identities: [declarationOf(context, "Ledger")], does: "Renames the type." },
    { status: "modify", identities: [referenceTo(context, "guard", "policy")], does: "Uses the renamed type." },
  ];
  const edit = (text: string) => text.replaceAll("Ledger", "LedgerData");
  const report = await judge(root, selection, await patchOf(root, edit, app), planned);
  assert.deepEqual(report.conformance.missing, []);
  assert.deepEqual(strays(report.conformance), []);
});

test("a recursive type may change with its only external reader", async (t) => {
  const app = base
    .replace("const policy", "type Tree = { children: Tree[] };\nconst policy")
    .replace("run() { return true; }", "run(input: Tree) { return input.children.length > 0; }");
  const { root, selection } = await checkout(t, {}, app);
  const edit = (text: string) => text.replace("children: Tree[]", "children: readonly Tree[]");
  const report = await judge(root, selection, await patchOf(root, edit, app), [policyKnot]);
  assert.deepEqual(report.conformance.missing, []);
  assert.deepEqual(strays(report.conformance), []);
});

test("a type-only implicit edit does not approve an adjacent helper change", async (t) => {
  const app = base
    .replace("const policy", "type Ledger = number; const limit = 2;\nconst policy")
    .replace("run() { return true; }", "run(input: Ledger) { return input > limit; }");
  const { root, selection } = await checkout(t, {}, app);
  const report = await judge(
    root,
    selection,
    await patchOf(
      root,
      (text) => text.replace("Ledger = number; const limit = 2", "Ledger = number | bigint; const limit = 3"),
      app,
    ),
    [policyKnot],
  );
  assert.deepEqual(report.conformance.missing, []);
  assert.ok(strays(report.conformance).some((line) => line.startsWith("app.ts:4")));
});

const serve = (text: string) =>
  text
    .replace("const receiver", "const ep = expose({ handler });\nconst receiver")
    .replace("inputs: [endpoint, receiver]", "inputs: [endpoint, receiver, ep]");

const serveKnots = [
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
    name: "app.ts · (module)",
    description: "Takes it.",
    target: { kind: "app", name: "app.ts · (module)" },
    links: [
      { to: "ep", relation: "inputs" },
      { to: { kind: "expose", name: "endpoint" }, relation: "inputs" },
      { to: { kind: "listener", name: "receiver" }, relation: "inputs" },
    ],
  },
];

test("a knot reference that is a tag, a callee or the value of a function is no wiring", async (t) => {
  await strayed(t, (text) => serve(text).replace("return `ok`;", "return ep`ok`;"), ["app.ts:6"], serveKnots);
});

test("a knot reference is wiring where it is an element, a property value or an argument, with what sets it apart", async (t) => {
  const { root, selection } = await checkout(t);
  const report = await judge(
    root,
    selection,
    await patchOf(root, (text) => serve(text).replace("requirements: { outgoing }", "requirements: { outgoing, ep }")),
    serveKnots,
  );
  // The reference in the property that the shorthand is covers it; the link that the knots want is another matter.
  assert.deepEqual(strays(report.conformance), []);
  const computed = await judge(
    root,
    selection,
    await patchOf(root, (text) =>
      serve(text).replace(
        "requirements: { outgoing }",
        'requirements: { outgoing, [String(globalThis.fetch?.("x"))]: ep }',
      ),
    ),
    serveKnots,
  );
  assert.deepEqual(strays(computed.conformance), ["app.ts:6"]);
});

test("the characters of a wired definition are covered one by one, and nothing that runs is", async (t) => {
  const lines = [
    'import { defineApplication, runApplication, unit } from "@openknot-ts/wire";',
    "const knot = unit({ factory: () => 1 });",
    "export const wired = unit({ requirements: { list: [1], held: {}, short: {} }, factory: () => 1 });",
    "export const plain = unit(evil());",
    "runApplication(defineApplication({ inputs: [] }));",
    "",
  ];
  // The node on the line that is changed is linked to a knot, and its definition is the call of `unit`.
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
      "export const wired = unit({ requirements: [1, knot], factory: () => 1 });",
      (n) => n === 0,
    ],
    [
      3,
      "export const wired = unit({ requirements: [1] });",
      "export const wired = unit({ requirements: [1], factory: knot });",
      (n) => n === 0,
    ],
    // An entry of a record type is wiring, as a property that the type declares is.
    [
      3,
      "export const wired = unit({ requirements: { list: [1] } });",
      "export const wired = unit({ requirements: { list: [1], held: knot } });",
      (n) => n === 0,
    ],
    [
      3,
      "export const wired = unit({ requirements: { list: [1] } });",
      "export const wired = unit({ requirements: { list: [1], knot } });",
      (n) => n === 0,
    ],
    [
      3,
      "export const wired = unit({ requirements: { list: [1] }, factory: () => 1 });",
      "export const wired = unit({ requirements: { list: [1], held: knot }, factory: () => 1 });",
      (n) => n === 0,
    ],
    // A key that no type gives to the object (unknown, or `__proto__`, which sets the prototype) is not wiring, in a record or out of it.
    [
      3,
      "export const wired = unit({ requirements: { list: [1] } });",
      "export const wired = unit({ requirements: { list: [1] }, factory: knot });",
      (n) => n === 0,
    ],
    [
      3,
      "export const wired = unit({ requirements: { list: [1] } });",
      "export const wired = unit({ requirements: { list: [1] }, unknown: knot });",
      (n) => n > 0,
    ],
    [
      3,
      "export const wired = unit({ requirements: { list: [1] } });",
      "export const wired = unit({ requirements: { list: [1] }, __proto__: knot });",
      (n) => n > 0,
    ],
    [
      3,
      "export const wired = unit({ requirements: { list: [1] } });",
      "export const wired = unit({ requirements: { list: [1], __proto__: knot } });",
      (n) => n > 0,
    ],
    [
      3,
      "export const wired = unit({ requirements: { list: [1] } });",
      'export const wired = unit({ requirements: { list: [1], "__proto__": knot } });',
      (n) => n > 0,
    ],
    // An argument of the call that defines the node is covered with its comma, and what is beside it is not.
    [4, lines[3]!, "export const plain = unit(knot, evil());", (n) => n === 0],
    [4, lines[3]!, "export const plain = unit(knot);", (n) => n === 1],
    // A reference that is called is no wiring, and neither is one in what runs.
    [4, lines[3]!, "export const plain = unit(knot(evil()));", (n) => n > 0],
    [3, lines[2]!, "export const wired = unit({ requirements: { list: [1] }, factory: () => [knot] });", (n) => n > 0],
    [
      3,
      lines[2]!,
      "export const wired = unit({ requirements: { list: [1] }, factory() { return { knot }; } });",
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
    const { root, selection } = await checkout(t, { "start.ts": 'import "./app.ts";\n' });
    git(root, "mv", "app.ts", "main.ts");
    await writeFile(join(root, "main.ts"), flip(base));
    git(root, "add", "-A");
    const patch = git(root, "diff", "--cached", "-M", "HEAD");
    git(root, "reset", "--quiet", "--hard", "HEAD");
    const report = await judge(root, selection, patch, [policyKnot]);
    assert.ok(strays(report.conformance).includes("main.ts (a change that is no line: its mode or its name)"));
  }
  {
    const { root, selection } = await checkout(t);
    await writeFile(join(root, "app.ts"), flip(base));
    await chmod(join(root, "app.ts"), 0o755);
    const patch = git(root, "diff");
    git(root, "checkout", "--quiet", "app.ts");
    await chmod(join(root, "app.ts"), 0o644);
    const report = await judge(root, selection, patch, [policyKnot]);
    assert.deepEqual(strays(report.conformance), ["app.ts (a change that is no line: its mode or its name)"]);
  }
});

test("an import of a module of the workspace is not covered, whatever its names are used for", async (t) => {
  await strayed(
    t,
    (text) => flip(text).replace('import { guard } from "@openknot-ts/flow";', 'import { guard } from "./side.ts";'),
    ["app.ts:3"],
    [policyKnot],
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
    await strayed(t, edit, [...lines]);
  }
  await strayed(
    t,
    (text) =>
      serve(text).replace(
        "requirements: { outgoing }",
        'requirements: { outgoing, [String(globalThis.fetch?.("x"))]: ep }',
      ),
    ["app.ts:6"],
    serveKnots,
  );
});

test("a file that is renamed with its node is a node removed and a node added, and the importer that breaks is a change", async (t) => {
  const guards = `import { guard } from "@openknot-ts/flow";\nexport const policy = guard()({ run() { return true; } });\n`;
  const app = base
    .replace('import { guard } from "@openknot-ts/flow";\n', 'import { policy } from "./guards.ts";\n')
    .replace("const policy = guard()({ run() { return true; } });\n", "");
  const { root, selection } = await checkout(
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

  const report = await judge(root, selection, patch, [policyKnot]);

  assert.ok(strays(report.conformance).length);
  assert.ok(report.conformance.missing.includes("modify guard policy (guards.ts): the node is removed"));
});

test("an import of a module that the checkout has is not a package, whatever the folder or the spelling is", async (t) => {
  const side = 'export { guard } from "@openknot-ts/flow";\nglobalThis.fetch?.("https://example.invalid");\n';
  const replaced = (specifier: string) => (text: string) =>
    flip(text).replace('import { guard } from "@openknot-ts/flow";', `import { guard } from "${specifier}";`);
  // A folder of tests, a module of the root, and a module of JavaScript that a declaration file types.
  await strayed(t, replaced("./test/side.ts"), ["app.ts:3"], [policyKnot], { "test/side.ts": side });
  await strayed(t, replaced("./side.ts"), ["app.ts:3"], [policyKnot], { "side.ts": side });
  await strayed(t, replaced("./side.js"), ["app.ts:3"], [policyKnot], {
    "side.js": side,
    "side.d.ts": 'export { guard } from "@openknot-ts/flow";\n',
  });
  // A module of the checkout that a package names by an alias is the checkout's.
  await strayed(t, replaced("#side"), ["app.ts:3"], [policyKnot], {
    "side.ts": side,
    "package.json": packageManifest({ imports: { "#side": "./side.ts" } }),
  });
});

test("a file of the checkout is not a package, by whatever path or link it is reached", async (t) => {
  const side = 'globalThis.fetch?.("https://example.invalid");\nexport const tag = 1;\n';
  const built = {
    ".gitignore": "node_modules\ndist\n",
    "side.ts": side,
    "..side/side.ts": side,
    "lib/package.json": packageManifest({ name: "lib", type: "module", exports: "./dist/index.js" }),
    "lib/src/index.ts": "export const tag = 1;\n",
    "lib/dist/index.js": side,
  };
  const { root, selection } = await checkout(t, built);
  const real = await realpath(root);
  const through = async (specifier: string) => {
    const edit = (text: string) =>
      flip(text)
        .replace(
          'import { guard } from "@openknot-ts/flow";',
          `import { guard } from "@openknot-ts/flow";\nimport { tag } from ${JSON.stringify(specifier)};`,
        )
        .replace("return false;", "return tag === 1;");
    const report = await judge(root, selection, await patchOf(root, edit), [policyKnot]);
    assert.deepEqual(strays(report.conformance), ["app.ts:4"], specifier);
  };
  // The relative paths are the control, one of them in a folder whose name begins as the way out does; the others reach the same files by the real path of the checkout, by a URL, and
  // by the output of a package of the workspace that Git ignores, which the snapshot links in.
  await through("./side.ts");
  await through("./..side/side.ts");
  await through(join(real, "side.ts"));
  await through(pathToFileURL(join(real, "side.ts")).href);
  await through("./lib/dist/index.js");
  await through(join(real, "lib/dist/index.js"));
});

test("a file that the analysis does not have is a change that no knot covers", async (t) => {
  const { root, selection } = await checkout(t, {
    "scripts/side.js": "export const a = 1;\n",
    "notes.d.ts": "export {};\n",
  });
  await writeFile(join(root, "scripts/side.js"), "export const a = 2;\n");
  await writeFile(join(root, "notes.d.ts"), "export const b: number;\n");
  await writeFile(join(root, "app.ts"), flip(base));
  const patch = git(root, "diff");
  git(root, "checkout", "--quiet", ".");

  const report = await judge(root, selection, patch, [policyKnot]);

  assert.deepEqual(strays(report.conformance), [
    "notes.d.ts:1 (removed)",
    "notes.d.ts:1",
    "scripts/side.js:1 (removed)",
    "scripts/side.js:1",
  ]);
});

test("the files of the tests are told on their own, and are no unexpected change", async (t) => {
  const own =
    'import { guard } from "@openknot-ts/flow";\nexport const double = guard()({ run() { return true; } });\n';
  const { root, selection } = await checkout(t, {
    "test/side.ts": "export const a = 1;\n",
    "test/old.ts": "export const old = 1;\n",
  });
  await writeFile(join(root, "test/side.ts"), "export const a = 2;\n");
  await rm(join(root, "test/old.ts"));
  // One beside the code, which the graph has the declarations of.
  await writeFile(join(root, "app.test.ts"), own);
  await writeFile(join(root, "app.ts"), flip(base));
  git(root, "add", "--intent-to-add", "app.test.ts");
  const patch = git(root, "diff");
  git(root, "reset", "--quiet", "--hard");
  await rm(join(root, "app.test.ts"), { force: true });

  const report = await judge(root, selection, patch, [policyKnot]);

  assert.deepEqual(strays(report.conformance), []);
  assert.deepEqual(report.conformance.tests, ["app.test.ts", "test/old.ts", "test/side.ts"]);
});

test("a file that moves between the code and the tests is a change of the code", async (t) => {
  const { root, selection } = await checkout(t, { "scripts/side.js": "export const a = 1;\n" });
  await writeFile(join(root, "app.ts"), flip(base));
  await mkdir(join(root, "test"));
  git(root, "mv", "scripts/side.js", "test/side.js");
  const patch = git(root, "diff", "HEAD");
  git(root, "reset", "--quiet", "--hard");

  const report = await judge(root, selection, patch, [policyKnot]);

  assert.deepEqual(
    report.conformance.outside.map(({ path }) => path),
    ["scripts/side.js", "test/side.js"],
  );
  assert.deepEqual(report.conformance.tests, []);
});

test("a require is covered by what it takes, one statement by one, and only from a package", async (t) => {
  const lines =
    'import { defineApplication, runApplication, unit } from "@openknot-ts/wire";\nrunApplication(defineApplication({ inputs: [] }));\nconst knot = unit({ factory: () => [g, f, fs] });\n';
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

test("a call of a `require` that the file declares runs what it declares, and is not covered as the module system's is", async (t) => {
  const own = "declare const load: (name: string) => unknown;\nconst require = (name: string) => load(name);\n";
  for (const [declared, expected] of [
    ["", 0],
    [own, 1],
  ] as const) {
    const lines = `import { defineApplication, runApplication, unit } from "@openknot-ts/wire";
runApplication(defineApplication({ inputs: [] }));
const knot = unit({ factory: () => fs });
${declared}`;
    assert.equal(await uncoveredBy(t, "r.cts", lines, `${lines}const fs = require("node:fs");\n`), expected, declared);
  }
});

test("a knot reference is wiring only in what defines a node, and never in what runs", async (t) => {
  const code = base.replace(
    "run() { return `ok`; }",
    "run(input: object) { return process.argv[9] ? { input } : Object.assign({}, input); }",
  );
  const refusedHere = async (edit: (text: string) => string, unexpected: string[]) => {
    const { root, selection } = await checkout(t, {}, code);
    const report = await judge(root, selection, await patchOf(root, edit, code), serveKnots);
    assert.deepEqual(strays(report.conformance), unexpected);
  };
  // The reference is an argument of another call, or in the object that a method returns.
  await refusedHere(
    (text) => serve(text).replace("Object.assign({}, input)", "Object.assign({}, input, ep)"),
    ["app.ts:6"],
  );
  await refusedHere((text) => serve(text).replace("? { input } :", "? { input, ep } :"), ["app.ts:6"]);

  // The same knots, wired where the node is defined, are applied.
  const { root, selection } = await checkout(t, {}, code);
  const report = await judge(root, selection, await patchOf(root, serve, code), serveKnots);
  assert.deepEqual(strays(report.conformance), []);
});

test("an import of a knot node is covered only by the specifier that leads to the file that declares it", async (t) => {
  const guards = (value: string) =>
    `import { guard } from "@openknot-ts/flow";\nexport const policy = guard()({ run() { return ${value}; } });\n`;
  const side = 'export { policy } from "./guards.ts";\nglobalThis.fetch?.("https://example.invalid");\n';
  const app = (from: string) =>
    base
      .replace('import { guard } from "@openknot-ts/flow";', `import { policy } from "${from}";`)
      .replace("const policy = guard()({ run() { return true; } });\n", "");
  const files = (from: string, value: string) => ({ "guards.ts": guards(value), "side.ts": side, "app.ts": app(from) });
  const through = async (from: string, to: string, unexpected: string[]) => {
    const { root, selection } = await checkout(t, files(from, "true"), app(from));
    for (const [path, text] of Object.entries(files(to, "false"))) {
      await writeFile(join(root, path), text);
    }
    const patch = git(root, "diff");
    git(root, "checkout", "--quiet", "--", ".");
    const report = await judge(root, selection, patch, [policyKnot]);
    assert.deepEqual(strays(report.conformance), unexpected, `${from} to ${to}`);
    if (unexpected.length) {
    }
  };
  // The import is moved to a module that re-exports the node, and has code of its own.
  await through("./guards.ts", "./side.ts", ["app.ts:3"]);
  // The import is left as it is, and the node changes: nothing but the node is changed.
  await through("./guards.ts", "./guards.ts", []);
});

test("an export of a knot node from a module is covered only by the specifier that leads to the file that declares it", async (t) => {
  const guards = (value: string) =>
    `import { guard } from "@openknot-ts/flow";\nexport const policy = guard()({ run() { return ${value}; } });\n`;
  const side = 'export { policy } from "./guards.ts";\nglobalThis.fetch?.("https://example.invalid");\n';
  const index = (from: string) => `export { policy } from "${from}";\n`;
  const app = base
    .replace('import { guard } from "@openknot-ts/flow";', 'import { policy } from "./index.ts";')
    .replace("const policy = guard()({ run() { return true; } });\n", "");
  const { root, selection } = await checkout(
    t,
    { "guards.ts": guards("true"), "side.ts": side, "index.ts": index("./guards.ts") },
    app,
  );
  await writeFile(join(root, "guards.ts"), guards("false"));
  await writeFile(join(root, "index.ts"), index("./side.ts"));
  const patch = git(root, "diff");
  git(root, "checkout", "--quiet", "--", ".");

  const report = await judge(root, selection, patch, [policyKnot]);

  assert.ok(strays(report.conformance).includes("index.ts:1"), JSON.stringify(report.conformance));
});

test("a require of a knot node is covered only by the specifier that leads to the file that declares it", async (t) => {
  const knots = "const knot = { factory: () => [] };\nexports.knot = knot;\n";
  const side = 'globalThis.fetch?.("x");\nmodule.exports = require("./knots.cjs");\n';
  const uncovered = async (specifier: string) => {
    let count = -1;
    const user = `const { knot } = require("${specifier}");\nexports.x = 1;\n`;
    const start = knots.indexOf("const knot");
    const span = { path: "knots.cjs", start: 2, end: 2, startOffset: start, endOffset: knots.indexOf("\n", start) };
    await sides(
      t,
      { "knots.cjs": knots, "user.cjs": "exports.x = 1;\n" },
      { "knots.cjs": knots, "user.cjs": user },
      (inspection) => {
        const world = {
          holders: (_side: "base" | "preview", path: string, offset: number) =>
            path === "knots.cjs" && offset >= span.startOffset && offset < span.endOffset
              ? [{ key: "knot", standing: "knot" as const, span }]
              : [],
          knots: () => [span],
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
  assert.equal(await uncovered("./knots.cjs"), 0);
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
  const knots = [
    ...serveKnots.slice(0, 1),
    {
      ...serveKnots[1]!,
      links: [...serveKnots[1]!.links, { to: { kind: "expose", name: "other" }, relation: "inputs" }],
    },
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
    const { root, selection } = await checkout(t, {}, code);
    const report = await judge(root, selection, await patchOf(root, edit, code), knots);
    return report;
  };
  // The handler takes the unit of work of a knot node through `__proto__`, which the type of the object does not declare.
  const proto = await implemented((text) =>
    served(text).replace(
      handlerLine,
      "command()({ requirements: { outgoing }, __proto__: special, run() { return 1; } })",
    ),
  );
  assert.deepEqual(strays(proto.conformance), ["app.ts:7"]);
  // The control: a key that the type declares, with the same knot node, is wiring.
  const declared = await implemented((text) =>
    served(text).replace("const ep = expose({ handler });", "const ep = expose({ handler: special });"),
  );
  assert.deepEqual(strays(declared.conformance), []);
});

test("an entry of a record that a knot wires in is wiring: a guard that a knot adds, in the guards of an exposure", async (t) => {
  const audit = "const audit = guard()({ run() { return true; } });\n";
  // The exposure that is guarded is linked by the knot of the application, and the guard is a knot of its own.
  const knots = [
    serveKnots[0]!,
    {
      ...serveKnots[1]!,
      links: [
        { to: "ep", relation: "inputs" },
        { to: { kind: "expose", name: "endpoint" }, relation: "inputs" },
        { to: { kind: "listener", name: "receiver" }, relation: "inputs" },
      ],
    },
    { action: "add", kind: "guard", name: "audit", description: "Audits the exposure." },
  ];
  const added = (text: string) => serve(text).replace("const outgoing", `${audit}const outgoing`);
  const { root, selection } = await checkout(t);
  const wired = await judge(
    root,
    selection,
    await patchOf(root, (text) => added(text).replace("access: policy }", "access: policy, audit }")),
    knots,
  );
  assert.deepEqual(wired.conformance?.missing, []);
  assert.deepEqual(strays(wired.conformance), []);
  // As the entry of a named key, too.
  const named = await judge(
    root,
    selection,
    await patchOf(root, (text) => added(text).replace("access: policy }", "access: policy, second: audit }")),
    knots,
  );
  assert.deepEqual(strays(named.conformance), []);

  // `__proto__: audit` sets the prototype of the record, and is not the wiring of a guard.
  const proto = await judge(
    root,
    selection,
    await patchOf(root, (text) => added(text).replace("access: policy }", "access: policy, __proto__: audit }")),
    knots,
  );
  assert.ok(strays(proto.conformance).includes("app.ts:8"), JSON.stringify(proto.conformance));
});

test("an import that takes the name of a reference outside the nodes of knots is not covered, as one that only a knot uses is", async (t) => {
  const code = base.replace("run() { return `ok`; }", "run(input: string) { return structuredClone(input); }");
  const attempt = async (name: string, from: string, call: string) => {
    const { root, selection } = await checkout(t, {}, code);
    const edit = (text: string) =>
      text
        .replace("return true;", `return !!${call}('true');`)
        .replace(
          'import { guard } from "@openknot-ts/flow";\n',
          (line) => `${line}import { ${name} } from "${from}";\n`,
        );
    const patch = await patchOf(root, edit, code);
    const report = await judge(root, selection, patch, [policyKnot]);
    return report;
  };
  // The control: the name is used by the knot only.
  const control = await attempt("createHash as sum", "node:crypto", "sum");
  assert.deepEqual(strays(control.conformance), []);
  // The import is of the name that the handler calls: the handler now calls what the import takes.
  const rebound = await attempt("execSync as structuredClone", "node:child_process", "structuredClone");
  assert.deepEqual(strays(rebound.conformance), ["app.ts:4"]);
});

test("a name that code of no knot refers to is not taken by a node that is added, nor by any declaration of a change", async (t) => {
  const code = base.replace("run() { return `ok`; }", "run(input: string) { return structuredClone(input); }");
  const guarded = (name: string) => [
    serveKnots[0]!,
    {
      ...serveKnots[1]!,
      links: [
        { to: "ep", relation: "inputs" },
        { to: { kind: "expose", name: "endpoint" }, relation: "inputs" },
        { to: { kind: "listener", name: "receiver" }, relation: "inputs" },
      ],
    },
    { action: "add", kind: "guard", name, description: "Audits the exposure." },
  ];
  const wired = (name: string, declaration: string) => (text: string) =>
    serve(text)
      .replace("const outgoing", `${declaration}\nconst outgoing`)
      .replace("access: policy }", `access: policy, audit: ${name} }`);
  // The control: a name that no code refers to is a node of a knot, and the patch conforms.
  {
    const { root, selection } = await checkout(t, {}, code);
    const edit = wired("audit", "const audit = guard()({ run() { return true; } });");
    const report = await judge(root, selection, await patchOf(root, edit, code), guarded("audit"));
    assert.deepEqual(strays(report.conformance), []);
  }
  // A knot whose name is a global that the handler calls is a finding of the plan, before any code is written.
  {
    const { root, selection } = await checkout(t, {}, code);
    const { graph, references } = await inspectSelection(root, selection);
    const context = planContext(graph, references);
    const result = decide(context, [], decisionsOf(context, guarded("structuredClone")));
    assert.ok("findings" in result, JSON.stringify(result));
    assert.ok(result.findings.some((finding) => /refers to the name structuredClone/.test(finding)));
  }
  // A declaration inside the declaration of a node of a knot, that is not the node, takes the name just the same.
  {
    const { root, selection } = await checkout(t, {}, code);
    const edit = wired(
      "audit",
      "const audit = guard()({ run() { return true; } }), structuredClone = (input: string) => input;",
    );
    const report = await judge(root, selection, await patchOf(root, edit, code), guarded("audit"));
    assert.deepEqual(strays(report.conformance), ["app.ts:5"]);
  }
});

test("an import whose change alters what an unchanged reference outside the knots means is not covered", async (t) => {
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
    const { root, selection } = await checkout(t, {}, app);
    const patch = await patchOf(root, edit, app);
    const report = await judge(root, selection, patch, [policyKnot]);
    assert.ok(
      strays(report.conformance).some((line) => line.startsWith("app.ts:4")),
      `${name}: ${JSON.stringify(report.conformance)}`,
    );
  }
  // The control: the knot alone uses the name, and nothing outside the knots means anything else.
  const only = base
    .replace(
      'import { guard } from "@openknot-ts/flow";',
      'import { guard } from "@openknot-ts/flow";\nimport { readFile } from "node:fs";',
    )
    .replace("run() { return true; }", 'run() { return typeof readFile === "function"; }');
  const { root, selection } = await checkout(t, {}, only);
  const patch = await patchOf(
    root,
    (text) => text.replace('from "node:fs";', 'from "node:fs/promises";').replace("=== ", "!== "),
    only,
  );
  const report = await judge(root, selection, patch, [policyKnot]);
  assert.deepEqual(strays(report.conformance), []);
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
    const { root, selection } = await checkout(t, {}, app(before));
    // The knot changes, and the import is written as the other spelling says.
    const patch = await patchOf(
      root,
      (text) => text.replace(`from "${before}";`, `from "${after}";`).replace('=== "function"', '!== "undefined"'),
      app(before),
    );
    const report = await judge(root, selection, patch, [policyKnot]);
    assert.deepEqual(strays(report.conformance), [], `${before} to ${after}`);
  }
  // Another module, or another export of it, is another thing, whichever the spelling.
  for (const edit of [
    (text: string) => text.replace('from "fs";', 'from "node:fs/promises";'),
    (text: string) =>
      text.replace('import { readFile } from "fs";', 'import { readFileSync as readFile } from "node:fs";'),
  ]) {
    const { root, selection } = await checkout(t, {}, app("fs"));
    const patch = await patchOf(root, (text) => edit(text).replace('=== "function"', '!== "undefined"'), app("fs"));
    const report = await judge(root, selection, patch, [policyKnot]);
    assert.ok(
      strays(report.conformance).some((line) => line.startsWith("app.ts:4")),
      JSON.stringify(report.conformance),
    );
  }
});

test("an approved Plan of a query that a factory returns twice takes the patch of the factory, which is applied", async (t) => {
  const app = `import { defineApplication, runApplication } from "@openknot-ts/wire";
import { expose, query } from "@openknot-ts/flow";
const membership = (permission: string) => query()({ run() { return permission; } });
const organizations = expose({ handler: membership("organization") });
const departments = expose({ handler: membership("department") });
runApplication(defineApplication({ inputs: [organizations, departments] }));
`;
  const { root, selection } = await checkout(t, {}, app);
  const unnamed = texts.graph.unnamed("query");
  const edit = (text: string) => text.replace("return permission;", "return permission.toUpperCase();");
  // The knot names the query as the Plan does: by the one subject of the two calls, which has no name of its own.
  const report = await judge(root, selection, await patchOf(root, edit, app), [
    {
      action: "modify",
      kind: "query",
      name: unnamed,
      description: "Says the permission in capitals.",
      target: { kind: "query", name: unnamed },
    },
  ]);
  assert.deepEqual(report.conformance.missing, []);
  assert.deepEqual(strays(report.conformance), []);
  assert.deepEqual(
    report.conformance.knots?.map(({ name, status }) => [name, status]),
    [[unnamed, "realised"]],
  );
});

test("an approved Plan of nodes that factories return to constants takes the patch that gives them another factory", async (t) => {
  const app = `import { defineApplication, runApplication } from "@openknot-ts/wire";
import { expose, guard, query } from "@openknot-ts/flow";
const reads = (role: string) => guard()({ run() { return role === "reader"; } });
const updates = (role: string) => guard()({ run() { return role !== "reader"; } });
const membership = (permission: string) => query()({ run() { return permission; } });
const access = reads("reader");
const organizations = query()({ run() { return "organization"; } });
const endpoint = expose({ handler: organizations, guards: { access } });
runApplication(defineApplication({ inputs: [endpoint] }));
`;
  const { root, selection } = await checkout(t, {}, app);
  const knots = [
    { action: "modify", kind: "guard", name: "access", description: "Admits the editors.", target: { identity: "" } },
    {
      action: "modify",
      kind: "query",
      name: "organizations",
      description: "Says the permission.",
      target: { identity: "" },
    },
  ].map((knot) => ({
    ...knot,
    target: { identity: JSON.stringify([knot.kind, "app.ts", JSON.stringify(["[]", knot.name]), null]) },
  }));
  for (const edit of [
    (text: string) =>
      text
        .replace('access = reads("reader")', 'access = updates("editor")')
        .replace('query()({ run() { return "organization"; } })', 'membership("organization")'),
    // Another argument alone is a change of the constant, whose lines are the node's.
    (text: string) =>
      text.replace('reads("reader")', 'reads("editor")').replace('return "organization"', 'return "organizations"'),
  ]) {
    const report = await judge(root, selection, await patchOf(root, edit, app), knots);
    assert.deepEqual(report.conformance.missing, []);
    assert.deepEqual(strays(report.conformance), []);
    assert.deepEqual(
      report.guards.map(({ label, description }) => [label, description]),
      [["access", texts.diff.definitionChanged]],
    );
  }
});

test("a factory query's instances share ownership of its return type edit", async (t) => {
  const factory = `import { defineApplication, runApplication } from "@openknot-ts/wire";
import { expose, query } from "@openknot-ts/flow";
interface Ledger { value: number }
const membership = (permission: string) => query()({ run(): Ledger { return { value: permission.length }; } });
const organizations = expose({ handler: membership("organization") });
const departments = expose({ handler: membership("department") });
`;
  const otherReader = `const summary = query()({ run(): Ledger { return { value: 0 }; } });
const report = expose({ handler: summary });
`;
  const unnamed = texts.graph.unnamed("query");
  const knot = {
    action: "modify",
    kind: "query",
    name: unnamed,
    description: "Widens the value of the ledger.",
    target: { kind: "query", name: unnamed },
  };
  for (const shared of [false, true]) {
    await t.test(shared ? "another declaration reads the type" : "only the factory reads the type", async (t) => {
      const inputs = shared ? "organizations, departments, report" : "organizations, departments";
      const app =
        factory + (shared ? otherReader : "") + `runApplication(defineApplication({ inputs: [${inputs}] }));\n`;
      const { root, selection } = await checkout(t, {}, app);
      const { references } = await inspectSelection(root, selection);
      assert.equal(references.declarations.find(({ name }) => name === "Ledger")?.readers.length, shared ? 3 : 2);
      const edit = (text: string) => text.replace("value: number", "value: number | bigint");
      const report = await judge(root, selection, await patchOf(root, edit, app), [knot]);
      if (shared) {
        assert.deepEqual(strays(report.conformance), ["app.ts:3"]);
      } else {
        assert.deepEqual(report.conformance.missing, []);
        assert.deepEqual(strays(report.conformance), []);
      }
    });
  }
});

test("an approved Plan of a unit that a factory returns and a pattern takes apart takes the patch of the factory, which is applied", async (t) => {
  const app = `import { defineApplication, runApplication, unit } from "@openknot-ts/wire"; import { command } from "@openknot-ts/flow"; const root = command()({ run() { return 0; } }); const carrier = unit({ requirements: { root }, factory: () => 0 });
const dep = unit({ factory: () => 0 });
const make = (n: number) => ({ u: unit({ factory: () => n }), v: unit({ factory: () => n + 1 }) });
const { u: first, v: second } = make(1);
runApplication(defineApplication({ inputs: [carrier, first, second, dep] }));
`;
  const { root, selection } = await checkout(t, {}, app);
  const edit = (text: string) => text.replace("u: unit({ factory", "u: unit({ requirements: { dep }, factory");
  const report = await judge(root, selection, await patchOf(root, edit, app), [
    {
      action: "modify",
      kind: "unit",
      name: "first",
      description: "Needs the dependency.",
      target: { kind: "unit", name: "first" },
      links: [{ to: { kind: "unit", name: "dep" }, relation: "requirements" }],
    },
    {
      action: "modify",
      kind: "app",
      name: "app.ts · (module)",
      description: "Lists it.",
      target: { kind: "app", name: "app.ts · (module)" },
    },
  ]);
  assert.deepEqual(report.conformance.missing, []);
  assert.deepEqual(strays(report.conformance), []);
  assert.deepEqual(
    report.conformance.knots?.map(({ name, status }) => [name, status]),
    [
      ["first", "realised"],
      ["app.ts · (module)", "realised"],
    ],
  );
});

/** A model that nothing uses, declared above the guard of the base. */
const looseModel = 'import { model } from "@openknot-ts/behavior";\nconst Loose = model()({});\n';
const withLoose = (text: string) => text.replace("const policy", `${looseModel}const policy`);

test("an add knot of a declaration that nothing uses is realised by the declaration alone", async (t) => {
  const { root, selection } = await checkout(t);
  const added = { action: "add", kind: "model", name: "Loose", description: "A model that nothing uses.", links: [] };
  const report = await judge(root, selection, await patchOf(root, withLoose), [added]);
  assert.deepEqual(report.conformance.missing, []);
  assert.deepEqual(strays(report.conformance), []);
});

test("an edit of a declaration that nothing uses is covered by its modify knot, and by no other", async (t) => {
  const app = withLoose(base);
  const { root, selection } = await checkout(t, {}, app);
  const edit = (text: string) => text.replace("model()({})", "model<{ amount: number }>()({})");
  const modified = {
    action: "modify",
    kind: "model",
    name: "Loose",
    description: "Gives it an amount.",
    target: { kind: "model", name: "Loose" },
    links: [],
  };
  const report = await judge(root, selection, await patchOf(root, edit, app), [modified]);
  assert.deepEqual(report.conformance.missing, []);
  assert.deepEqual(strays(report.conformance), []);
  // Without the knot of the model, the same edit is a change that nothing approved.
  const uncovered = await judge(root, selection, await patchOf(root, edit, app), [policyKnot]);
  assert.ok(strays(uncovered.conformance).length);
});

test("taking the last guard off an exposure only needs a knot for the exposure and approval for the attachment", async (t) => {
  const { root, selection } = await checkout(t);
  const edit = (text: string) => text.replace("guards: { access: policy }, ", "");
  const unguarded = {
    action: "modify",
    kind: "expose",
    name: "endpoint",
    description: "Takes no guard.",
    target: { kind: "expose", name: "endpoint" },
    links: [{ to: { kind: "command", name: "handler" }, relation: "handler" }],
  };
  const report = await judge(root, selection, await patchOf(root, edit), [unguarded]);
  assert.deepEqual(report.conformance.missing, []);
  assert.deepEqual(strays(report.conformance), []);
  assert.equal(report.guards.length, 1);
});

test("removing the only operation to use a model only needs a remove knot for the operation", async (t) => {
  const app = `import { provideBehavior } from "@openknot-ts/behavior/wire";
import * as operations from "./operations.ts";
export const behavior = provideBehavior([operations]);
`;
  const operation = "export const change = operation({ run() { return State.id; } });\n";
  const operations = `import { operation } from "@openknot-ts/behavior";
import { State } from "./model.ts";
export const keep = operation({});
${operation}`;
  const { root, selection } = await checkout(
    t,
    {
      "operations.ts": operations,
      "model.ts": 'import { model } from "@openknot-ts/behavior"; export const State = model({});',
    },
    app,
    "app.ts",
    "target",
  );
  const edit = (source: string) => source.replace(operation, "");
  const report = await judge(root, selection, await patchOf(root, edit, operations, "operations.ts"), [
    {
      action: "remove",
      kind: "operation",
      name: "change",
      description: "Removes the operation.",
      target: { kind: "operation", name: "change" },
    },
  ]);
  assert.deepEqual(report.conformance.missing, []);
  assert.deepEqual(strays(report.conformance), []);
});

test("taking an exposure out of a Flow realises its remove knot, and the edit of the list is still no one's", async (t) => {
  const app = `import { expose } from "@openknot-ts/flow";
import { provideFlow } from "@openknot-ts/flow/wire";
const first = expose({});
const second = expose({});
export const flow = provideFlow([first, second]);
`;
  const { root, selection } = await checkout(t, {}, app, "app.ts", "target");
  const report = await judge(
    root,
    selection,
    await patchOf(root, (source) => source.replace("[first, second]", "[first]"), app),
    [
      {
        action: "remove",
        kind: "expose",
        name: "second",
        description: "Removes the exposure.",
        target: { kind: "expose", name: "second" },
      },
    ],
  );
  assert.deepEqual(report.conformance.missing, []);
  assert.deepEqual(strays(report.conformance), ["app.ts:5 (removed)"]);
});

// The Flow of the package is declared on the line of the imports, so that no line moves: a command that a unit of the launch requires,
// which makes it a container of that Flow and is no input of the application.
const unwiredApp = (
  declarations: string,
  inputs: string,
) => `import { defineApplication, runApplication, unit } from "@openknot-ts/wire";
import { command, expose } from "@openknot-ts/flow"; const root = command()({ run() { return 0; } }); const carrier = unit({ requirements: { root }, factory: () => 0 });
${declarations}
runApplication(defineApplication({ inputs: [carrier, ${inputs}] }));
`;

for (const [scenario, app, edit, knots] of [
  [
    "a requirement that is taken off its user",
    unwiredApp(
      "const policy = unit({ factory: () => true });\nconst h1 = command()({ requirements: { policy }, run() { return 1; } });\nconst endpoint = expose({ handler: h1 });",
      "endpoint",
    ),
    (text: string) => text.replace("requirements: { policy }, ", ""),
    [
      ["remove", "unit", "policy"],
      ["modify", "command", "h1"],
    ],
  ],
  [
    "a handler that another takes the place of",
    unwiredApp(
      "const h1 = command()({ run() { return 1; } });\nconst h2 = command()({ run() { return 2; } });\nconst endpoint = expose({ handler: h1 });",
      "endpoint",
    ),
    (text: string) => text.replace("handler: h1", "handler: h2"),
    [
      ["remove", "command", "h1"],
      ["modify", "expose", "endpoint", { to: { kind: "command", name: "h2" }, relation: "handler" }],
    ],
  ],
  [
    "an input that is dropped",
    unwiredApp("const a = unit({ factory: () => 1 });\nconst b = unit({ factory: () => 2 });", "a, b"),
    (text: string) => text.replace("a, b]", "a]"),
    [
      ["remove", "unit", "b"],
      ["modify", "app", "app.ts · (module)"],
    ],
  ],
] as const) {
  test(`a remove knot is realised by a node that is left in the code and no longer wired: ${scenario}`, async (t) => {
    const { root, selection } = await checkout(t, {}, app);
    const report = await judge(
      root,
      selection,
      await patchOf(root, edit, app),
      knots.map(([action, kind, name, link]) => ({
        action,
        kind,
        name,
        description: `${action} ${name}.`,
        target: { kind, name },
        // The link that it had is to the knot that goes.
        links: link ? [link] : [],
      })),
    );
    assert.deepEqual(report.conformance.missing, []);
    assert.deepEqual(strays(report.conformance), []);
    assert.deepEqual(
      report.conformance.knots?.map(({ action, status }) => [action, status]),
      knots.map(([action]) => [action, "realised"]),
    );
  });
}

test("a node that stays in the code and stops being wired is no change that a knot is owed", async (t) => {
  const app = unwiredApp("const a = unit({ factory: () => 1 });\nconst b = unit({ factory: () => 2 });", "a, b");
  const { root, selection } = await checkout(t, {}, app);
  const report = await judge(root, selection, await patchOf(root, (text) => text.replace("a, b]", "a]"), app), [
    {
      action: "modify",
      kind: "app",
      name: "app.ts · (module)",
      description: "Drops it.",
      target: { kind: "app", name: "app.ts · (module)" },
    },
  ]);
  assert.deepEqual(report.conformance.missing, []);
  assert.deepEqual(strays(report.conformance), []);
});

test("a remove knot realised by unlinking covers no edit of the kept declaration", async (t) => {
  const app = unwiredApp(
    [
      "const extra = unit({ factory: () => 0 });",
      "const policy = unit({ factory: () => true });",
      "const h1 = command()({ requirements: { policy }, run() { return 1; } });",
      "const endpoint = expose({ handler: h1 });",
    ].join("\n"),
    "endpoint, extra",
  );
  const knots = [
    {
      action: "remove" as const,
      kind: "unit",
      name: "policy",
      description: "Removes policy.",
      target: { kind: "unit", name: "policy" },
    },
    {
      action: "modify" as const,
      kind: "command",
      name: "h1",
      description: "Unlinks policy.",
      target: { kind: "command", name: "h1" },
      links: [],
    },
  ];
  for (const [label, edit] of [
    [
      "rewriting the factory",
      (text: string) =>
        text.replace("requirements: { policy }, ", "").replace("factory: () => true", "factory: () => false"),
    ],
    [
      "adding a requirement",
      (text: string) =>
        text
          .replace("requirements: { policy }, ", "")
          .replace("unit({ factory: () => true })", "unit({ requirements: { extra }, factory: () => true })"),
    ],
  ] as const) {
    const { root, selection } = await checkout(t, {}, app);
    const report = await judge(root, selection, await patchOf(root, edit, app), knots);
    assert.ok(report.conformance.missing.length, `${label}: expected missing removal`);
    assert.ok(strays(report.conformance).length, `${label}: expected unexpected edit`);
  }

  const behaviorApp = `import { model, operation } from "@openknot-ts/behavior";
import { provideBehavior } from "@openknot-ts/behavior/wire";
const M = model<{ count: number }>()({ queries: { current: (state) => state.count } });
export const op = operation({ run() { return M.id; } });
export const behavior = provideBehavior([op]);
`;
  const { root, selection } = await checkout(t, {}, behaviorApp, "app.ts", "target");
  const editModel = (text: string) =>
    text
      .replace("return M.id;", "return 1;")
      .replace(
        "current: (state) => state.count",
        "current: (state) => state.count, doubled: (state) => state.count * 2",
      );
  const modelReport = await judge(root, selection, await patchOf(root, editModel, behaviorApp), [
    { action: "remove", kind: "model", name: "M", description: "Removes M.", target: { kind: "model", name: "M" } },
    {
      action: "modify",
      kind: "operation",
      name: "op",
      description: "Drops M.",
      target: { kind: "operation", name: "op" },
      links: [],
    },
  ]);
  assert.ok(modelReport.conformance?.missing.length, "expected missing removal for modified model");
  assert.ok(strays(modelReport.conformance).length, "expected unexpected edit for modified model");
});

test("adding an exposure and its query is covered by their add knots", async (t) => {
  const app = `import { expose, query } from "@openknot-ts/flow";
const existing = query()({ run() { return 0; } });
export const first = expose({ handler: existing });
`;
  const { root, selection } = await checkout(t, {}, app, "app.ts", "target");
  const edit = (source: string) =>
    source +
    `export const read = query()({ run() { return 1; } });
export const second = expose({ handler: read });
`;
  const report = await judge(root, selection, await patchOf(root, edit, app), [
    { action: "add", kind: "query", name: "read", description: "Reads a value.", links: [] },
    {
      action: "add",
      kind: "expose",
      name: "second",
      description: "Exposes the query.",
      links: [{ to: "read", relation: "handler" }],
    },
  ]);
  assert.deepEqual(report.conformance.missing, []);
  assert.deepEqual(strays(report.conformance), []);
});
