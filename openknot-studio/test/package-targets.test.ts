import { withApplicationGraphs } from "../src/application-graph.ts";
import { bareWorkspace, files, workspace } from "./fixtures/discovery.ts";
import { unusedNames } from "./fixtures/graph.ts";
import { packageManifest, packageUsing, staticTargets } from "./fixtures/workspace.ts";
import assert from "node:assert/strict";
import { basename, join } from "node:path";
import { test } from "node:test";

const flowHeader = 'import { command, expose, listener, query } from "@openknot-ts/flow";\n';
const provideFlow = 'import { provideFlow } from "@openknot-ts/flow/wire";\n';
const behaviorHeader = 'import { model, operation, standalone } from "@openknot-ts/behavior";\n';
const ids = async (root: string) => (await staticTargets(root)).map(({ application }) => application.id).sort();

test("a package of three files is one target, and its ID survives a new file", async (t) => {
  const root = await workspace(t, "studio-package-three-");
  await files(root, {
    "one.ts": `${flowHeader}export const create = command()({ run() {} });`,
    "two.ts": `${flowHeader}export const read = query()({ run() {} });`,
    "three.ts": `${flowHeader}export const endpoint = expose({});`,
  });
  assert.deepEqual(await ids(root), ["static:package:package.json:module"]);
  await files(root, { "four.ts": `${flowHeader}export const events = listener({});` });
  const targets = await staticTargets(root);
  assert.deepEqual(
    targets.map(({ application }) => application.id),
    ["static:package:package.json:module"],
  );
  assert.deepEqual(
    targets[0]!.graph.definitions
      .flatMap((node) => node.names)
      .filter((name) => name !== "defaultUnitOfWork")
      .sort(),
    ["create", "endpoint", "events", "read"],
  );
});

test("a package with Flow roots and Behavior roots is one Flow, and one with Behavior roots alone is a Behavior", async (t) => {
  const root = await workspace(t, "studio-package-mixed-");
  await files(root, {
    "mixed/package.json": packageManifest({ name: "mixed" }),
    "mixed/flow.ts": `${flowHeader}export const endpoint = expose({});`,
    "mixed/behavior.ts": `${behaviorHeader}export const action = operation({});`,
    "only/package.json": packageManifest({ name: "only" }),
    "only/behavior.ts": `${behaviorHeader}export const State = model({}); export const change = operation({});`,
  });
  const targets = await staticTargets(root);
  assert.deepEqual(
    targets.map(({ application }) => [application.id, application.kind, application.name, application.file]),
    [
      ["static:package:mixed/package.json:module", "flow", "mixed", "mixed/package.json"],
      ["static:package:only/package.json:module", "behavior", "only", "only/package.json"],
    ],
  );
  const kinds = (name: string) =>
    targets
      .find(({ application }) => application.name === name)!
      .graph.definitions.map(({ kind }) => kind)
      .filter((kind) => kind !== "unit-of-work")
      .sort();
  assert.deepEqual(kinds("mixed"), ["expose", "operation"]);
  assert.deepEqual(kinds("only"), ["model", "operation"]);
});

test("an alias of a root makes no target, and a call that makes one does", async (t) => {
  const root = await workspace(t, "studio-package-alias-");
  await files(root, {
    "flow/package.json": packageManifest({ name: "flow" }),
    "flow/exposures.ts": `${flowHeader}export const named = expose({});
export const exposures = expose.compose({ named, inline: expose({}) });
export const endpoint = () => expose({});
export const crud = () => ({ get: expose({}) });
export const kept = crud();`,
    "transport/package.json": packageUsing("transport", "flow"),
    "transport/router.ts": `import { exposures, kept, named } from "../flow/exposures.ts";
export const served = { named, member: exposures.members.named, inline: exposures.members.inline, made: kept.get };
export const again = served.inline;
export const { inline } = exposures.members;`,
    "maker/package.json": packageUsing("maker", "flow"),
    "maker/exposures.ts": `import { endpoint } from "../flow/exposures.ts";
export const made = endpoint();`,
    "taker/package.json": packageUsing("taker", "flow"),
    "taker/exposures.ts": `import { crud } from "../flow/exposures.ts";
export const { get } = crud();`,
  });
  assert.deepEqual(await ids(root), [
    "static:package:flow/package.json:module",
    "static:package:maker/package.json:module",
    "static:package:taker/package.json:module",
  ]);
});

