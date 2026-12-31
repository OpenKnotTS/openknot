import { withApplicationGraphs } from "../src/application-graph.ts";
import type { Graph, GraphNode } from "../src/graph.ts";
import {
  analyseInChild,
  containerInChild,
  containersInChild,
  graphInChild,
  graphProblem,
  inspectSelection,
} from "../src/plan-analysis.ts";
import { texts } from "../src/texts/index.ts";
import { checkout } from "./fixtures/app.ts";
import { base, checkout as repository } from "./fixtures/conformance.ts";
import { applicationGraph } from "./fixtures/containers.ts";
import { files } from "./fixtures/discovery.ts";
import { declarationOf, temporaryWorkspace } from "./fixtures/workspace.ts";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { realpathSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";

const node = (id: number, kind = "operation", links: Partial<GraphNode> = {}): GraphNode => ({
  id,
  kind,
  names: [`n${id}`],
  binding: "unknown",
  lifetime: "unknown",
  dependencies: [],
  references: [],
  decorations: [],
  ...links,
});
const graph = (definitions: GraphNode[], app?: GraphNode): Graph => ({
  definitions,
  problems: [],
  ...(app ? { app } : {}),
});
const { graphProblems } = texts.plan;

test("the isolated container request returns the selected launch graph and reports missing containers", async (t) => {
  const root = await temporaryWorkspace(t, "container-analysis-");
  await writeFile(
    join(root, "app.ts"),
    `import { expose } from "@openknot-ts/flow";
import { provideFlow } from "@openknot-ts/flow/wire";
import { defineApplication, runApplication } from "@openknot-ts/wire";
export const flow = provideFlow([expose({})]);
runApplication(defineApplication({ modules: [flow] }));`,
  );
  const expected = await withApplicationGraphs(root, [], (targets) => {
    const target = targets.find((target) => declarationOf(target) === "flow")!;
    const container = target.containers()[0]!;
    return { applicationId: target.id, containerId: container.id, graph: container.describe() };
  });
  const signal = new AbortController().signal;
  assert.deepEqual(await containerInChild(root, expected.applicationId, expected.containerId, signal), expected.graph);
  assert.deepEqual(await containerInChild(root, expected.applicationId, "missing", signal), { missing: true });
});

/** The processes that read a folder for the page and the Plans. */
const analysing = (root: string) => {
  try {
    return execFileSync("pgrep", ["-f", "--", `--openknot-plan-analysis ${realpathSync(root)}`], { encoding: "utf8" })
      .split("\n")
      .filter(Boolean);
  } catch (error) {
    // pgrep ends with 1 when it finds none.
    if ((error as { status?: number }).status === 1) {
      return [];
    }
    throw error;
  }
};

/** Two Flows that share a command, each started by a container of its own, and one container that starts both. */
const sharing = `import { command, expose, listener } from "@openknot-ts/flow";
import { provideFlow } from "@openknot-ts/flow/wire";
import { defineApplication, runApplication } from "@openknot-ts/wire";
const handler = command()({ run() { return 1; } });
const other = command()({ run() { return 2; } });
export const a = provideFlow([expose({ handler })]);
export const b = provideFlow([listener({ handler }), expose({ handler: other })]);
export const one = runApplication(defineApplication({ modules: [a, b] }));
export const two = runApplication(defineApplication({ modules: [b] }));
`;

test("the Plans of a workspace are read by the one process that is held for it, which reads it again only when it changed", async (t) => {
  const root = await temporaryWorkspace(t, "plan-held-");
  await writeFile(join(root, "app.ts"), sharing);
  const { applications } = (await applicationGraph(root)).structuredContent;
  const selection = { applicationId: applications.find((target) => declarationOf(target) === "a")!.id };
  const signal = new AbortController().signal;

  const first = await analyseInChild(root, selection, signal);
  const [child] = analysing(root);
  assert.ok(child, "the workspace has a process");
  assert.deepEqual(await analyseInChild(root, selection, signal), first);
  assert.deepEqual(analysing(root), [child]);

  await writeFile(join(root, "app.ts"), sharing.replace("return 1;", "return 3;"));
  const again = await analyseInChild(root, selection, signal);
  assert.notDeepEqual(again, first);
  assert.deepEqual(again, JSON.parse(JSON.stringify(await inspectSelection(root, selection))));
  assert.deepEqual(analysing(root), [child]);
});

test("an import is followed to where it leads now, in a process that has followed it before", async (t) => {
  const root = await temporaryWorkspace(t, "plan-redirected-");
  const barrel = (entry: string) =>
    files(root, {
      "node_modules/barrel/package.json": JSON.stringify({
        name: "barrel",
        type: "module",
        exports: { types: "./index.d.ts", import: entry },
      }),
    });
  await files(root, {
    "node_modules/barrel/none.js": "export const command = undefined, expose = undefined;",
    "node_modules/barrel/flow.js": 'export { command, expose } from "@openknot-ts/flow";',
    "node_modules/barrel/index.d.ts": 'export { command, expose } from "@openknot-ts/flow";',
    "app.mts": `import { command, expose } from "barrel";
import "later";
const handler = command()({ run() {} });
export const endpoint = expose({ handler });`,
  });
  const kinds = async () => {
    const { structuredContent } = await graphInChild(root, undefined, new AbortController().signal);
    return "descriptionGraph" in structuredContent
      ? structuredContent.descriptionGraph.definitions.map(({ kind }) => kind).sort()
      : [];
  };
  const read = ["command", "expose", "unit-of-work"];
  await barrel("./none.js");
  assert.deepEqual(await kinds(), []);
  await barrel("./flow.js");
  assert.deepEqual(await kinds(), read);

  // What a read that failed has followed is not known, so the next one does not go on from it.
  await barrel("./none.js");
  await files(root, { "node_modules/later/package.json": "{" });
  await assert.rejects(kinds(), /later/);
  await barrel("./flow.js");
  await files(root, { "node_modules/later/package.json": "{}" });
  assert.deepEqual(await kinds(), read);
});

test("a target is read as the same graph whether or not the containers of another Flow were found first, and a container as its own", async (t) => {
  const root = await temporaryWorkspace(t, "plan-order-");
  await writeFile(join(root, "app.ts"), sharing);
  const { applications } = (await applicationGraph(root)).structuredContent;
  const [a, b] = ["a", "b"].map((name) => applications.find((target) => declarationOf(target) === name)!.id);
  const signal = new AbortController().signal;
  const own = JSON.parse(JSON.stringify(await inspectSelection(root, { applicationId: a! })));

  // The containers of b describe every launch before a is: what a is read as does not depend on it.
  const { containers } = await containersInChild(root, b!, signal);
  assert.equal(containers.length, 2);
  assert.deepEqual(await analyseInChild(root, { applicationId: a! }, signal), own);

  for (const { id } of containers) {
    const { graph } = await analyseInChild(root, { applicationId: b!, container: id }, signal);
    assert.deepEqual(graph, await containerInChild(root, b!, id, signal));
  }
});

test("a selection that is none is told as the analysis in this process tells it", async (t) => {
  const root = await temporaryWorkspace(t, "plan-unknown-");
  await writeFile(join(root, "app.ts"), sharing);
  const { applications } = (await applicationGraph(root)).structuredContent;
  const flow = applications.find((target) => declarationOf(target) === "b")!.id;
  const signal = new AbortController().signal;
  for (const [selection, message] of [
    [{ applicationId: "static:flow:nowhere" }, texts.server.unknownApplication],
    [{ applicationId: flow, container: "nowhere" }, texts.server.unknownContainer],
  ] as const) {
    await assert.rejects(inspectSelection(root, selection), { message });
    await assert.rejects(analyseInChild(root, selection, signal), { message });
  }
});

test("a graph with no node, or with no list of them, is not one that anything can be planned from, and says which", () => {
  assert.equal(graphProblem(graph([])), graphProblems.empty);
  assert.equal(graphProblem({ problems: [] } as unknown as Graph), graphProblems.noNodes);
  assert.equal(graphProblem({ definitions: {}, problems: [] } as unknown as Graph), graphProblems.noNodes);
});

test("a node that has no number, kind, names or links, and two nodes of one number, are a graph that is not valid", () => {
  for (const broken of [
    { ...node(1), id: undefined },
    { ...node(1), id: 1.5 },
    { ...node(1), kind: undefined },
    { ...node(1), names: undefined },
    { ...node(1), dependencies: undefined },
    { ...node(1), references: "1" },
    { ...node(1), decorations: undefined },
    null,
    "operation",
  ]) {
    const found = graphProblem(graph([node(2), broken as unknown as GraphNode]));
    assert.equal(found, graphProblems.notNode, JSON.stringify(broken));
  }
  assert.equal(graphProblem(graph([node(1), node(2), node(1)])), graphProblems.repeated(1));
  // The node of the application is one of them: it has no number that another has.
  assert.equal(graphProblem(graph([node(1)], node(1, "app"))), graphProblems.repeated(1));
});

test("a small graph is a valid one: a single node, an application with no definition, and a link to a node that it does not have", () => {
  assert.equal(graphProblem(graph([node(1)])), undefined);
  assert.equal(graphProblem(graph([], node(0, "app"))), undefined);
  // The plan leaves such a link out, as it leaves out what it cannot name: it is no reason to plan nothing.
  const dangling = node(1, "operation", { references: [99], decorations: [98] });
  assert.equal(graphProblem(graph([dangling], node(0, "app"))), undefined);
});

test("a target that has no node is told so by the analysis, in this process and in the process of the workspace", async (t) => {
  const root = await temporaryWorkspace(t, "plan-analysis-");
  // A behavior that is declared with nothing in it: the workspace has a target, and the target has no node.
  await writeFile(
    join(root, "app.ts"),
    `import { standalone } from "@openknot-ts/behavior";\nexport const behavior = standalone({});\n`,
  );
  const { applications } = (await applicationGraph(root)).structuredContent;
  assert.equal(applications.length, 1);
  const selection = { applicationId: applications[0]!.id };
  const unusable = { message: texts.plan.graphUnusable(texts.plan.graphProblems.empty) };

  await assert.rejects(inspectSelection(root, selection), unusable);
  await assert.rejects(analyseInChild(root, selection, new AbortController().signal), unusable);
});

test("an analysis whose process ends with a code and no message fails with how it ended, and nothing that it wrote", async (t) => {
  const { root, selection } = await checkout(t);
  const flags = [...process.execArgv];
  try {
    // Node refuses a flag that it does not have, and writes why to its error output, which is for the log and is not told.
    process.execArgv.push("--this-flag-is-none");
    await assert.rejects(analyseInChild(root, selection, new AbortController().signal), {
      message: texts.plan.analysisFailed(texts.plan.analysisEnded(9, null)),
    });
    // Node that is asked for its version tells it and ends with 0, which is an end with no result.
    process.execArgv.splice(0, process.execArgv.length, ...flags, "--version");
    await assert.rejects(analyseInChild(root, selection, new AbortController().signal), {
      message: texts.plan.analysisFailed(texts.plan.analysisEnded(0, null)),
    });
  } finally {
    process.execArgv.splice(0, process.execArgv.length, ...flags);
  }
});

test("internal declarations follow bindings across aliases and qualified uses", async (t) => {
  const root = await temporaryWorkspace(t, "plan-references-");
  await writeFile(join(root, "ledger.ts"), "export type Ledger = { amount: number };\n");
  await writeFile(join(root, "dto.ts"), "export type Ledger = { label: string };\n");
  await writeFile(
    join(root, "alias.ts"),
    `
import { guard } from "@openknot-ts/flow";
import type { Ledger as LocalLedger } from "./ledger.ts";
export const alias = guard()({ run(input: LocalLedger) { return input.amount > 0; } });
`,
  );
  await writeFile(
    join(root, "app.ts"),
    `
import { defineApplication, runApplication } from "@openknot-ts/wire";
import { command, expose, guard as makeGuard } from "@openknot-ts/flow";
import type { Ledger } from "./ledger.ts";
import type * as Dto from "./dto.ts";
import type { Remote as LocalRemote } from "unavailable-types";
import { alias } from "./alias.ts";
const policy = makeGuard()({ run(input: Ledger, dto: Dto.Ledger, remote: LocalRemote) { return Boolean(input.amount && dto.label && unknownSetting(remote)); } });
const handler = command()({ run() { return 1; } });
const endpoint = expose({ guards: { policy, alias }, handler });
runApplication(defineApplication({ inputs: [endpoint] }));
`,
  );
  const { applications } = (await applicationGraph(root)).structuredContent;
  const selection = { applicationId: applications[0]!.id };
  const { graph, references } = await inspectSelection(root, selection);
  const policy = graph.definitions.find(({ names }) => names.includes("policy"))!;
  const alias = graph.definitions.find(({ names }) => names.includes("alias"))!;
  const ledger = references.declarations.find(({ spans }) => spans[0]?.path === "ledger.ts");
  const dto = references.declarations.find(({ spans }) => spans[0]?.path === "dto.ts");

  assert.equal(ledger?.name, "Ledger");
  assert.deepEqual(
    ledger.readers,
    [policy.id, alias.id].sort((a, b) => a - b),
  );
  assert.deepEqual(ledger.lexicalNames, ["Ledger", "LocalLedger"]);
  assert.deepEqual(dto?.readers, [policy.id]);
  assert.deepEqual(dto.lexicalNames, []);
  assert.notEqual(ledger.identity, dto.identity);
  assert.ok(references.reserved.includes("Boolean"));
  assert.ok(references.reserved.includes("unknownSetting"));
  assert.ok(references.reserved.includes("LocalRemote"));
  assert.ok(references.reserved.includes("makeGuard"));
  assert.ok(!references.reserved.includes("Ledger"));
  assert.deepEqual((await analyseInChild(root, selection, AbortSignal.any([]))).references, references);
});

test("function-local reads do not reserve names", async (t) => {
  const app = base.replace("run() { return true; }", "run(place: string) { return Boolean({ place }.place); }");
  const { root, selection } = await repository(t, {}, app);
  const { references } = await inspectSelection(root, selection);
  assert.ok(!references.reserved.includes("place"));
  assert.ok(references.reserved.includes("Boolean"));
});

test("reservation follows the binding scope at module level", async (t) => {
  for (const [code, expected] of [
    ["if (Math.random()) { var place = 1; } console.log(place);", true],
    ["try {} catch (place) { console.log(place); }", false],
    ["for (const place of [1]) console.log(place);", false],
    ["const K = class place { m() { return place; } };", false],
    ["type Box<place> = { v: place };", false],
    ["namespace Space { const place = 1; console.log(place); }", true],
    ['import * as place from "./o.ts"; console.log(place);', true],
    ['import place from "./d.ts"; console.log(place);', true],
    ['import place from "./f.ts"; console.log(place);', true],
    ['import { x as place } from "./o.ts"; console.log(place);', true],
  ] as const) {
    await t.test(code, async (t) => {
      const files = {
        "o.ts": "export const x = 1;",
        "d.ts": "export default 1;",
        "f.ts": "export default function () { return 1; }",
      };
      const { root, selection } = await repository(t, files, base + "\n" + code);
      const { references } = await inspectSelection(root, selection);
      assert.equal(references.reserved.includes("place"), expected, code);
    });
  }
});

test("a qualified name inside its own namespace and a tuple label stay free", async (t) => {
  const app = base
    .replace(
      "const policy = guard()({ run() { return true; } });",
      `
namespace Dto {
  export type Ledger = number;
  export const policy = guard()({ run(input: Dto.Ledger, bounds: [start: number]) { return input > bounds[0]; } });
}
`,
    )
    .replace("access: policy", "access: Dto.policy");
  const { root, selection } = await repository(t, {}, app);
  const { references } = await inspectSelection(root, selection);
  const ledger = references.declarations.find(({ name }) => name === "Ledger");
  assert.ok(ledger?.readers.length);
  assert.deepEqual(
    { names: ledger.lexicalNames, label: references.reserved.includes("start") },
    { names: [], label: false },
  );
});

test("a heritage clause uses the alias in the type scope behind a local value", async (t) => {
  const app = base
    .replace("const policy", 'import type { Original as Ledger } from "./types.ts";\nconst policy')
    .replace("return true;", "const Ledger = 1; interface Reader extends Ledger {} return Ledger > 0;");
  const { root, selection } = await repository(t, { "types.ts": "export interface Original {}\n" }, app);
  const { references } = await inspectSelection(root, selection);
  const original = references.declarations.find(({ name }) => name === "Original");
  assert.ok(original?.readers.length);
  assert.deepEqual(original.lexicalNames, ["Ledger"]);
});

test("the local name of an export specifier reserves its spelling, and the name that it exports does not", async (t) => {
  const app =
    base.replace("const policy", 'import { Remote, Source } from "unavailable-types";\nconst policy') +
    [
      "export { Remote };",
      "export { Source as Exposed };",
      'export { Member as Renamed } from "unavailable-types";',
      "",
    ].join("\n");
  const { root, selection } = await repository(t, {}, app);
  const { references } = await inspectSelection(root, selection);
  // The module that a re-export names is not looked up by name, so neither of its names is a use.
  assert.deepEqual(
    ["Remote", "Source", "Exposed", "Member", "Renamed"].filter((name) => references.reserved.includes(name)),
    ["Remote", "Source"],
  );
});

test("the names that an import, an object and a destructuring give to a member are no use of a declaration", async (t) => {
  const app = base
    .replace("const policy", 'import type { Ledger as Local } from "./ledger.ts";\nconst policy')
    .replace(
      "run() { return true; }",
      "run(input: Local) { const object = { Ledger: 1 }; const { Ledger: value } = object; return input.amount > value; }",
    );
  const { root, selection } = await repository(t, { "ledger.ts": "export type Ledger = { amount: number };\n" }, app);
  const { graph, references } = await inspectSelection(root, selection);
  const guard = graph.definitions.find(({ kind }) => kind === "guard")!;
  const ledger = references.declarations.find(({ name }) => name === "Ledger");
  assert.deepEqual(
    { readers: ledger?.readers, outside: ledger?.usedOutsideNodes, names: ledger?.lexicalNames },
    { readers: [guard.id], outside: false, names: ["Local"] },
  );
  assert.ok(!references.reserved.includes("Ledger"));
});

test("a tracked handwritten declaration file supplies a declaration subject", async (t) => {
  const app = base
    .replace("const policy", 'import type { Ledger } from "./types.d.ts";\nconst policy')
    .replace("run() { return true; }", "run(input: Ledger) { return input > 0; }");
  const { root, selection } = await repository(t, { "types.d.ts": "export type Ledger = number;\n" }, app);
  const { references } = await inspectSelection(root, selection);
  const ledger = references.declarations.find(({ name }) => name === "Ledger");
  assert.deepEqual(ledger?.lexicalNames, ["Ledger"]);
  assert.equal(ledger.spans[0]?.path, "types.d.ts");
  assert.ok(!references.reserved.includes("Ledger"));
});

test("reordering namespaces keeps each declaration identity with its reader", async (t) => {
  const left = "namespace A { export type Ledger = number; }";
  const right = "namespace B { export type Ledger = string; }";
  const header = left + "\n" + right;
  const app = base
    .replace("const policy", header + "\nconst policy")
    .replace("run() { return true; }", "run(input: A.Ledger) { return input > 0; }")
    .replace("run() { return `ok`; }", "run(input: B.Ledger) { return input; }");
  const { root, selection } = await repository(t, {}, app);
  const byReader = async () => {
    const { graph, references } = await inspectSelection(root, selection);
    const names = new Map(graph.definitions.map(({ id, names }) => [id, names[0]]));
    const ledgers = references.declarations.filter(({ name }) => name === "Ledger");
    assert.equal(ledgers.length, 2);
    return Object.fromEntries(
      ledgers.flatMap(({ identity, readers }) => readers.map((id) => [names.get(id), identity])),
    );
  };
  const initial = await byReader();
  await writeFile(join(root, "app.ts"), app.replace(header, right + "\n" + left));
  assert.deepEqual(await byReader(), initial);
});

test("the analysis of a selection whose package target is gone says that the application is unknown", async (t) => {
  const root = await temporaryWorkspace(t, "studio-analysis-gone-");
  await writeFile(
    join(root, "ports.ts"),
    'import { expose } from "@openknot-ts/flow"; export const endpoint = expose({});',
  );
  await assert.rejects(
    inspectSelection(root, { applicationId: "static:package:gone/package.json:module" }),
    new RegExp(texts.server.unknownApplication),
  );
});
