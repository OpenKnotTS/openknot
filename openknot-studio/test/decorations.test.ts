import { compositionGroups, nodeRelations } from "../src/graph.ts";
import type { CompositionBranch, Graph, GraphNode } from "../src/graph.ts";
import { moduleManifest, staticTargets, temporaryWorkspace } from "./fixtures/workspace.ts";
import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import type { TestContext } from "node:test";

/** The graph of the application that a workspace of one file declares. */
async function graphOf(t: TestContext, source: string): Promise<Graph> {
  const root = await temporaryWorkspace(t, "studio-decorations-");
  await writeFile(join(root, "main.ts"), source);
  const target = (await staticTargets(root)).find((item) => item.application.id.startsWith("static:app:"));
  assert.ok(target);
  return target.graph;
}
const named = (graph: Graph, name: string): GraphNode => {
  const found = graph.definitions.find((node) => node.names.includes(name));
  assert.ok(found, `the graph has ${name}`);
  return found;
};

const header = `import { decorate, defineApplication, providePlugs, runApplication, unit } from "@openknot-ts/wire";
const clock = unit({ factory: () => 1 });
const audit = unit({ factory: () => 2 });
const mailer = unit({ factory: () => ({ send: (to: string) => to }) });
`;

test("a decorate() call is a decoration that requires what it says and decorates its target", async (t) => {
  const graph = await graphOf(
    t,
    `${header}
const logged = decorate(mailer, { requirements: { clock }, wrap: (inner) => inner });
const audited = decorate(mailer, { requirements: { audit }, wrap: (inner) => inner });
runApplication(defineApplication({ inputs: [mailer], modules: [providePlugs([logged, audited])] }));
`,
  );
  const [logged, audited, mailer] = [named(graph, "logged"), named(graph, "audited"), named(graph, "mailer")];
  assert.equal(logged.kind, "decoration");
  assert.equal(audited.kind, "decoration");
  assert.deepEqual(
    logged.dependencies.map(({ name, id }) => [name, id]),
    [["clock", named(graph, "clock").id]],
  );
  assert.deepEqual(
    logged.sections?.find(({ name }) => name === "target")?.entries.map(({ id }) => id),
    [mailer.id],
  );
  // The target says its decorations in the order that Wire applies them: the first is the innermost.
  assert.deepEqual(mailer.decorations, [logged.id, audited.id]);
});

test("the target of a decoration is a relation of it that is no use of the target", async (t) => {
  const graph = await graphOf(
    t,
    `${header}
const logged = decorate(mailer, { requirements: { clock }, wrap: (inner) => inner });
runApplication(defineApplication({ inputs: [mailer], modules: [providePlugs([logged])] }));
`,
  );
  const [logged, mailer, clock] = [named(graph, "logged"), named(graph, "mailer"), named(graph, "clock")];
  assert.deepEqual(nodeRelations(logged), [
    { id: clock.id, relation: "requirements" },
    { id: mailer.id, relation: "target", wraps: true },
  ]);
  // The target is not around its decoration, and what it requires is its own.
  assert.deepEqual(nodeRelations(mailer), []);
});

test("a function of the same name that is not Wire's makes no decoration", async (t) => {
  const graph = await graphOf(
    t,
    `${header.replace("decorate, ", "")}
const decorate = (target: unknown, options: unknown) => (options ? target : undefined);
const fake = decorate(mailer, { requirements: { clock } });
runApplication(defineApplication({ inputs: [mailer], modules: [providePlugs([mailer])] }));
`,
  );
  assert.equal(
    graph.definitions.some(({ kind }) => kind === "decoration"),
    false,
  );
  assert.deepEqual(named(graph, "mailer").decorations, []);
});

test("a decoration whose target is not resolved is not recorded on any target", async (t) => {
  const graph = await graphOf(
    t,
    `${header}
declare const somewhere: typeof mailer;
const lost = decorate(somewhere, { requirements: { clock }, wrap: (inner) => inner });
runApplication(defineApplication({ inputs: [mailer], modules: [providePlugs([lost])] }));
`,
  );
  assert.deepEqual(named(graph, "mailer").decorations, []);
});

test("the decorations of a target are in the order that Wire applies them: that of the listed modules, a namespace by its sorted names", async (t) => {
  const root = await temporaryWorkspace(t, "studio-decorations-order-");
  await writeFile(join(root, "package.json"), moduleManifest);
  await writeFile(
    join(root, "ports.ts"),
    `import { unit } from "@openknot-ts/wire";\nexport const mailer = unit({ factory: () => 1 });\n`,
  );
  await writeFile(
    join(root, "plugs.ts"),
    `import { decorate } from "@openknot-ts/wire";
import { mailer } from "./ports.ts";
export const timed = decorate(mailer, { wrap: (inner) => inner });
export const audited = decorate(mailer, { wrap: (inner) => inner });
`,
  );
  await writeFile(
    join(root, "main.ts"),
    `import { defineApplication, providePlugs, runApplication } from "@openknot-ts/wire";
import { mailer } from "./ports.ts";
runApplication(defineApplication({ inputs: [mailer], modules: [providePlugs([() => import("./plugs.ts")])] }));
`,
  );
  const target = (await staticTargets(root)).find((item) => item.application.id.startsWith("static:app:"))!;
  const mailer = named(target.graph, "mailer");
  assert.deepEqual(
    mailer.decorations.map((id) => target.graph.definitions.find((node) => node.id === id)!.names[0]),
    ["audited", "timed"],
  );
});

test("a decoration of another decoration, which Wire does not compose, is not recorded", async (t) => {
  const graph = await graphOf(
    t,
    `${header}
const inner = decorate(mailer, { wrap: (value) => value });
const outer = decorate(inner, { wrap: (value) => value });
runApplication(defineApplication({ inputs: [mailer], modules: [providePlugs([inner, outer])] }));
`,
  );
  assert.deepEqual(named(graph, "mailer").decorations, [named(graph, "inner").id]);
  assert.equal(
    named(graph, "outer").sections?.some(({ name }) => name === "target"),
    false,
  );
  assert.deepEqual(named(graph, "inner").decorations, []);
});

test("the tree of an application has what a decoration requires under it, and not what it decorates", async (t) => {
  const graph = await graphOf(
    t,
    `${header}
const logged = decorate(mailer, { requirements: { clock }, wrap: (inner) => inner });
runApplication(defineApplication({ inputs: [mailer], modules: [providePlugs([logged])] }));
`,
  );
  const branches = (found: CompositionBranch[]): CompositionBranch[] =>
    found.flatMap((branch) => [branch, ...branches(branch.children)]);
  const all = branches(compositionGroups(graph).flatMap(({ branches: roots }) => roots));
  const under = all.find(({ node }) => node.names.includes("logged"))!;

  assert.deepEqual(
    under.children.map(({ node }) => node.names[0]),
    ["clock"],
  );
  // What it decorates is a knot of its own, and is a root of the tree as it was without the decoration.
  assert.equal(
    all.some(({ node, children }) => node.names.includes("mailer") && children.length > 0),
    false,
  );
  assert.ok(all.some(({ node }) => node.names.includes("mailer")));
});