test("one provideFlow leaves no Flow target for the package, and two give two", async (t) => {
  const root = await workspace(t, "studio-package-provide-");
  const provide = 'import { provideFlow } from "@openknot-ts/flow/wire";\n';
  await files(root, {
    "ports.ts": `${flowHeader}export const first = expose({}); export const second = expose({}); export const left = expose({});`,
    "one.ts": `${provide}import { first } from "./ports.ts"; export const composed = provideFlow([first]);`,
  });
  // The composition is the Flow of the package: the exposures that it does not take are nodes of it, which nothing wires.
  const targets = await staticTargets(root);
  assert.deepEqual(
    targets.map(({ application }) => application.id),
    ["static:flow:one.ts:composed:1"],
  );
  assert.deepEqual(unusedNames(targets[0]!.graph), ["second", "left"]);
  await files(root, {
    "two.ts": `${provide}import { second } from "./ports.ts"; export const other = provideFlow([second]);`,
  });
  assert.deepEqual(await ids(root), ["static:flow:one.ts:composed:1", "static:flow:two.ts:other:1"]);
  // Both hold every exposure, with each composition's own wiring.
  const both = await staticTargets(root);
  assert.deepEqual(
    both.map((target) => unusedNames(target.graph)),
    [
      ["second", "left"],
      ["first", "left"],
    ],
  );
});

test("a composition is called by its package without the scope, a standalone by its declaration, and the ID keeps the declaration", async (t) => {
  const root = await workspace(t, "studio-package-named-");
  await files(root, {
    "orders/package.json": packageManifest({ name: "@packages/orders" }),
    "orders/flow.ts": `${flowHeader}${provideFlow}export const flow = provideFlow([expose({})]); export const second = provideFlow([expose({})]);`,
    "roles/package.json": packageManifest({ name: "@packages/roles" }),
    "roles/behavior.ts": `${behaviorHeader}import { provideBehavior } from "@openknot-ts/behavior/wire";
const op = operation({}); export const behavior = provideBehavior([op]); export const use = standalone(op);`,
    "unnamed/package.json": packageManifest(),
    "unnamed/flow.ts": `${flowHeader}${provideFlow}export const flow = provideFlow([expose({})]);`,
  });
  assert.deepEqual(
    (await staticTargets(root)).map(({ application }) => [application.id, application.name]),
    [
      ["static:flow:orders/flow.ts:flow:1", "orders"],
      ["static:flow:orders/flow.ts:second:1", "orders"],
      ["static:behavior:roles/behavior.ts:behavior:1", "roles"],
      ["static:behavior:roles/behavior.ts:use:1", "use"],
      ["static:flow:unnamed/flow.ts:flow:1", "unnamed"],
    ],
  );
});

test("the examples of a package give no target, node or container, and a package of its own among them does", async (t) => {
  const root = await workspace(t, "studio-package-examples-");
  const example = `${flowHeader}import { defineApplication, runApplication } from "@openknot-ts/wire";
const greet = expose({}); runApplication(defineApplication({ inputs: [greet] }));`;
  await files(root, {
    "plug/package.json": packageManifest({ name: "plug" }),
    "plug/src/index.ts": 'import { unit } from "@openknot-ts/wire";\nexport const server = unit({ factory: () => 1 });',
    "plug/examples/usage.ts": example,
    "plug/examples/nested/usage.ts": example,
    "orders/package.json": packageManifest({ name: "orders" }),
    "orders/src/examples/flow.ts": `${flowHeader}export const order = expose({});`,
    "orders/examples/usage.ts": `${flowHeader}export const sample = expose({});`,
    "examples/usage.ts": example,
    "examples/shop/package.json": packageManifest({ name: "shop" }),
    "examples/shop/flow.ts": `${flowHeader}export const buy = expose({});`,
  });
  const targets = await staticTargets(root);
  assert.deepEqual(
    targets.map(({ application, graph }) => [
      application.id,
      graph.definitions.filter(({ kind }) => kind === "expose").flatMap(({ names }) => names),
    ]),
    [
      ["static:package:examples/shop/package.json:module", ["buy"]],
      ["static:package:orders/package.json:module", ["order"]],
    ],
  );
});

