import type { Graph, GraphNode } from "../src/graph.ts";
import { unusedNames } from "./fixtures/graph.ts";
import { staticTargets, temporaryWorkspace } from "./fixtures/workspace.ts";
import assert from "node:assert/strict";
import { symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import type { TestContext } from "node:test";
import { fileURLToPath } from "node:url";

const header = `import { defineApplication, plug, providePlugs, runApplication } from "@openknot-ts/wire";
import { command, expose, writer } from "@openknot-ts/flow";
import { operation, reader } from "@openknot-ts/behavior";
import { provideBehavior } from "@openknot-ts/behavior/wire";
`;

/** The graph of the application that a workspace of one file declares. */
async function graphOf(t: TestContext, source: string): Promise<Graph> {
  const root = await temporaryWorkspace(t, "studio-compositions-");
  await symlink(
    fileURLToPath(new URL("../../openknot-plugs/trpc/trpc-router", import.meta.url)),
    join(root, "node_modules/@openknot-ts/trpc-router"),
  );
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
/** What a node is, by what names it and what it is wired to, and not by the order of the walk. */
const wired = (graph: Graph, node: GraphNode) => ({
  kind: node.kind,
  names: node.names,
  requires: node.dependencies.map(({ name, id }) => [
    name,
    graph.definitions.find((other) => other.id === id)?.names[0],
  ]),
});

const flowing = `
const handler = command()({ run: () => {} });
const one = expose({ handler });
const two = expose({ handler });
const three = expose({ handler });
`;
const ported = `
const readOne = reader<() => Promise<number>>();
const readTwo = reader<() => Promise<number>>();
const saveOne = writer<() => Promise<void>>();
const saveTwo = writer<() => Promise<void>>();
const op = operation<string, string>()({ run: (input) => ({ isError: false as const, value: { output: input } }) });
const ops = operation.compose({ op });
`;
const application = `runApplication(defineApplication({ inputs: [roleExposures, three], modules: [providePlugs([readerPlug, writerPlug]), provideBehavior([ops])] }));`;
const grouped = `${header}${flowing}${ported}
const roleExposures = expose.compose({ one, two });
const roleReaders = reader.compose({ readOne, readTwo });
const roleWriters = writer.compose({ saveOne, saveTwo });
const readerPlug = plug({ port: roleReaders, bind: () => ({ readOne: async () => 1, readTwo: async () => 2 }) });
const writerPlug = plug({ port: roleWriters, bind: () => ({ saveOne: async () => {}, saveTwo: async () => {} }) });
${application}
`;
const ungrouped = grouped
  .replace("const roleExposures = expose.compose({ one, two });", "const roleExposures = [one, two];")
  .replace("const roleReaders = reader.compose({ readOne, readTwo });", "const roleReaders = { readOne, readTwo };")
  .replace("const roleWriters = writer.compose({ saveOne, saveTwo });", "const roleWriters = { saveOne, saveTwo };")
  .replace("inputs: [roleExposures, three]", "inputs: [...roleExposures, three]")
  .replace("const ops = operation.compose({ op });", "const ops = [op];")
  .replace("provideBehavior([ops])", "provideBehavior(ops)");

test("each composition call is a node of its own, with the API that it is of, its binding name and its members", async (t) => {
  const graph = await graphOf(t, grouped);

  const compositions = graph.definitions.filter(({ kind }) => kind === "composition");
  assert.deepEqual(
    compositions.map(({ names, composition }) => [names[0], composition]).sort(),
    [
      ["ops", "operation"],
      ["roleExposures", "expose"],
      ["roleReaders", "reader"],
      ["roleWriters", "writer"],
    ].sort(),
  );
  const members = (name: string) =>
    (named(graph, name).members ?? []).map((id) => graph.definitions.find((node) => node.id === id)?.names[0]).sort();
  assert.deepEqual(members("roleExposures"), ["one", "two"]);
  assert.deepEqual(members("roleReaders"), ["readOne", "readTwo"]);
  assert.deepEqual(members("roleWriters"), ["saveOne", "saveTwo"]);
  assert.deepEqual(members("ops"), ["op"]);
  assert.ok(named(graph, "roleExposures").location?.line);
});

test("the members of a composition are what they are without it: the same nodes, the same wiring, the same inputs", async (t) => {
  const withGroups = await graphOf(t, grouped);
  const without = await graphOf(t, ungrouped);

  const whole = (graph: Graph) =>
    graph.definitions
      .filter(({ kind }) => kind !== "composition")
      .map((node) => JSON.stringify(wired(graph, node)))
      .sort();
  assert.deepEqual(whole(withGroups), whole(without));
  const inputs = (graph: Graph) =>
    (graph.inputs ?? []).map((id) => graph.definitions.find((node) => node.id === id)?.names[0]).sort();
  assert.deepEqual(inputs(withGroups), inputs(without));
  assert.equal(
    without.definitions.some(({ kind }) => kind === "composition"),
    false,
  );
});

test("a composition among the members of another is a member of it", async (t) => {
  const graph = await graphOf(
    t,
    `${header}${flowing}
const inner = expose.compose({ one, two });
const outer = expose.compose({ inner, three });
runApplication(defineApplication({ inputs: [outer] }));
`,
  );

  const names = (name: string) =>
    (named(graph, name).members ?? []).map((id) => graph.definitions.find((node) => node.id === id)?.names[0]).sort();
  assert.deepEqual(names("inner"), ["one", "two"]);
  assert.deepEqual(names("outer"), ["inner", "three"]);
});

test("a router that is composed is a unit, as it was, and not a composition", async (t) => {
  const graph = await graphOf(
    t,
    `${header}${flowing}
import { trpcRouter } from "@openknot-ts/trpc-router";
const router = trpcRouter({ requirements: { one }, routes: () => ({}) });
const routes = trpcRouter.compose({ router });
runApplication(defineApplication({ inputs: [one], modules: [providePlugs([router])] }));
`,
  );

  assert.equal(
    graph.definitions.some(({ kind }) => kind === "composition"),
    false,
  );
  assert.equal(named(graph, "router").kind, "unit");
});

const wireHeader = `import { composeModule, defineApplication, plug, runApplication } from "@openknot-ts/wire";
import { command, expose } from "@openknot-ts/flow";
import { provideFlow } from "@openknot-ts/flow/wire";
import { reader } from "@openknot-ts/behavior";
const handler = command()({ run: () => {} });
const one = expose({ handler });
const two = expose({ handler });
const three = expose({ handler });
const foreign = expose({ handler });
const g = expose.compose({ one, two });
`;
/** The members of the composition that a name binds, by their names; nothing when the graph has none of that name. */
const membersOf = (graph: Graph, name: string) =>
  graph.definitions
    .find((node) => node.kind === "composition" && node.names.includes(name))
    ?.members?.map((id) => graph.definitions.find((node) => node.id === id)?.names[0])
    .sort();

test("a composition holds all of its members under the selections of a module, and what a selection takes out is unused", async (t) => {
  // `foreign` is declared and listed by nothing, so it is unused whatever the selection is.
  const exclusions = {
    "m.exclude([three])": ["foreign", "three"],
    "m.exclude([])": ["foreign"],
    "m.includeOnly([one])": ["foreign", "three", "two"],
  } as const;
  for (const [selection, taken] of Object.entries(exclusions)) {
    const graph = await graphOf(
      t,
      `${wireHeader}
const m = provideFlow([g, three]);
runApplication(defineApplication({ modules: [${selection}] }));
`,
    );
    assert.deepEqual(membersOf(graph, "g"), ["one", "two"], selection);
    assert.deepEqual(unusedNames(graph).sort(), [...taken], selection);
  }
});

test("a composition that a port of a plug is, is kept when another provider of the module is excluded", async (t) => {
  const graph = await graphOf(
    t,
    `${wireHeader}
const readOne = reader<() => Promise<number>>();
const readTwo = reader<() => Promise<number>>();
const readers = reader.compose({ readOne, readTwo });
const adapter = plug({ port: readers, bind: () => ({ readOne: async () => 1, readTwo: async () => 2 }) });
const other = plug({ port: reader<() => Promise<number>>(), bind: () => async () => 3 });
const io = composeModule({ providers: { adapter, other } });
runApplication(defineApplication({ modules: [io.exclude([other])] }));
`,
  );

  assert.deepEqual(membersOf(graph, "readers"), ["readOne", "readTwo"]);
});

test("a composition that a rejected selection reached first is there when the module is used after it, or before", async (t) => {
  const sources = {
    "a selection that is not valid, and then the module": "[m.includeOnly([foreign]), m]",
    "the module, and then a selection that is not valid": "[m, m.includeOnly([foreign])]",
  };
  for (const [name, modules] of Object.entries(sources)) {
    const graph = await graphOf(
      t,
      `${wireHeader}
const m = provideFlow([g, three]);
runApplication(defineApplication({ modules: ${modules} }));
`,
    );
    assert.deepEqual(membersOf(graph, "g"), ["one", "two"], name);
  }
});

test("a composition retains its declared members and remains present without members", async (t) => {
  const graph = await graphOf(
    t,
    `${wireHeader}
runApplication(defineApplication({ inputs: [g], modules: [composeModule({ providers: { one } }).exclude([one])] }));
`,
  );
  assert.deepEqual(membersOf(graph, "g"), ["one", "two"]);
  assert.ok(unusedNames(graph).includes("one"));
  assert.ok(!unusedNames(graph).includes("two"));

  // A composition of the member that was taken out is as its members are: it has it, and nothing wires it.
  const emptied = await graphOf(
    t,
    `${wireHeader}
const only = expose.compose({ one });
runApplication(defineApplication({ inputs: [only], modules: [composeModule({ providers: { one } }).exclude([one])] }));
`,
  );
  assert.deepEqual(membersOf(emptied, "only"), ["one"]);
  assert.ok(unusedNames(emptied).includes("one"));
  assert.ok(!unusedNames(emptied).includes("only"), "a composition is wired by none");

  const none = await graphOf(
    t,
    `${wireHeader}
const nothing = expose.compose({});
runApplication(defineApplication({ inputs: [nothing] }));
`,
  );
  assert.deepEqual(membersOf(none, "nothing"), []);
  const nothing = none.definitions.find((node) => node.kind === "composition" && node.names.includes("nothing"));
  assert.ok(nothing);
  assert.ok(none.declaredInputs?.includes(nothing.id));
});

test("an empty composition remains declared through module selections", async (t) => {
  for (const selection of ["m.includeOnly([nothing])", "m.exclude([])"]) {
    const graph = await graphOf(
      t,
      `${wireHeader}
const nothing = expose.compose({});
const m = provideFlow([nothing]);
runApplication(defineApplication({ modules: [${selection}] }));
`,
    );
    const nothing = graph.definitions.find((node) => node.kind === "composition" && node.names.includes("nothing"));
    assert.ok(nothing, selection);
    assert.deepEqual(nothing.members, [], selection);
    assert.ok(graph.declaredInputs?.includes(nothing.id), selection);
  }
});

test("an empty composition is declared by the selections that take it and by no other, as is a composition with members", async (t) => {
  // The application lists `three`, so each selection filters the inputs of the module.
  const selections = {
    "m.includeOnly([nothing])": { nothing: true, held: false },
    "m.includeOnly([one])": { nothing: false, held: false },
    "m.exclude([])": { nothing: true, held: true },
    "m.exclude([one])": { nothing: true, held: true },
    "m.when(true)": { nothing: true, held: true },
    "m.when(false)": { nothing: false, held: false },
  } as const;
  for (const [selection, declared] of Object.entries(selections)) {
    const graph = await graphOf(
      t,
      `${wireHeader}
const nothing = expose.compose({});
const held = expose.compose({ two });
const m = provideFlow([nothing, held, one]);
runApplication(defineApplication({ inputs: [three], modules: [${selection}] }));
`,
    );
    for (const name of ["nothing", "held"] as const) {
      const node = graph.definitions.find((entry) => entry.kind === "composition" && entry.names.includes(name));
      assert.ok(node, `${selection}: ${name} is a node`);
      assert.equal(graph.declaredInputs?.includes(node.id) ?? false, declared[name], `${selection}: ${name}`);
    }
    assert.deepEqual(membersOf(graph, "nothing"), [], selection);
  }
});

test("a group of readers or of writers that a module provides is no input of the Application", async (t) => {
  const graph = await graphOf(
    t,
    `import { defineApplication, runApplication } from "@openknot-ts/wire";
import { command, expose, writer } from "@openknot-ts/flow";
import { provideFlow } from "@openknot-ts/flow/wire";
import { reader } from "@openknot-ts/behavior";
const handler = command()({ run: () => {} });
const one = expose({ handler });
const readOne = reader<() => Promise<number>>();
const saveOne = writer<() => Promise<void>>();
const readers = reader.compose({ readOne });
const writers = writer.compose({ saveOne });
const m = provideFlow([readers, writers, one]);
runApplication(defineApplication({ inputs: [one], modules: [m] }));
`,
  );

  const declared = (graph.declaredInputs ?? graph.inputs ?? []).map(
    (id) => graph.definitions.find((node) => node.id === id)?.names[0],
  );
  assert.deepEqual(declared, ["one"]);
  assert.deepEqual(membersOf(graph, "readers"), ["readOne"]);
  assert.deepEqual(membersOf(graph, "writers"), ["saveOne"]);
});

test("a member that a composition names twice is one member of it", async (t) => {
  const graph = await graphOf(
    t,
    `${header}${flowing}
const alias = one;
const twice = expose.compose({ a: one, b: one });
const named = expose.compose({ one, alias });
runApplication(defineApplication({ inputs: [twice, named, two] }));
`,
  );

  // The node is one, whatever the keys that name it: the composition holds it once.
  assert.equal(membersOf(graph, "twice")?.length, 1);
  assert.equal(membersOf(graph, "named")?.length, 1);
  // `three` is declared and listed by nothing: it is a node beside them.
  assert.equal(graph.definitions.filter(({ kind }) => kind === "expose").length, 3);
});
