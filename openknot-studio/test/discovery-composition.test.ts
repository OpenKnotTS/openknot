import { graphSchema } from "../src/application-graph.ts";
import { files, pick, run, tsc, workspace } from "./fixtures/discovery.ts";
import { assertUnconnected, sameNode, unusedNames } from "./fixtures/graph.ts";
import { connectStudio, serverPath } from "./fixtures/studio.ts";
import {
  commonJsApi,
  commonJsExportTypes,
  declarationOf,
  moduleManifest,
  packageManifest,
  staticTargets,
} from "./fixtures/workspace.ts";
import assert from "node:assert/strict";
import { readFile, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";

test("a command shadowed by a later handler stays a node of the Flow that is its package", async (t) => {
  const root = await workspace(t, "studio-shadowed-public-command-");
  await files(root, {
    "package.json": moduleManifest,
    "commands.ts": 'import { command } from "@openknot-ts/flow"; export const job = command()({ run() {} });',
    "endpoint.ts": `import { command, expose } from "@openknot-ts/flow";
import { job } from "./commands.js";
const old = { handler: job }; const replacement = command()({ run() {} });
export const endpoint = expose({ ...old, handler: replacement });`,
  });
  const target = await pick(root, "static:package:", "package.json");
  assert.ok(target.graph.definitions.some((node) => node.names.includes("job")));
  await writeFile(
    join(root, "endpoint.ts"),
    `import { expose } from "@openknot-ts/flow"; import { job } from "./commands.js"; export const endpoint = expose({ handler: job });`,
  );
  // What the exposure takes is no matter to the target, which is the package.
  assert.deepEqual(
    (await staticTargets(root)).map((item) => item.application.id),
    ["static:package:package.json:module"],
  );
  await writeFile(
    join(root, "endpoint.ts"),
    `import { command, expose } from "@openknot-ts/flow"; import { job } from "./commands.js"; const old = { handler: job }; const replacement = command()({ run() {} }); export const endpoint = expose({ ...old, handler: replacement });`,
  );
  const restored = await pick(root, "static:package:", "package.json");
  assert.equal(restored.application.id, target.application.id);
  assert.ok(restored.graph.definitions.some((node) => node.names.includes("job")));
});

test("a model used inside an operation stays a node of the Behavior that is its package", async (t) => {
  const root = await workspace(t, "studio-operation-model-root-");
  await files(root, {
    "package.json": moduleManifest,
    "model.ts": 'import { model } from "@openknot-ts/behavior"; export const state = model({});',
    "operation.ts": `import { operation } from "@openknot-ts/behavior";
import { state } from "./model.js";
export const action = operation()({ run() { return state.value; } });`,
  });
  const target = await pick(root, "static:package:", "package.json");
  assert.ok(target.graph.definitions.some((node) => node.names.includes("state")));
});

test("standalone instances retain their declaration when barrel exports change order", async (t) => {
  const root = await workspace(t, "studio-standalone-refresh-");
  await files(root, {
    "package.json": packageManifest({ type: "module", exports: "./index.ts" }),
    "uses.ts": `import { operation, standalone } from "@openknot-ts/behavior";
const op = operation({}); export const one = standalone(op); export const two = standalone(op);`,
    "index.ts": 'export { one, two } from "./uses.js";',
  });
  const beforeTargets = await staticTargets(root);
  const target = beforeTargets.find((item) => item.application.name === "one");
  assert.ok(target);
  const before = target.graph;
  const one = before.definitions.find((node) => node.names.includes("one"));
  assert.ok(one);
  const twoTarget = beforeTargets.find((item) => item.application.name === "two");
  const two = twoTarget?.graph.definitions.find((node) => node.names.includes("two"));
  assert.ok(two);
  assert.notEqual(one.location?.declaration, two.location?.declaration);
  await files(root, { "index.ts": 'export { two, one } from "./uses.js";' });
  const afterTargets = await staticTargets(root, undefined, target.application.id);
  const after = afterTargets.find((item) => item.application.id === target.application.id)?.graph;
  assert.ok(after);
  const refreshed = sameNode(one, before, after);
  assert.ok(refreshed);
  assert.ok(refreshed.names.includes("one"));
  assert.equal(refreshed.location?.line, one.location?.line);
});

test("a startup ID follows its anchor, its application and its rank, not what the call says or where it is", async (t) => {
  const root = await workspace(t, "studio-startup-format-");
  const header = 'import { runApplication, defineApplication } from "@openknot-ts/wire";\n';
  const two = `runApplication(defineApplication({ name: "one" }));\nrunApplication(defineApplication({ name: "two" }));`;
  await files(root, { "main.ts": `${header}${two}` });
  const ids = async () =>
    (await staticTargets(root, undefined, null))
      .filter((target) => target.application.id.startsWith("static:app:"))
      .map((target) => target.application.id)
      .sort();
  const before = await ids();
  // Two inline launches under one anchor have no application, and ranks 1 and 2.
  assert.deepEqual(before, ["static:app:main.ts:(module)::1", "static:app:main.ts:(module)::2"]);
  // What the call says is not what names it: not its formatting, its comments, nor the wiring that a Plan of its container edits.
  await files(root, {
    "main.ts": `${header}runApplication ( /* note */ defineApplication ( { name : "one" } ) );\nrunApplication(defineApplication({name:"two"}));`,
  });
  assert.deepEqual(await ids(), before);
  await files(root, {
    "main.ts": `${header}runApplication(defineApplication({ name: "changed", inputs: [] }));\nrunApplication(defineApplication({ modules: [] }));`,
  });
  assert.deepEqual(await ids(), before);
  for (const [first, second] of [
    ["`one`", "`two`"],
    ["/one/g", "/two/g"],
    ['"one"', '"two"'],
  ]) {
    await files(root, { "main.ts": `${header}runApplication(defineApplication({ value: ${first} }));` });
    const a = await ids();
    await files(root, { "main.ts": `${header}runApplication(defineApplication({ value: ${second} }));` });
    assert.deepEqual(await ids(), a);
  }
  // A launch of another application, above them or under another anchor, leaves their IDs as they were.
  await files(root, {
    "main.ts": `${header}const other = defineApplication({});\nrunApplication(other);\nconst elsewhere = () => runApplication(defineApplication({}));\nexport const started = elsewhere();\n${two}`,
  });
  const added = await ids();
  assert.equal(added.length, 4);
  assert.ok(before.every((id) => added.includes(id)));
  assert.ok(added.includes("static:app:main.ts:(module):other:1"));
  assert.ok(added.includes("static:app:main.ts:started::1"));
  await files(root, { "main.ts": `${header}export const app = runApplication(defineApplication({}));` });
  assert.deepEqual(await ids(), ["static:app:main.ts:app::1"]);
});

test("private flow declarations are nodes of the Flow of their package, and no targets of their own", async (t) => {
  const root = await workspace(t, "studio-private-flow-");
  await files(root, {
    "private.ts":
      'import { command } from "@openknot-ts/flow"; const internal = command()({}); export const VERSION = 1;',
    "public.ts":
      'import { command, expose } from "@openknot-ts/flow"; const internal = command()({}); export const endpoint = expose({ handler: internal });',
    "app.ts":
      'import { runApplication, defineApplication } from "@openknot-ts/wire"; import { expose } from "@openknot-ts/flow"; export {}; const privateEndpoint = expose({}); runApplication(defineApplication({ inputs: [privateEndpoint] }));',
  });
  const targets = await staticTargets(root);
  assert.deepEqual(targets.map((target) => target.application.id).sort(), [
    "static:app:app.ts:(module)::1",
    "static:package:package.json:module",
  ]);
  const flow = targets.find((target) => target.application.id.startsWith("static:package:"));
  assert.equal(flow?.graph.definitions.filter((node) => node.kind === "command").length, 2);
  assert.ok(
    targets
      .find((target) => target.application.id.startsWith("static:app:") && target.application.file === "app.ts")
      ?.graph.definitions.some((node) => node.kind === "expose"),
  );
});

test("literal declarations cannot make a catch reachable", async (t) => {
  const root = await workspace(t, "studio-literal-try-");
  await files(root, {
    "main.ts": `import { runApplication, defineApplication } from "@openknot-ts/wire";
try { const value = 1; } catch { runApplication(defineApplication({})); }
try { const value = mayThrow(); } catch { runApplication(defineApplication({})); }`,
  });
  const targets = await staticTargets(root);
  assert.equal(targets.filter((target) => target.application.id.startsWith("static:app:")).length, 1);
});

test("mutable exports do not confirm their original Flow definition", async (t) => {
  const root = await workspace(t, "studio-mutable-export-");
  await files(root, {
    "ports.ts": `import { command } from "@openknot-ts/flow"; export let handler = command()({}); handler = unknown;`,
    "endpoint.ts": `import { expose } from "@openknot-ts/flow"; import * as ports from "./ports.js"; export const endpoint = expose({ handler: ports.handler });`,
  });
  const target = (await staticTargets(root)).find((item) => item.application.id.startsWith("static:package:"));
  assert.ok(target);
  assert.ok(!target.graph.definitions.some((node) => node.kind === "command"));
  assert.ok(target.graph.problems.some(({ message }) => message.includes("cannot be resolved")));
});

test("CommonJS final exports are discovered", async (t) => {
  const root = await workspace(t, "studio-commonjs-final-");
  for (const [source, expected] of [
    [`exports['endpoint'] = expose({ run() {} });`, ["endpoint"]],
    [`module.exports = { endpoint: expose({ run() {} }) };`, ["endpoint"]],
    [`exports.endpoint = expose({ run() {} }); module.exports = { other: expose({ run() {} }) };`, ["other"]],
    [`exports.endpoint = expose({ run() {} }); exports.endpoint = 42;`, []],
  ] as const) {
    await files(root, { "main.cts": `const { expose } = ${commonJsApi("flow")}; ${source}` });
    const exported = commonJsExportTypes(join(root, "main.cts"));
    assert.deepEqual(
      Object.keys(exported).filter((key) => exported[key] === "object"),
      expected,
    );
    // What the module finally exports is what it declares: the exposures of the package are the final exports.
    const names = (await staticTargets(root))
      .filter((target) => target.application.id.startsWith("static:package:"))
      .flatMap((target) => target.graph.definitions.filter((node) => node.kind === "expose"))
      .flatMap((node) => node.names);
    assert.deepEqual(names, expected);
  }
});

test("Flow namespace composition exposes its input members", async (t) => {
  const root = await workspace(t, "studio-flow-namespace-composition-");
  await files(root, {
    "ports.ts": `import { expose } from "@openknot-ts/flow"; const endpoint = expose({}); export const ports = expose.compose({ endpoint });`,
    "main.ts": `import { runApplication, defineApplication } from "@openknot-ts/wire"; import { provideFlow } from "@openknot-ts/flow/wire"; import * as ports from "./ports.js"; runApplication(defineApplication({ modules: [provideFlow([ports])] }));`,
  });
  const target = (await staticTargets(root)).find((item) => item.application.id.startsWith("static:app:"));
  assert.ok(target);
  assert.ok(
    target.graph.inputs?.some((id) =>
      target.graph.definitions.find((node) => node.id === id)?.names.includes("endpoint"),
    ),
  );
});

test("includeOnly on a module reference selects active inputs", async (t) => {
  const root = await workspace(t, "studio-include-reference-");
  await files(root, {
    "main.ts": `import { runApplication, defineApplication, composeModule } from "@openknot-ts/wire"; import { provideFlow } from "@openknot-ts/flow/wire"; import { expose } from "@openknot-ts/flow";
const one = expose({}); const two = expose({}); const module = composeModule({ modules: [provideFlow([one, two])] }); runApplication(defineApplication({ modules: [module.includeOnly([one])] }));`,
  });
  const target = (await staticTargets(root)).find((item) => item.application.id.startsWith("static:app:"));
  assert.ok(target);
  assert.deepEqual(
    target.graph.inputs?.map((id) => target.graph.definitions.find((node) => node.id === id)?.names[0]),
    ["one"],
  );
});

for (const [selector, expectedInputs] of [
  ["exclude([first])", ["second"]],
  ["when(true)", ["first", "second"]],
  ["when(false)", []],
] as const) {
  test(`Flow module selectors determine active App inputs: ${selector}`, async (t) => {
    const root = await workspace(t, "studio-flow-module-selectors-");
    await files(root, {
      "main.ts": `import { runApplication, defineApplication } from "@openknot-ts/wire";
import { provideFlow } from "@openknot-ts/flow/wire";
import { expose } from "@openknot-ts/flow";
const first = expose({});
const second = expose({});
runApplication(defineApplication({ modules: [provideFlow([first, second]).${selector}] }));`,
    });
    const { graph } = await pick(root, "static:app:", "main.ts");
    assert.deepEqual(
      {
        inputs: graph.inputs?.map((id) => graph.definitions.find((node) => node.id === id)?.names[0]).sort(),
        unresolved: graph.problems.filter(({ message }) => /unresolved|cannot be resolved/i.test(message)),
      },
      { inputs: expectedInputs, unresolved: [] },
    );
  });
}

test("an explicit Flow composition is the Flow of its package, and the root that it does not take is not wired", async (t) => {
  const root = await workspace(t, "studio-explicit-members-");
  await files(root, {
    "ports.ts": `import { expose } from "@openknot-ts/flow"; export const endpoint = expose({}); export const alone = expose({});`,
    "flow.ts": `import { provideFlow } from "@openknot-ts/flow/wire"; import { endpoint } from "./ports.js"; export const flow = provideFlow([endpoint]);`,
  });
  const targets = await staticTargets(root);
  assert.deepEqual(
    targets
      .filter((item) => item.application.id.startsWith("static:flow:"))
      .map((item) => declarationOf(item.application))
      .sort(),
    ["flow"],
  );
  assert.deepEqual(unusedNames(targets[0]!.graph), ["alone"]);
});

test("Flow object sources contribute inputs", async (t) => {
  const root = await workspace(t, "studio-object-input-");
  await files(root, {
    "main.ts": `import { runApplication, defineApplication } from "@openknot-ts/wire"; import { provideFlow } from "@openknot-ts/flow/wire"; import { expose } from "@openknot-ts/flow"; const endpoint = expose({}); runApplication(defineApplication({ modules: [provideFlow([{ endpoint }])] }));`,
  });
  const target = (await staticTargets(root)).find((item) => item.application.id.startsWith("static:app:"));
  assert.ok(
    target?.graph.inputs?.some((id) => target.graph.definitions.find((node) => node.id === id)?.kind === "expose"),
  );
});

test("an explicit Behavior composition is the Behavior of its package, and the operation that it does not take is not wired", async (t) => {
  const root = await workspace(t, "studio-behavior-members-");
  await files(root, {
    "actions.ts": `import { operation } from "@openknot-ts/behavior"; export const chosen = operation({}); export const alone = operation({});`,
    "behavior.ts": `import { provideBehavior } from "@openknot-ts/behavior/wire"; import { chosen } from "./actions.js"; export const behavior = provideBehavior([chosen]);`,
  });
  const targets = await staticTargets(root);
  assert.deepEqual(
    targets
      .filter((item) => item.application.id.startsWith("static:behavior:"))
      .map((item) => declarationOf(item.application))
      .sort(),
    ["behavior"],
  );
  assert.deepEqual(unusedNames(targets[0]!.graph), ["alone"]);
});

test("CommonJS source exports feed Flow composition", async (t) => {
  const root = await workspace(t, "studio-commonjs-source-");
  await files(root, {
    "ports.cts": `const { expose } = ${commonJsApi("flow")}; module.exports = { endpoint: expose({ run() {} }) };`,
    "main.ts": `import { runApplication, defineApplication } from "@openknot-ts/wire"; import { provideFlow } from "@openknot-ts/flow/wire"; import ports from "./ports.cts"; runApplication(defineApplication({ modules: [provideFlow([ports])] }));`,
  });
  assert.equal(commonJsExportTypes(join(root, "ports.cts")).endpoint, "object");
  const target = (await staticTargets(root)).find((item) => item.application.id.startsWith("static:app:"));
  assert.ok(target?.graph.definitions.some((node) => node.kind === "expose"));
});

test("uncertain CommonJS exports remain unresolved in the graph", async (t) => {
  const root = await workspace(t, "studio-uncertain-commonjs-");
  await files(root, {
    "ports.cts": `import { expose } from "@openknot-ts/flow"; module.exports = { endpoint: expose({}), ...unknown };`,
    "main.ts": `import { runApplication, defineApplication } from "@openknot-ts/wire"; import { provideFlow } from "@openknot-ts/flow/wire"; import * as ports from "./ports.cjs"; runApplication(defineApplication({ modules: [provideFlow([ports])] }));`,
  });
  const target = (await staticTargets(root)).find((item) => item.application.id.startsWith("static:app:"));
  assert.ok(target);
  assert.ok(!target.graph.definitions.some((node) => node.kind === "expose"));
  assert.ok(target.graph.problems.some(({ message }) => message.includes("cannot be resolved")));
});

test("conditional CommonJS export writes are not treated as certain", async (t) => {
  const root = await workspace(t, "studio-conditional-commonjs-");
  await files(root, {
    "ports.cts": `import { expose } from "@openknot-ts/flow"; exports.endpoint = expose({}); if (unknown) exports.endpoint = 42;`,
    "main.ts": `import { runApplication, defineApplication } from "@openknot-ts/wire"; import { provideFlow } from "@openknot-ts/flow/wire"; import * as ports from "./ports.cjs"; runApplication(defineApplication({ modules: [provideFlow([ports])] }));`,
  });
  const targets = await staticTargets(root);
  assert.ok(!targets.some((target) => target.application.name === "endpoint"));
  const app = targets.find((target) => target.application.id.startsWith("static:app:"));
  assert.ok(app?.graph.problems.some(({ message }) => message.includes("cannot be resolved")));
});

test("includeOnly selects inputs from module providers", async (t) => {
  const root = await workspace(t, "studio-providers-selection-");
  await files(root, {
    "main.ts": `import { runApplication, defineApplication, composeModule } from "@openknot-ts/wire"; import { expose } from "@openknot-ts/flow"; const one = expose({}); const two = expose({}); runApplication(defineApplication({ modules: [composeModule({ providers: { one, two } }).includeOnly([one])] }));`,
  });
  const target = (await staticTargets(root)).find((item) => item.application.id.startsWith("static:app:"));
  assert.ok(target);
  assert.deepEqual(
    target.graph.inputs?.map((id) => target.graph.definitions.find((node) => node.id === id)?.names[0]),
    ["one"],
  );
});

test("chained includeOnly uses the last selection", async (t) => {
  const root = await workspace(t, "studio-chain-selection-");
  await files(root, {
    "main.ts": `import { runApplication, defineApplication, composeModule } from "@openknot-ts/wire"; import { expose } from "@openknot-ts/flow"; const one = expose({}); const two = expose({}); const source = composeModule({ providers: { one, two } }); runApplication(defineApplication({ modules: [source.includeOnly([one]).includeOnly([two])] }));`,
  });
  const target = (await staticTargets(root)).find((item) => item.application.id.startsWith("static:app:"));
  assert.ok(target);
  assert.deepEqual(
    target.graph.inputs?.map((id) => target.graph.definitions.find((node) => node.id === id)?.names[0]),
    ["two"],
  );
});

test("includeOnly checks non-input provider identity against module definitions", async (t) => {
  const root = await workspace(t, "studio-unit-selection-");
  await files(root, {
    "main.ts": `import { runApplication, defineApplication, composeModule, unit } from "@openknot-ts/wire"; const one = unit({ factory: () => 1 }); const other = unit({ factory: () => 2 }); const source = composeModule({ providers: { one } }); runApplication(defineApplication({ modules: [source.includeOnly([other])] }));`,
  });
  const target = (await staticTargets(root)).find((item) => item.application.id.startsWith("static:app:"));
  assert.ok(target?.graph.problems.some(({ message }) => message.includes("cannot be resolved")));
  await files(root, {
    "main.ts": `import { runApplication, defineApplication, composeModule, unit } from "@openknot-ts/wire"; import { expose } from "@openknot-ts/flow"; const one = unit({ factory: () => 1 }); const endpoint = expose({}); const source = composeModule({ providers: { one, endpoint } }); runApplication(defineApplication({ modules: [source.includeOnly([endpoint]).includeOnly([one])] }));`,
  });
  const valid = (await staticTargets(root)).find((item) => item.application.id.startsWith("static:app:"));
  assert.ok(valid);
  assert.deepEqual(valid.graph.inputs, []);
  assert.ok(!valid.graph.problems.some(({ message }) => message.includes("cannot be resolved")));
});

test("outer module can select a provider retained by an inner selection", async (t) => {
  const root = await workspace(t, "studio-nested-selection-");
  await files(root, {
    "main.ts": `import { runApplication, defineApplication, composeModule } from "@openknot-ts/wire"; import { expose } from "@openknot-ts/flow"; const one = expose({}); const two = expose({}); const inner = composeModule({ providers: { one, two } }).includeOnly([one]); const outer = composeModule({ modules: [inner] }).includeOnly([two]); runApplication(defineApplication({ modules: [outer] }));`,
  });
  const target = (await staticTargets(root)).find((item) => item.application.id.startsWith("static:app:"));
  assert.ok(target);
  assert.deepEqual(
    target.graph.inputs?.map((id) => target.graph.definitions.find((node) => node.id === id)?.names[0]),
    ["two"],
  );
});

test("an immediately invoked arrow can start an application", async (t) => {
  const root = await workspace(t, "studio-arrow-start-");
  await files(root, {
    "main.ts":
      'import { runApplication, defineApplication } from "@openknot-ts/wire"; (() => runApplication(defineApplication({})))();',
  });
  assert.equal(
    (await staticTargets(root, undefined, null)).filter((target) => target.application.id.startsWith("static:app:"))
      .length,
    1,
  );
});

test("wrapper iterable arguments respect empty and mutated arrays", async (t) => {
  const root = await workspace(t, "studio-iterable-bindings-");
  const prefix = `import { runApplication, defineApplication } from "@openknot-ts/wire";
function start(values: any[]) { for (const item of values) runApplication(defineApplication({})); }
`;
  await files(root, { "main.ts": `${prefix}const values = []; start(values);` });
  assert.equal(
    (await staticTargets(root)).filter((target) => target.application.id.startsWith("static:app:")).length,
    0,
  );
  await files(root, { "main.ts": `${prefix}const values = []; values.push(1); start(values);` });
  const targets = (await staticTargets(root)).filter((target) => target.application.id.startsWith("static:app:"));
  assert.equal(targets.length, 1);
  assert.ok(targets[0]!.graph.problems.some(({ message }) => message.includes("control flow")));
});

test("for initializer, continue and finally obey reachable startup order", async (t) => {
  const root = await workspace(t, "studio-loop-paths-");
  const imports = 'import { runApplication, defineApplication } from "@openknot-ts/wire";\n';
  for (const [code, count] of [
    ["for (const x = runApplication(defineApplication({})); false;) {}", 1],
    ["function f() { for (;;) { continue; runApplication(defineApplication({})); } } f();", 0],
    ["function f() { for (; true; runApplication(defineApplication({}))) { try {} finally { break; } } } f();", 0],
    ["function f() { for (; true; runApplication(defineApplication({}))) { continue; } } f();", 1],
  ] as const) {
    await files(root, { "main.ts": imports + code });
    assert.equal(
      (await staticTargets(root)).filter((target) => target.application.id.startsWith("static:app:")).length,
      count,
      code,
    );
  }
});

test("empty for-of and break before increment do not start an app", async (t) => {
  const root = await workspace(t, "studio-unreachable-loops-");
  await files(root, {
    "main.ts": `import { runApplication, defineApplication } from "@openknot-ts/wire";
for (; true; runApplication(defineApplication({}))) { break; }
const empty = [] as const;
for (const item of empty) { runApplication(defineApplication({})); }
function wrapper() { for (const item of empty) { runApplication(defineApplication({})); } } wrapper();`,
  });
  assert.equal((await staticTargets(root)).filter((item) => item.application.id.startsWith("static:app:")).length, 0);
});

test("break inside a wrapper prevents a later startup", async (t) => {
  const root = await workspace(t, "studio-wrapper-break-");
  await files(root, {
    "main.ts": `import { runApplication, defineApplication } from "@openknot-ts/wire";
function start() { for (;;) { break; runApplication(defineApplication({})); } } start();`,
  });
  assert.equal((await staticTargets(root)).filter((item) => item.application.id.startsWith("static:app:")).length, 0);
});

test("startup override getter and computed method shadow earlier overrides", async (t) => {
  const root = await workspace(t, "studio-startup-override-shadow-");
  for (const shadow of ["get overrides() { return unknown; }", "[key]() {}"]) {
    await files(root, {
      "main.ts": `import { runApplication, defineApplication, unit, composeModule, override } from "@openknot-ts/wire";
declare const key: string; declare const unknown: any; const dep = unit({ factory: () => 1 });
runApplication(defineApplication({ modules: [composeModule({ providers: { dep } })] }), { overrides: [override(dep, 2)], ${shadow} });`,
    });
    const graph = (await pick(root, "static:app:", "main.ts")).graph;
    assert.notEqual(graph.definitions.find((node) => node.names.includes("dep"))?.binding, "override", shadow);
    assert.ok(
      graph.problems.some(({ message }) => message.includes("cannot be resolved")),
      shadow,
    );
  }
});

test("destructured wrapper parameters respect final fields and spreads", async (t) => {
  const root = await workspace(t, "studio-parameter-properties-");
  for (const shadow of ["get inputs() { return unknown; }", "inputs() {}", "[key]() {}", "...unknown"]) {
    const source = `import { runApplication, defineApplication } from "@openknot-ts/wire"; import { expose } from "@openknot-ts/flow";
declare const key: string; declare const unknown: any; const endpoint = expose({}); const base = { inputs: [endpoint] };
function start({ inputs }: any) { runApplication(defineApplication({ inputs })); }
start({ ...base, ${shadow} });`;
    await files(root, { "main.ts": source });
    const graph = (await pick(root, "static:app:", "main.ts")).graph;
    assert.deepEqual(graph.inputs, [], shadow);
    assert.ok(
      graph.problems.some(({ message }) => message.includes("cannot be resolved")),
      shadow,
    );
    await files(root, { "main.ts": source.replace(`${shadow} });`, `${shadow}, inputs: [endpoint] });`) });
    const restored = (await pick(root, "static:app:", "main.ts")).graph;
    assert.equal(restored.inputs?.length, 1, shadow);
  }
});

test("destructuring observes earlier mutations but ignores later mutations", async (t) => {
  const root = await workspace(t, "studio-destructure-writes-");
  const source = `import { expose } from "@openknot-ts/flow"; import { runApplication, defineApplication } from "@openknot-ts/wire";
const endpoint = expose({}); const options = { inputs: [endpoint] }; const alias = options;
function start({ inputs }: any) { runApplication(defineApplication({ inputs })); }
`;
  await files(root, { "main.ts": `${source}alias.inputs = unknown; start(options);` });
  const uncertain = (await pick(root, "static:app:", "main.ts")).graph;
  assert.deepEqual(uncertain.inputs, []);
  assert.ok(uncertain.problems.some(({ message }) => message.includes("cannot be resolved")));
  await files(root, { "main.ts": `${source}start(options); alias.inputs = unknown;` });
  const beforeWrite = (await pick(root, "static:app:", "main.ts")).graph;
  assert.equal(beforeWrite.inputs?.length, 1);
});

test("known computed keys and destructured aliases preserve one port through refresh", async (t) => {
  const root = await workspace(t, "studio-destructure-aliases-");
  const source = `import { expose } from "@openknot-ts/flow"; import { runApplication, defineApplication } from "@openknot-ts/wire";
const key = "one" as const; const ports = { [key]: expose({}) };
export const { one: first } = ports; export const { one: second } = ports;
runApplication(defineApplication({ inputs: [first, second] }));`;
  await files(root, { "main.ts": source });
  const first = (await pick(root, "static:app:", "main.ts")).graph;
  assert.equal(first.inputs?.length, 1);
  const port = first.definitions.find((node) => node.id === first.inputs![0])!;
  assert.ok(port.names.includes("first") && port.names.includes("second"));
  assert.ok(port.location?.declaration);
  await files(root, { "main.ts": `\n\n${source}` });
  const moved = (await pick(root, "static:app:", "main.ts")).graph;
  assert.equal(sameNode(port, first, moved)?.location?.line, port.location!.line + 2);
});

test("a reachable wrapper loop increment can start an app", async (t) => {
  const root = await workspace(t, "studio-loop-increment-");
  await files(root, {
    "main.ts": `import { runApplication, defineApplication } from "@openknot-ts/wire";
function start() { for (; true; runApplication(defineApplication({}))) { void 0; } } start();`,
  });
  assert.equal((await staticTargets(root)).filter((item) => item.application.id.startsWith("static:app:")).length, 1);
});

test("later unknown properties shadow guards, inputs, overrides and model runs", async (t) => {
  const root = await workspace(t, "studio-shadowed-fields-");
  await files(root, {
    "main.ts": `import { runApplication, defineApplication, override } from "@openknot-ts/wire";
import { expose, guard, command } from "@openknot-ts/flow";
import { operation, model } from "@openknot-ts/behavior";
const access = guard()({ run() {} }); const state = model({});
const action = operation({ run() { return state.value; }, get run() { return unknownRun; } });
const handler = command()({ requirements: { action }, unitOfWork: undefined, run() {} });
const endpoint = expose({ handler, guards: { one: access, get one() { return unknownGuard; } } });
const sources = { endpoint, get endpoint() { return unknownEndpoint; } };
runApplication(defineApplication({ inputs: [expose.compose(sources), endpoint] }), { overrides: [{ target: handler, get target() { return unknownTarget; }, value: 1 }] });`,
  });
  const graph = (await pick(root, "static:app:", "main.ts")).graph;
  const endpoint = graph.definitions.find((node) => node.kind === "expose")!;
  assert.equal(
    endpoint.sections?.find((section) => section.name === "guards")?.entries.some((entry) => entry.id !== undefined),
    false,
  );
  const action = graph.definitions.find((node) => node.kind === "operation")!;
  assert.equal(
    action.sections?.some((section) => section.name === "models"),
    false,
  );
  assert.ok(!graph.definitions.some((node) => node.binding === "override"));
  const handler = graph.definitions.find((node) => node.kind === "command")!;
  assert.equal(
    handler.sections?.find((section) => section.name === "unitOfWork")?.entries[0]?.name,
    "defaultUnitOfWork",
  );
  assert.ok(graph.problems.some(({ message }) => message.includes("cannot be resolved")));
});

test("composition diagnostics distinguish Flow and Behavior source contracts", async (t) => {
  const root = await workspace(t, "studio-source-contracts-");
  await files(root, {
    "flow.ts": `import { provideFlow } from "@openknot-ts/flow/wire"; import { guard } from "@openknot-ts/flow"; const policy = guard()({ run() {} }); export const flow = provideFlow([policy]);`,
    "behavior.ts": `import { provideBehavior } from "@openknot-ts/behavior/wire"; import { model } from "@openknot-ts/behavior"; const state = model({}); export const behavior = provideBehavior([state]);`,
  });
  assert.ok(
    (await pick(root, "static:flow:", "flow.ts")).graph.problems.some(({ message }) =>
      message.includes("provideFlow does not accept guard"),
    ),
  );
  assert.ok(
    (await pick(root, "static:behavior:", "behavior.ts")).graph.problems.some(({ message }) =>
      message.includes("provideBehavior does not accept model"),
    ),
  );
});

test("expanded spread fields and shared guard members retain declared order and names", async (t) => {
  const root = await workspace(t, "studio-guard-spread-");
  await files(root, {
    "guards.ts": `import { guard } from "@openknot-ts/flow"; export const rule = guard()({ run() {} }); export const more = { one: rule, two: rule };`,
    "flow.ts": `import { expose, command } from "@openknot-ts/flow"; import { more } from "./guards.ts";
const handler = command()({ run() {} }); const renamed = handler; export const endpoint = expose({ guards: { ...more }, handler: renamed });`,
  });
  const graph = (await pick(root, "static:package:", "package.json")).graph;
  const exposure = graph.definitions.find((node) => node.kind === "expose")!;
  assert.deepEqual(
    exposure.sections?.map((section) => section.name),
    ["guards", "handler"],
  );
  const guards = exposure.sections![0]!.entries;
  assert.deepEqual(
    guards.map((guard) => guard.name),
    ["one", "two"],
  );
  assert.equal(guards[0]!.id, guards[1]!.id);
  assert.equal(exposure.sections![1]!.entries[0]!.name, "handler");
});

test("review: an aliased composition is one target, whichever name exports it, and CommonJS module exports keep their roots", async (t) => {
  const root = await workspace(t, "studio-review-exports-");
  await files(root, {
    "ports.cts": `import { expose } from "@openknot-ts/flow"; export const endpoint = expose({}); const privatePort = expose({}); exports.version = 1;`,
    "main.ts": `import { provideFlow } from "@openknot-ts/flow/wire"; import { expose } from "@openknot-ts/flow"; import * as ports from "./ports.cjs"; const a = expose({}); const b = expose({}); const composition = provideFlow([a]); export const publicFlow = composition; export const other = provideFlow([b]); export const common = provideFlow([ports]);`,
  });
  const targets = await staticTargets(root);
  // The alias that exports the composition is no target of its own: the declaration is the composition.
  const flow = targets.find((target) => declarationOf(target.application) === "composition");
  const other = targets.find((target) => declarationOf(target.application) === "other");
  const common = targets.find((target) => declarationOf(target.application) === "common");
  assert.ok(flow && other && common, JSON.stringify(targets.map((target) => target.application)));
  assert.ok(flow.graph.definitions.some((node) => node.names.includes("a")));
  const a = other.graph.definitions.find((node) => node.names.includes("a"));
  assert.ok(a && other.graph.unused?.includes(a.id));
  // The CommonJS module cannot import the package that makes `expose` known, so it declares no primitive that the graph can read.
  assert.ok(!common.graph.definitions.some((node) => node.names.includes("endpoint")));
  assert.ok(common.graph.problems.some(({ message }) => message.includes("invalid export 'version'")));
  assert.ok(!targets.some((target) => target.application.name === "privatePort"));
});

test("review: includeOnly resolves a property and snapshots its list", async (t) => {
  const root = await workspace(t, "studio-review-selection-");
  await files(root, {
    "main.ts": `import { runApplication, defineApplication, composeModule } from "@openknot-ts/wire";
import { expose } from "@openknot-ts/flow";
const a = expose({}); const b = expose({}); const selected = [a];
const modules = { ports: composeModule({ providers: { a, b } }) };
const key = "includeOnly"; const choose = (item) => item[key](selected); const chosen = choose(modules.ports); selected.push(b);
runApplication(defineApplication({ modules: [chosen] }));`,
  });
  const target = (await staticTargets(root)).find((item) => item.application.id.startsWith("static:app:"));
  assert.ok(target);
  const inputs = (target.graph.inputs ?? [])
    .map((id) => target.graph.definitions.find((node) => node.id === id)?.names)
    .flat();
  assert.ok(inputs.includes("a"), JSON.stringify(target.graph));
  assert.ok(!inputs.includes("b"), JSON.stringify(inputs));
});

test("review: side-effect CommonJS require invalidates imported input", async (t) => {
  const root = await workspace(t, "studio-review-require-");
  await files(root, {
    "ports.cts": `const { expose } = ${commonJsApi("flow")}; export const ports = { endpoint: expose({ run() {} }) };`,
    "mutate.cts": `export {};`,
    "main.cts": `const { runApplication, defineApplication } = ${commonJsApi("wire")}; import { ports } from "./ports.cjs"; require("./mutate.cjs"); runApplication(defineApplication({ inputs: [ports.endpoint] }));`,
  });
  const emit = () =>
    run(
      process.execPath,
      [
        tsc,
        "--ignoreConfig",
        "--module",
        "NodeNext",
        "--declaration",
        "--sourceMap",
        "--noCheck",
        "--outDir",
        "build",
        "ports.cts",
        "mutate.cts",
        "main.cts",
      ],
      { cwd: root },
    );
  const runtime = async () =>
    (
      await run(
        process.execPath,
        [
          "-e",
          'const { ports } = require("./build/ports.cjs"); require("./build/mutate.cjs"); console.log(ports.endpoint?.kind ?? "missing");',
        ],
        { cwd: root },
      )
    ).stdout.trim();
  await emit();
  assert.equal(await runtime(), "expose");
  const before = (await staticTargets(root)).find((item) => item.application.id.startsWith("static:app:"));
  assert.equal(before?.graph.inputs?.length, 1, JSON.stringify(before?.graph));
  await writeFile(join(root, "mutate.cts"), 'import { ports } from "./ports.cjs"; ports.endpoint = null;');
  await emit();
  assert.equal(await runtime(), "missing");
  const target = (await staticTargets(root)).find((item) => item.application.id.startsWith("static:app:"));
  assert.ok(target);
  assert.equal(target.graph.inputs?.length, 0, JSON.stringify(target.graph));
});

test("review: includeOnly on a module passed as a parameter", async (t) => {
  const root = await workspace(t, "studio-review-parameter-");
  await files(root, {
    "main.ts": `import { runApplication, defineApplication, composeModule } from "@openknot-ts/wire";
import { expose } from "@openknot-ts/flow";
const a = expose({}); const b = expose({}); const module = composeModule({ providers: { a, b } });
const choose = (item) => item.includeOnly([a]);
runApplication(defineApplication({ modules: [choose(module)] }));`,
  });
  const target = (await staticTargets(root)).find((item) => item.application.id.startsWith("static:app:"));
  assert.ok(target);
  const inputs = (target.graph.inputs ?? [])
    .map((id) => target.graph.definitions.find((node) => node.id === id)?.names)
    .flat();
  assert.ok(inputs.includes("a"), JSON.stringify(target.graph));
  assert.ok(!inputs.includes("b"), JSON.stringify(inputs));
});

test("review: OpenKnot paths aliases can expose composition roots", async (t) => {
  const root = await workspace(t, "studio-review-paths-");
  await files(root, {
    "tsconfig.json": JSON.stringify({
      compilerOptions: {
        baseUrl: ".",
        paths: { "@openknot-ts/flow": ["./wrapper.ts"] },
        module: "NodeNext",
        moduleResolution: "NodeNext",
      },
    }),
    "wrapper.ts": `export { provideFlow as custom } from "@openknot-ts/flow/wire";`,
    "main.ts": `import { custom } from "@openknot-ts/flow"; export const entry = custom([]);`,
  });
  const targets = await staticTargets(root);
  assert.ok(
    targets.some((target) => declarationOf(target.application) === "entry"),
    JSON.stringify(targets.map((target) => target.application)),
  );
  await writeFile(join(root, "wrapper.ts"), "export function custom(_entries: unknown[]) { return []; }");
  assert.deepEqual(await staticTargets(root), []);
});

test("review: selection mutations before includeOnly remain unresolved", async (t) => {
  const root = await workspace(t, "studio-review-before-selection-");
  await files(root, {
    "main.ts": `import { runApplication, defineApplication, composeModule } from "@openknot-ts/wire";
import { expose } from "@openknot-ts/flow";
const a = expose({}); const b = expose({}); const selected = [a]; selected.push(b);
const module = composeModule({ providers: { a, b } }).includeOnly(selected);
runApplication(defineApplication({ modules: [module] }));`,
  });
  const target = (await staticTargets(root)).find((item) => item.application.id.startsWith("static:app:"));
  assert.ok(target);
  assert.equal(target.graph.inputs?.length, 0);
  assert.ok(target.graph.problems.some(({ message }) => message.includes("selected")));
});

test("review2: includeOnly resolves a module returned by a factory", async (t) => {
  const root = await workspace(t, "studio-review-factory-");
  await files(root, {
    "main.ts": `import { runApplication, defineApplication, composeModule } from "@openknot-ts/wire"; import { expose } from "@openknot-ts/flow"; const a = expose({}); const b = expose({}); const make = () => composeModule({ providers: { a, b } }); const chosen = make().includeOnly([a]); runApplication(defineApplication({ modules: [chosen] }));`,
  });
  const graph = (await pick(root, "static:app:", "main.ts")).graph;
  assert.deepEqual(
    graph.inputs?.map((id) => graph.definitions.find((n) => n.id === id)?.names[0]),
    ["a"],
  );
});

test("review2: nested wrappers snapshot the selection at their outer invocation", async (t) => {
  const root = await workspace(t, "studio-review-wrapper-time-");
  await files(root, {
    "main.ts": `import { runApplication, defineApplication, composeModule } from "@openknot-ts/wire"; import { expose } from "@openknot-ts/flow"; const a = expose({}); const b = expose({}); const source = composeModule({ providers: { a, b } }); const selected = [a]; const inner = (m) => m.includeOnly(selected); const outer = (m) => inner(m); const chosen = outer(source); selected.push(b); runApplication(defineApplication({ modules: [chosen] }));`,
  });
  const graph = (await pick(root, "static:app:", "main.ts")).graph;
  assert.deepEqual(
    graph.inputs?.map((id) => graph.definitions.find((n) => n.id === id)?.names[0]),
    ["a"],
  );
});

test("review2: type-only star exports do not start apps after refresh", async (t) => {
  const root = await workspace(t, "studio-review-star-");
  await files(root, {
    "barrel.ts": `export * from "@openknot-ts/wire";`,
    "main.ts": `import { runApplication, defineApplication } from "./barrel.js"; runApplication(defineApplication({}));`,
  });
  const before = await staticTargets(root, undefined, null);
  assert.ok(before.some((t) => t.application.id.startsWith("static:app:")));
  await writeFile(join(root, "barrel.ts"), `export type * from "@openknot-ts/wire";`);
  const after = await staticTargets(root, undefined, null);
  assert.ok(!after.some((t) => t.application.id.startsWith("static:app:")));
});

test("review2: type-only imports do not execute mutation modules", async (t) => {
  const root = await workspace(t, "studio-review-type-import-");
  await files(root, {
    "ports.ts": `import { expose } from "@openknot-ts/flow"; export const ports = { endpoint: expose({}) };`,
    "mutate.ts": `import { ports } from "./ports.js"; ports.endpoint = null as never; export type T = string;`,
    "main.ts": `import type { T } from "./mutate.js"; import { ports } from "./ports.js"; import { runApplication, defineApplication } from "@openknot-ts/wire"; runApplication(defineApplication({ inputs: [ports.endpoint] }));`,
  });
  const graph = (await pick(root, "static:app:", "main.ts")).graph;
  assert.equal(graph.inputs?.length, 1, JSON.stringify(graph));
});

test("review2: namespace composition omits type-only exports", async (t) => {
  const root = await workspace(t, "studio-review-type-export-");
  await files(root, {
    "ports.ts": `import { expose } from "@openknot-ts/flow"; const privatePort = expose({}); export type { privatePort }; export const endpoint = expose({});`,
    "main.ts": `import { provideFlow } from "@openknot-ts/flow/wire"; import * as ports from "./ports.js"; export const flow = provideFlow([ports]);`,
  });
  const graph = (await pick(root, "static:flow:", "main.ts")).graph;
  assert.ok(graph.definitions.some((n) => n.names.includes("endpoint")));
  assertUnconnected(graph, "privatePort");
  assert.ok(!(await staticTargets(root)).some((target) => target.application.name === "privatePort"));
});

test("review2: CommonJS deleted exports are absent from Flow and picker", async (t) => {
  const root = await workspace(t, "studio-review-cjs-delete-");
  await files(root, {
    "ports.cts": `import { expose } from "@openknot-ts/flow"; exports.endpoint = expose({}); delete exports.endpoint;`,
    "main.ts": `import { provideFlow } from "@openknot-ts/flow/wire"; import * as ports from "./ports.cjs"; export const flow = provideFlow([ports]);`,
  });
  const targets = await staticTargets(root);
  const flow = targets.find((t) => t.application.file === "main.ts");
  assert.ok(flow);
  assert.ok(!flow.graph.definitions.some((n) => n.names.includes("endpoint")));
  assert.ok(!targets.some((t) => t.application.name === "endpoint"));
});

test("review2: CommonJS endpoint belongs to its public Flow", async (t) => {
  const root = await workspace(t, "studio-review-cjs-member-");
  await files(root, {
    "ports.cts": `const { expose } = ${commonJsApi("flow")}; exports.endpoint = expose({ run() {} });`,
    "main.ts": `import { provideFlow } from "@openknot-ts/flow/wire"; import ports from "./ports.cts"; export const flow = provideFlow([ports]);`,
  });
  assert.equal(commonJsExportTypes(join(root, "ports.cts")).endpoint, "object");
  const targets = await staticTargets(root);
  const flow = targets.find((t) => t.application.file === "main.ts");
  assert.ok(flow);
  assert.ok(flow.graph.definitions.some((n) => n.names.includes("endpoint")));
  assert.ok(!targets.some((t) => t.application.name === "endpoint"));
});

test("review2: nested selection mutations before the outer call remain unresolved", async (t) => {
  const root = await workspace(t, "studio-review-wrapper-before-");
  await files(root, {
    "main.ts": `import { runApplication, defineApplication, composeModule } from "@openknot-ts/wire"; import { expose } from "@openknot-ts/flow";
const a = expose({}); const b = expose({}); const source = composeModule({ providers: { a, b } }); const selected = [a];
const inner = (m) => m.includeOnly(selected); const outer = (m) => inner(m); selected.push(b); const chosen = outer(source);
runApplication(defineApplication({ modules: [chosen] }));`,
  });
  const graph = (await pick(root, "static:app:", "main.ts")).graph;
  assert.equal(graph.inputs?.length, 0);
  assert.ok(graph.problems.some(({ message }) => message.includes("selected")));
});

test("MCP discovers a NodeNext CTS startup through a symlinked Wire require export", async (t) => {
  const root = await workspace(t, "studio-cts-mcp-");
  const wireLink = join(root, "node_modules/@openknot-ts/wire");
  const wire = join(root, "packages/wire");
  await files(root, {
    "tsconfig.json": JSON.stringify({ compilerOptions: { module: "NodeNext", moduleResolution: "NodeNext" } }),
    "packages/wire/package.json": packageManifest({
      name: "@openknot-ts/wire",
      type: "module",
      exports: {
        ".": {
          import: { types: "./import.d.ts", default: "./import.js" },
          require: { types: "./require.d.cts", default: "./require.cjs" },
        },
      },
    }),
    "packages/wire/import.d.ts": "export declare const unrelated: number;",
    "packages/wire/import.js": "export const unrelated = 1;",
    "packages/wire/require.d.cts":
      "export declare function defineApplication(options: object): object; export declare function runApplication(app: object): void;",
    "packages/wire/require.cjs": "exports.defineApplication = (options) => options; exports.runApplication = () => {};",
    "main.cts": `const { defineApplication, runApplication } = require("@openknot-ts/wire"); runApplication(defineApplication({ modules: [] }));`,
  });
  await rm(wireLink);
  await symlink(wire, wireLink);
  assert.deepEqual(
    (await staticTargets(root))
      .filter(({ application }) => application.kind === "app")
      .map(({ application }) => application.file),
    ["main.cts"],
  );

  const { client, errors } = await connectStudio({ command: process.execPath, args: [serverPath], cwd: root });
  try {
    const result = await client.callTool({ name: "studio_graph" });
    assert.notEqual(result.isError, true);
    const graph = graphSchema.parse(result.structuredContent);
    // The startup is a launch of the workspace, which is no entry of the picker.
    assert.deepEqual(graph.applications, []);
    assert.deepEqual(errors, []);
  } finally {
    await client.close();
  }
});

test("MCP follows re-exported Wire declarations in the NodeNext require project", async (t) => {
  const root = await workspace(t, "studio-cts-reexport-mcp-");
  const wireLink = join(root, "node_modules/@openknot-ts/wire");
  const wire = join(root, "packages/wire");
  await files(root, {
    "tsconfig.json": JSON.stringify({
      compilerOptions: { module: "NodeNext", moduleResolution: "NodeNext" },
      files: ["main.cts"],
    }),
    "packages/wire/package.json": packageManifest({
      name: "@openknot-ts/wire",
      type: "module",
      exports: { ".": { require: { types: "./require.d.cts", default: "./require.cjs" } } },
    }),
    "packages/wire/require.d.cts": 'export { defineApplication, runApplication } from "./impl.cjs";',
    "packages/wire/require.cjs": 'module.exports = require("./impl.cjs");',
    "packages/wire/impl.d.cts":
      "export declare function defineApplication(options: object): object; export declare function runApplication(app: object): void;",
    "packages/wire/impl.cjs":
      "exports.defineApplication = (options) => options; exports.runApplication = () => console.log('started');",
    "main.cts":
      'const { defineApplication, runApplication } = require("@openknot-ts/wire"); runApplication(defineApplication({ modules: [] }));',
  });
  await rm(wireLink);
  await symlink(wire, wireLink);
  // A startup is a launch of the workspace, which the analysis finds and which is no entry of the picker.
  const launches = async () =>
    (await staticTargets(root))
      .filter(({ application }) => application.kind === "app")
      .map(({ application }) => application.file);
  assert.deepEqual(await launches(), ["main.cts"]);
  const { stdout } = await run(process.execPath, ["main.cts"], { cwd: root });
  assert.equal(stdout.trim(), "started");
  const { client, errors } = await connectStudio({ command: process.execPath, args: [serverPath], cwd: root });
  try {
    const result = await client.callTool({ name: "studio_graph" });
    assert.notEqual(result.isError, true, JSON.stringify(result.content));
    const graph = graphSchema.parse(result.structuredContent);
    assert.deepEqual(graph.applications, []);
    assert.deepEqual(errors, []);
    const barrel = 'const impl = require("./impl.cjs"); ';
    const source = join(wire, "forward.cts");
    await writeFile(source, 'export { defineApplication, runApplication } from "./impl.cjs";');
    await run(process.execPath, [tsc, "--ignoreConfig", "--module", "NodeNext", "--noCheck", source]);
    const emitted = await readFile(join(wire, "forward.cjs"), "utf8");
    assert.match(emitted, /Object\.defineProperty\(exports, "runApplication"/);
    const launch = barrel + "const launch = impl.runApplication; ";
    for (const [form, code] of [
      ["module alias", barrel + "module.exports = impl;"],
      [
        "member assignment",
        barrel +
          "exports.runApplication = impl.runApplication;" +
          "exports.defineApplication = impl.defineApplication;",
      ],
      [
        "object replacement",
        launch + "module.exports = { runApplication: launch, defineApplication: impl.defineApplication };",
      ],
      [
        "Object.assign",
        launch + "Object.assign(exports, { runApplication: launch, defineApplication: impl.defineApplication });",
      ],
      [
        "descriptor method",
        launch +
          'exports.defineApplication = impl.defineApplication; Object.defineProperty(exports, "runApplication", { get() { return launch; } });',
      ],
      [
        "object literal getter",
        launch +
          "module.exports = { get runApplication() { return launch; }, defineApplication: impl.defineApplication };",
      ],
      [
        "assign replacement",
        launch +
          "module.exports = Object.assign({}, { runApplication: launch, defineApplication: impl.defineApplication });",
      ],
      [
        "data descriptor",
        launch +
          'exports.defineApplication = impl.defineApplication; Object.defineProperty(exports, "runApplication", { value: launch });',
      ],
      [
        "paired descriptor",
        launch +
          'exports.defineApplication = impl.defineApplication; Object.defineProperty(exports, "runApplication", { get: () => launch, set(value) {} }); exports.runApplication = undefined;',
      ],
      ["emitted getter", emitted],
      [
        "member alias",
        barrel +
          "const start = impl.runApplication; exports.runApplication = start; exports.defineApplication = impl.defineApplication;",
      ],
      [
        "destructured alias",
        barrel +
          "const { runApplication: start } = impl; exports.runApplication = start; exports.defineApplication = impl.defineApplication;",
      ],
      [
        "arrow getter",
        barrel +
          'exports.defineApplication = impl.defineApplication; Object.defineProperty(exports, "runApplication", { get: () => impl.runApplication, enumerable: true });',
      ],
      [
        "non-configurable getter",
        barrel +
          'exports.defineApplication = impl.defineApplication; Object.defineProperty(exports, "runApplication", { enumerable: true, get: function () { return impl.runApplication; } }); delete exports.runApplication;',
      ],
    ] as const) {
      await t.test(form, async () => {
        await writeFile(join(wire, "require.cjs"), code);
        assert.equal((await run(process.execPath, ["main.cts"], { cwd: root })).stdout.trim(), "started");
        assert.deepEqual(await launches(), ["main.cts"], form);
      });
    }
    await t.test("template require with a type-only Wire import", async () => {
      await writeFile(
        join(root, "main.cts"),
        'import type { runApplication } from "@openknot-ts/wire"; const wire = require(`@openknot-ts/wire`); wire.runApplication({});',
      );
      await writeFile(join(wire, "require.cjs"), emitted);
      assert.equal((await run(process.execPath, ["main.cts"], { cwd: root })).stdout.trim(), "started");
      assert.deepEqual(await launches(), ["main.cts"]);
      await writeFile(
        join(root, "main.cts"),
        'const { defineApplication, runApplication } = require("@openknot-ts/wire"); runApplication(defineApplication({ modules: [] }));',
      );
    });
    await writeFile(
      join(wire, "require.cjs"),
      'module.exports = require("./impl.cjs"); delete module.exports.runApplication;',
    );
    assert.deepEqual(await launches(), []);
    for (const code of [
      'module.exports = require("./impl.cjs"); const { exports: out } = module; delete out.runApplication;',
      'module.exports = require("./impl.cjs"); let { exports: out } = module; delete out.runApplication;',
      'module.exports = require("./impl.cjs"); const mod = module; const { exports: out } = mod; delete out.runApplication;',
      barrel + "delete impl.runApplication; exports.runApplication = impl.runApplication;",
      emitted + '\ndelete require("./impl.cjs").runApplication;',
      emitted + "\ndelete exports.runApplication;",
    ]) {
      await writeFile(join(wire, "require.cjs"), code);
      await assert.rejects(run(process.execPath, ["main.cts"], { cwd: root }), /TypeError/);
      assert.deepEqual(await launches(), [], code);
    }
    await writeFile(join(wire, "require.cjs"), 'module.exports = require("./impl.cjs");');
    await writeFile(join(wire, "impl.cjs"), 'module.exports = require("./require.cjs");');
    assert.deepEqual(await launches(), []);
  } finally {
    await client.close();
  }
});

test("App inputs follow the defineApplication options", async (t) => {
  const root = await workspace(t, "studio-application-options-");
  await files(root, {
    "app.mts": `import { defineApplication } from "@openknot-ts/wire";
import { expose } from "@openknot-ts/flow";
import { provideFlow } from "@openknot-ts/flow/wire";
export const active = expose({ run() {} });
export const inactive = expose({ run() {} });
export const app = defineApplication({ inputs: [active], unused: provideFlow([inactive]) });`,
    "main.mts": `import { runApplication } from "@openknot-ts/wire"; import { app } from "./app.mts"; runApplication(app);`,
  });
  const { graph } = await pick(root, "static:app:", "main.mts");
  assert.deepEqual(
    graph.definitions.filter(({ id }) => graph.inputs?.includes(id)).flatMap(({ names }) => names),
    ["active"],
  );
  assertUnconnected(graph, "inactive");
});