test("a standalone stands beside the target of its package", async (t) => {
  const root = await workspace(t, "studio-package-standalone-");
  await files(root, {
    "uses.ts": `${behaviorHeader}const op = operation({}); export const use = standalone(op); export const extra = operation({});`,
  });
  assert.deepEqual(await ids(root), ["static:behavior:uses.ts:use:1", "static:package:package.json:module"]);
});

test("a package that no manifest is above is the workspace folder", async (t) => {
  const root = await bareWorkspace(t, "studio-package-folder-");
  await files(root, { "ports.ts": `${flowHeader}export const endpoint = expose({});` });
  const targets = await staticTargets(root);
  assert.deepEqual(
    targets.map(({ application }) => application),
    [{ id: "static:package:.:module", kind: "flow", name: basename(root), file: ".", line: 1 }],
  );
});

/** Two applications, each of its own flow and behavior packages, a library that both load, and what uses them and no target loads. */
const applications = async (t: Parameters<typeof workspace>[0]) => {
  const root = await workspace(t, "studio-applications-");
  const wire = 'import { unit } from "@openknot-ts/wire";\n';
  const own = (name: string, source: string, ...uses: string[]) => ({
    [`${name}/package.json`]: packageUsing(name, ...uses),
    [`${name}/src.ts`]: source,
  });
  await files(root, {
    ...own("lib", `${wire}export const shared = unit({ factory: () => 0 });`),
    ...own("a-behavior", `${behaviorHeader}export const aAction = operation({});`),
    ...own(
      "a-flow",
      `${flowHeader}${provideFlow}import { aAction } from "../a-behavior/src.ts"; import { shared } from "../lib/src.ts";
export const aEndpoint = expose({ handler: command()({ requirements: { aAction, shared }, run() {} }) }); export const aFlow = provideFlow([aEndpoint]);`,
      "a-behavior",
      "lib",
    ),
    ...own("b-behavior", `${behaviorHeader}export const bAction = operation({});`),
    ...own(
      "b-flow",
      `${flowHeader}${provideFlow}import { bAction } from "../b-behavior/src.ts"; import { shared } from "../lib/src.ts";
export const bEndpoint = expose({ handler: command()({ requirements: { bAction, shared }, run() {} }) }); export const bFlow = provideFlow([bEndpoint]);`,
      "b-behavior",
      "lib",
    ),
    // What uses an application, and that nothing loads.
    ...own(
      "a-server",
      `${wire}import { aEndpoint } from "../a-flow/src.ts"; export const aServer = unit({ requirements: { aEndpoint }, factory: () => 1 });`,
      "a-flow",
    ),
    ...own(
      "b-server",
      `${wire}import { bEndpoint } from "../b-flow/src.ts"; import { shared } from "../lib/src.ts";
export const bServer = unit({ requirements: { bEndpoint, shared }, factory: () => 1 });`,
      "b-flow",
      "lib",
    ),
    ...own(
      "both-server",
      `${wire}import { aEndpoint } from "../a-flow/src.ts"; import { bEndpoint } from "../b-flow/src.ts";
export const bothServer = unit({ requirements: { aEndpoint, bEndpoint }, factory: () => 1 });`,
      "a-flow",
      "b-flow",
    ),
    // What uses neither, and shares the library only.
    ...own(
      "loner",
      `${wire}import { shared } from "../lib/src.ts"; export const lonely = unit({ requirements: { shared }, factory: () => 1 });`,
      "lib",
    ),
  });
  const targets = await staticTargets(root);
  const graph = (name: string) => targets.find(({ application }) => application.name === name)!.graph;
  const names = (name: string) =>
    graph(name)
      .definitions.flatMap((node) => node.names)
      .filter((item) => item !== "defaultUnitOfWork");
  return { targets, names, unused: (name: string) => unusedNames(graph(name)) };
};

test("each application has its own packages, those of another are in none of its targets, not even as unused", async (t) => {
  const { targets, names, unused } = await applications(t);
  assert.deepEqual(
    targets.map(({ application }) => application.name),
    ["a-behavior", "a-flow", "b-behavior", "b-flow"],
  );
  // What an application has: its packages and what they depend on, and its consumers, which no target has and which depend on its
  // package. The library that the applications share is in both.
  assert.deepEqual(names("a-flow").sort(), ["aAction", "aEndpoint", "aServer", "shared"]);
  assert.deepEqual(names("b-flow").sort(), ["bAction", "bEndpoint", "bServer", "shared"]);
  // The consumer of an application depends on its Flow, which the Behavior of it does not have.
  assert.deepEqual(names("a-behavior"), ["aAction"]);
  assert.deepEqual(names("b-behavior"), ["bAction"]);
  for (const [name, own] of [
    ["a-flow", ["aServer"]],
    ["b-flow", ["bServer"]],
    ["a-behavior", []],
    ["b-behavior", []],
  ] as const) {
    // Its consumers are in it, which nothing wires, and nothing else is.
    assert.deepEqual(unused(name).sort(), [...own].sort(), name);
  }
});

test("a package that imports neither application, or only the library that they share, is in none of them", async (t) => {
  const { targets, names } = await applications(t);
  for (const { application } of targets) {
    assert.ok(!names(application.name).includes("lonely"), application.name);
  }
});

test("a package that uses two applications is in neither, and brings none of the nodes of one into the other", async (t) => {
  const { names } = await applications(t);
  for (const name of ["a-flow", "b-flow", "a-behavior", "b-behavior"]) {
    assert.ok(!names(name).includes("bothServer"), name);
  }
  assert.ok(!names("a-flow").includes("bEndpoint") && !names("b-flow").includes("aEndpoint"));
  assert.ok(!names("a-behavior").includes("aEndpoint") && !names("b-behavior").includes("bEndpoint"));
});

test("a package that another package loads is of the graph of the one that loads it", async (t) => {
  const root = await workspace(t, "studio-package-importing-");
  await files(root, {
    "lib/package.json": packageManifest({ name: "lib" }),
    "lib/src.ts": `${behaviorHeader}export const action = operation({});`,
    "app/package.json": packageUsing("app", "lib"),
    "app/src.ts": `${flowHeader}import { action } from "../lib/src.ts"; export const endpoint = expose({ handler: command()({ requirements: { action }, run() {} }) });`,
  });
  const targets = await staticTargets(root);
  const names = (name: string) =>
    targets
      .find(({ application }) => application.name === name)!
      .graph.definitions.flatMap((node) => node.names)
      .filter((item) => item !== "defaultUnitOfWork");
  // The package that the application imports is one that its graph has, and is a target of its own.
  assert.deepEqual(names("lib"), ["action"]);
  assert.ok(names("app").includes("action"));
  assert.ok(names("app").includes("endpoint"));
  assert.ok(!names("lib").includes("endpoint"));
});

test("a query that nothing provides, an exclusion and a model and an error that no code names are unused", async (t) => {
  const root = await workspace(t, "studio-unused-");
  await files(root, {
    "main.ts": `${flowHeader}import { error, model, reader } from "@openknot-ts/behavior";
import { provideFlow } from "@openknot-ts/flow/wire";
const orphan = query()({ run() {} });
const handler = command()({ run() {} });
const endpoint = expose({ handler });
const left = expose({});
export const flow = provideFlow([endpoint, left]).includeOnly([endpoint]);
export const Named = model({}); export type Named = typeof Named;
export const Lonely = model({}); export type Lonely = typeof Lonely;
export const lookup = reader<() => Promise<Named>>();
export const Lost = error("Lost", () => "lost");
export const Used = error("Used", () => "used");
export const use = () => Used();`,
  });
  const [target] = await staticTargets(root);
  assert.equal(target!.application.id, "static:flow:main.ts:flow:1");
  // The query that no one provides, what the selection takes out, and the model and the error that no code names. A model that
  // a reader names, only as a type, is not unused, and nor is an error that code calls.
  assert.deepEqual(unusedNames(target!.graph).sort(), ["Lonely", "Lost", "left", "lookup", "orphan"].sort());
  const wired = target!.graph.definitions
    .flatMap((node) => node.names)
    .filter((name) => !unusedNames(target!.graph).includes(name));
  assert.ok(
    wired.includes("endpoint") && wired.includes("handler") && wired.includes("Named") && wired.includes("Used"),
  );
});

test("a target that is a package has no unused node of its own packages", async (t) => {
  const root = await workspace(t, "studio-unused-package-");
  await files(root, {
    "main.ts": `${flowHeader}import { model } from "@openknot-ts/behavior";
export const orphan = query()({ run() {} });
export const Lonely = model({});`,
  });
  const [target] = await staticTargets(root);
  assert.equal(target!.application.id, "static:package:package.json:module");
  assert.deepEqual(
    target!.graph.definitions.flatMap((node) => node.names).filter((name) => name !== "defaultUnitOfWork"),
    ["orphan", "Lonely"],
  );
  assert.equal(target!.graph.unused, undefined);
});

test("a change to a file is a change to what imports it and to the targets that have its package", async (t) => {
  const root = await workspace(t, "studio-package-affected-");
  await files(root, {
    "lib/package.json": packageManifest({ name: "lib" }),
    "lib/changed.ts": `${flowHeader}export const first = expose({});`,
    "lib/sibling.ts": `${flowHeader}export const second = expose({});`,
    "app/package.json": packageUsing("app", "lib"),
    "app/main.ts": `${flowHeader}import { second } from "../lib/sibling.ts"; export const used = expose({ handler: second });`,
    "far/package.json": packageManifest({ name: "far" }),
    "far/alone.ts": `${flowHeader}export const third = expose({});`,
  });
  const affected = await withApplicationGraphs(root, ["lib/changed.ts"], (_targets, found) => found);
  // The target that is the package of the file, and the one that depends on that package: each by the manifest that names it.
  assert.deepEqual(
    [...affected].sort(),
    [join(root, "lib/changed.ts"), join(root, "lib/package.json"), join(root, "app/package.json")].sort(),
  );
});

test("a change to a file of a package that has no manifest is a change to the target that is the folder", async (t) => {
  const root = await bareWorkspace(t, "studio-package-bare-");
  await files(root, { "ports.ts": `${flowHeader}export const endpoint = expose({});` });
  const affected = await withApplicationGraphs(root, ["ports.ts"], (targets, found) => ({
    found,
    targets: targets.map(({ file }) => file),
  }));
  assert.deepEqual(affected.targets, ["."]);
  // The folder names the target, as the manifest names the target of a package that has one.
  assert.deepEqual([...affected.found].sort(), [join(root, "ports.ts"), root].sort());
});

test("a package of the workspace is loaded by what imports it, and not by every target that uses a library outside the workspace", async (t) => {
  const root = await bareWorkspace(t, "studio-package-outside-");
  await files(root, {
    "ports.ts": `${flowHeader}export const endpoint = expose({});`,
    "other/package.json": packageManifest({ name: "other" }),
    "other/main.ts": `${flowHeader}export const another = expose({});`,
  });
  const targets = await staticTargets(root);
  const names = (name: string) =>
    targets
      .find(({ application }) => application.name === name)!
      .graph.definitions.flatMap((node) => node.names)
      .filter((item) => item !== "defaultUnitOfWork");
  // Both load OpenKnot, which is outside the workspace; neither is thereby the other's package.
  assert.deepEqual(names("other"), ["another"]);
  assert.deepEqual(names(basename(root)), ["endpoint"]);
});
