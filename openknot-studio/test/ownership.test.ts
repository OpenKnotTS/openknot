import { bareWorkspace, files, workspace } from "./fixtures/discovery.ts";
import { unusedNames } from "./fixtures/graph.ts";
import { packageUsing, staticTargets } from "./fixtures/workspace.ts";
import assert from "node:assert/strict";
import { test } from "node:test";

const flow = 'import { command, expose } from "@openknot-ts/flow";\n';
const flowWire = 'import { provideFlow } from "@openknot-ts/flow/wire";\n';
const behavior = 'import { error, model, operation, reader } from "@openknot-ts/behavior";\n';
const wire = 'import { defineApplication, runApplication, unit } from "@openknot-ts/wire";\n';

/** What a target of a workspace holds, by the names of its nodes, and which of them nothing wires. */
const holding = async (root: string, pick: (id: string) => boolean) => {
  const targets = (await staticTargets(root)).filter(({ application }) => pick(application.id));
  assert.equal(targets.length, 1, targets.map(({ application }) => application.id).join(", "));
  const { graph } = targets[0]!;
  return {
    names: graph.definitions.flatMap((node) => node.names).filter((name) => name !== "defaultUnitOfWork"),
    unused: unusedNames(graph),
    graph,
  };
};
const isApp = (id: string) => id.startsWith("static:app:");
const isPackage = (id: string) => id.endsWith(":module");

test("a package has what its manifest depends on, whatever its files import and however they import it", async (t) => {
  const root = await workspace(t, "studio-owned-types-");
  await files(root, {
    "behavior/package.json": packageUsing("behavior"),
    "behavior/models.ts": `${behavior}export const Activity = model({}); export const Team = model({}); export const Shift = model({});`,
    "app/package.json": packageUsing("app", "behavior"),
    // The only root file takes a type of the behavior package, and no value.
    "app/main.ts": `${flow}import type { Activity } from "../behavior/models.ts";
export const endpoint = expose({}); export type Shape = typeof Activity;`,
    // Another file of the package reaches what the behavior package declares.
    "app/wiring.ts": `${wire}import { Team } from "../behavior/models.ts"; export const wiring = unit({ requirements: { Team }, factory: () => 1 });`,
  });
  const { names } = await holding(root, (id) => isPackage(id) && id.includes("app/"));
  for (const model of ["Activity", "Team", "Shift"]) {
    assert.ok(names.includes(model), `${model}: ${names.join(", ")}`);
  }
});

test("the package of a target, of an App and of a composition has what a package that it depends on declares", async (t) => {
  const root = await workspace(t, "studio-owned-reach-");
  await files(root, {
    "b/package.json": packageUsing("b"),
    "b/org.ts": `${behavior}export const Organization = model({});`,
    "b/act.ts": `${behavior}import { Organization } from "./org.ts"; export const act = operation({ run() { return Organization.id; } });`,
    "a/package.json": packageUsing("a", "b"),
    "a/one.ts": `${flow}export const one = expose({});`,
    // Nothing of the package imports this file, and it is what reaches the operation of the other package.
    "a/two.ts": `${wire}import { act } from "../b/act.ts"; export const two = unit({ requirements: { act }, factory: () => 1 });`,
  });
  const has = async (pick: (id: string) => boolean) => (await holding(root, pick)).names.includes("Organization");
  assert.ok(await has((id) => isPackage(id) && id.includes("a/")), "the target of the package");
  await files(root, {
    "a/app.ts": `${wire}import { one } from "./one.ts"; runApplication(defineApplication({ inputs: [one] }));`,
  });
  assert.ok(await has(isApp), "the App");
  await files(root, {
    "a/flow.ts": `${flowWire}import { one } from "./one.ts"; export const composed = provideFlow([one]);`,
  });
  assert.ok(await has((id) => id.startsWith("static:flow:a/flow.ts:composed")), "the composition");
});

test("a package that a composition loads lazily has what it declares", async (t) => {
  const root = await workspace(t, "studio-owned-lazy-");
  await files(root, {
    "b/package.json": packageUsing("b", "c"),
    "b/b.ts": `${flow}export const endpoint = expose({});`,
    "b/spare.ts": `${flow}export const spare = expose({});`,
    "c/package.json": packageUsing("c"),
    "c/org.ts": `${behavior}export const Organization = model({});`,
    "a/package.json": packageUsing("a", "b"),
    "a/flow.ts": `${flowWire}export const lazy = provideFlow([() => import("../b/b.ts")]);`,
  });
  const { names, unused } = await holding(root, (id) => id.startsWith("static:flow:a/flow.ts:lazy"));
  assert.deepEqual(names.sort(), ["Organization", "endpoint", "spare"]);
  assert.deepEqual(unused.sort(), ["Organization", "spare"]);
});

test("a package that uses a package of the application, and one that no target has, has both, and what it requires is linked", async (t) => {
  const root = await workspace(t, "studio-owned-consumer-");
  await files(root, {
    "helper/package.json": packageUsing("helper"),
    "helper/h.ts": `${wire}export const helper = unit({ factory: () => 0 });`,
    "a/package.json": packageUsing("a"),
    "a/one.ts": `${flow}export const one = expose({});`,
    "server/package.json": packageUsing("server", "a", "helper"),
    "server/s.ts": `${wire}import { one } from "../a/one.ts"; import { helper } from "../helper/h.ts";
export const server = unit({ requirements: { one, helper }, factory: () => 1 });`,
  });
  const { names, graph, unused } = await holding(root, (id) => isPackage(id) && id.includes("a/"));
  assert.ok(names.includes("helper") && names.includes("server"), names.join(", "));
  assert.deepEqual(unused.sort(), ["helper", "server"]);
  const server = graph.definitions.find((node) => node.names.includes("server"))!;
  assert.deepEqual(server.dependencies.map((edge) => [edge.name, edge.id !== undefined]).sort(), [
    ["helper", true],
    ["one", true],
  ]);
});

test("two Apps in one package each list the other App's unit as not wired", async (t) => {
  const root = await workspace(t, "studio-owned-apps-");
  await files(root, {
    "p/package.json": packageUsing("p"),
    "p/units.ts": `${wire}export const unitA = unit({ factory: () => 1 }); export const unitB = unit({ factory: () => 2 });`,
    "p/a.ts": `${wire}import { unitA } from "./units.ts"; runApplication(defineApplication({ inputs: [unitA] }));`,
    "p/b.ts": `${wire}import { unitB } from "./units.ts"; runApplication(defineApplication({ inputs: [unitB] }));`,
  });
  const a = await holding(root, (id) => id.startsWith("static:app:p/a.ts"));
  const b = await holding(root, (id) => id.startsWith("static:app:p/b.ts"));
  assert.deepEqual([a.names, a.unused], [["unitA", "unitB"], ["unitB"]]);
  assert.deepEqual([b.names, b.unused], [["unitB", "unitA"], ["unitA"]]);
});

test("a package that depends on two applications is in neither", async (t) => {
  const root = await workspace(t, "studio-owned-e2e-");
  await files(root, {
    "app-a/package.json": packageUsing("app-a"),
    "app-a/main.ts": `${wire}export const aUnit = unit({ factory: () => 1 }); runApplication(defineApplication({ inputs: [aUnit] }));`,
    "app-b/package.json": packageUsing("app-b"),
    "app-b/main.ts": `${wire}export const bUnit = unit({ factory: () => 1 }); runApplication(defineApplication({ inputs: [bUnit] }));`,
    "e2e/package.json": packageUsing("e2e", "app-a", "app-b"),
    "e2e/a.e2e.ts": `${wire}import { aUnit } from "../app-a/main.ts"; export const probeA = unit({ requirements: { aUnit }, factory: () => 1 });`,
    "e2e/b.e2e.ts": `${wire}import { bUnit } from "../app-b/main.ts"; export const probeB = unit({ requirements: { bUnit }, factory: () => 1 });`,
  });
  for (const [prefix, own] of [
    ["static:app:app-a/", ["aUnit"]],
    ["static:app:app-b/", ["bUnit"]],
  ] as const) {
    const { names, unused } = await holding(root, (id) => id.startsWith(prefix));
    assert.deepEqual([names, unused], [own, []], prefix);
  }
});

test("two Apps both have every primitive of their shared library", async (t) => {
  const root = await workspace(t, "studio-owned-core-");
  await files(root, {
    "core/package.json": packageUsing("core"),
    "core/ops.ts": `${behavior}export const M1 = model({}); export const M2 = model({}); export const M3 = model({});
export const op1 = operation({ run() { return M1.id; } }); export const op2 = operation({ run() { return M2.id; } });
export const idle = operation({ run() { return M3.id; } });`,
    "app-a/package.json": packageUsing("app-a", "core"),
    "app-a/main.ts": `${wire}import { op1 } from "../core/ops.ts"; runApplication(defineApplication({ inputs: [op1] }));`,
    "app-b/package.json": packageUsing("app-b", "core"),
    "app-b/main.ts": `${wire}import { op2 } from "../core/ops.ts"; runApplication(defineApplication({ inputs: [op2] }));`,
  });
  const a = await holding(root, (id) => id.startsWith("static:app:app-a/"));
  const b = await holding(root, (id) => id.startsWith("static:app:app-b/"));
  for (const [app, unwired] of [
    [a, "op2"],
    [b, "op1"],
  ] as const) {
    assert.deepEqual(app.names.sort(), ["M1", "M2", "M3", "idle", "op1", "op2"]);
    assert.deepEqual(app.unused.sort(), ["idle", unwired]);
  }
});

test("a not-wired unit retains its relationship to a unit wired by another App", async (t) => {
  const root = await workspace(t, "studio-owned-through-");
  await files(root, {
    "core/package.json": packageUsing("core"),
    "core/units.ts": `${wire}export const shared = unit({ factory: () => 1 });
export const stray = unit({ requirements: { shared }, factory: () => 2 });`,
    "app-a/package.json": packageUsing("app-a", "core"),
    "app-a/main.ts": `${wire}runApplication(defineApplication({ inputs: [] }));`,
    "app-b/package.json": packageUsing("app-b", "core"),
    "app-b/main.ts": `${wire}import { shared } from "../core/units.ts"; runApplication(defineApplication({ inputs: [shared] }));`,
  });
  const a = await holding(root, (id) => id.startsWith("static:app:app-a/"));
  assert.deepEqual(a.names.sort(), ["shared", "stray"]);
  const stray = a.graph.definitions.find(({ names }) => names.includes("stray"))!;
  const shared = a.graph.definitions.find(({ names }) => names.includes("shared"))!;
  assert.deepEqual(
    stray.dependencies.map(({ id }) => id),
    [shared.id],
  );
});

test("a package that no manifest is above has the packages that its files are of, and nothing that a manifest does not give it", async (t) => {
  const root = await bareWorkspace(t, "studio-owned-bare-");
  await files(root, {
    "b/package.json": packageUsing("b"),
    "b/org.ts": `${behavior}export const Organization = model({});`,
    "a.ts": `${flow}export const one = expose({});`,
  });
  const { names } = await holding(root, (id) => isPackage(id) && id.includes(":.:"));
  assert.deepEqual(names, ["one"]);
});

test("a server can consume an application and a loose library that another target holds", async (t) => {
  const root = await workspace(t, "studio-owned-server-");
  await files(root, {
    "a/package.json": packageUsing("a"),
    "a/main.ts": `${wire}export const one = unit({ factory: () => 1 }); runApplication(defineApplication({ inputs: [one] }));`,
    "b/package.json": packageUsing("b", "lib"),
    "b/main.ts": `${wire}runApplication(defineApplication({ inputs: [] }));`,
    "lib/package.json": packageUsing("lib"),
    "lib/main.ts": `${behavior}export const State = model({});`,
    "server/package.json": packageUsing("server", "a", "lib"),
    "server/main.ts": `${wire}export const server = unit({ factory: () => 1 });`,
  });
  const a = await holding(root, (id) => id.startsWith("static:app:a/"));
  const b = await holding(root, (id) => id.startsWith("static:app:b/"));
  assert.deepEqual(a.names.sort(), ["State", "one", "server"]);
  assert.deepEqual(a.unused.sort(), ["State", "server"]);
  assert.deepEqual(b.names, ["State"]);
});

test("a manifest of a fixture that no source file of the workspace is under does not name a package of it", async (t) => {
  const root = await workspace(t, "studio-owned-fixture-");
  await files(root, {
    "prm/package.json": packageUsing("prm"),
    "prm/main.ts": `${wire}export const prmUnit = unit({ factory: () => 1 });`,
    // A package of a test, named as the real one is, that depends on prm.
    "prm/test/fixtures/lib/package.json": packageUsing("lib", "prm"),
    "prm/test/fixtures/lib/index.ts": `${wire}export const fixture = unit({ factory: () => 1 });`,
    "lib/package.json": packageUsing("lib"),
    "lib/main.ts": `${wire}export const libUnit = unit({ factory: () => 1 });`,
    "app/package.json": packageUsing("app", "lib"),
    "app/main.ts": `${wire}runApplication(defineApplication({ inputs: [] }));`,
  });
  const { names } = await holding(root, (id) => isApp(id) && id.includes("app/"));
  assert.deepEqual(names, ["libUnit"]);
});

test("a reached literal member appears once and its sibling and array neighbors are nodes of their own", async (t) => {
  const root = await workspace(t, "studio-owned-literal-");
  await files(root, {
    "main.ts": `${wire}
const make = () => unit({ factory: () => 1 });
const group = { nested: { reached: make(), hidden: make() } };
const list = [unit({ factory: () => 1 }), unit({ factory: () => 1 })];
runApplication(defineApplication({ inputs: [group.nested.reached, list[1]] }));`,
  });
  const { graph, unused } = await holding(root, isApp);
  const units = graph.definitions.filter(({ kind }) => kind === "unit");
  assert.equal(units.length, 4);
  // The two members that the factory makes are told by their calls, and the slots of a list have no identity but their place.
  assert.equal(new Set(units.flatMap(({ instance }) => instance ?? [])).size, 2);
  assert.equal(unused.length, 2);
  assert.ok(unused.some((name) => name.endsWith("hidden")));
  assert.ok(unused.some((name) => name.includes("[0]")));
});

test("a destructuring binds one array element and the other is still a node", async (t) => {
  const root = await workspace(t, "studio-owned-literal-binding-");
  await files(root, {
    "main.ts": `${wire}
const [first] = [unit({ factory: () => 1 }), unit({ factory: () => 2 })];
runApplication(defineApplication({ inputs: [first] }));`,
  });
  const { graph, unused } = await holding(root, isApp);
  assert.equal(graph.definitions.filter(({ kind }) => kind === "unit").length, 2);
  assert.equal(unused.length, 1);
  assert.ok(unused[0]?.endsWith("[1]"));
});

for (const [shape, make, bind] of [
  ["an object", "({ u: unit({ factory: () => n }), v: unit({ factory: () => n + 1 }) })", "{ u: first, v: second }"],
  ["an array", "[unit({ factory: () => n }), unit({ factory: () => n + 1 })]", "[first, second]"],
] as const) {
  test(`what a factory returns as ${shape} and a pattern takes apart is each node once, and wired when the App takes it`, async (t) => {
    const root = await workspace(t, "studio-owned-factory-binding-");
    await files(root, {
      "main.ts": `${wire}
const make = (n: number) => ${make};
const ${bind} = make(1);
runApplication(defineApplication({ inputs: [first, second] }));`,
    });
    const { graph, unused } = await holding(root, isApp);
    assert.equal(graph.definitions.filter(({ kind }) => kind === "unit").length, 2);
    assert.deepEqual(unused, []);
  });
}

test("the nodes of a literal are identified as they were before the literal was searched for them", async (t) => {
  const root = await workspace(t, "studio-owned-identity-");
  await files(root, {
    "main.ts": `${wire}
const [a, b] = [unit({ factory: () => 1 }), unit({ factory: () => 2 })];
const list = [unit({ factory: () => 3 }), unit({ factory: () => 4 })];
const group = { c: unit({ factory: () => 5 }) };
runApplication(defineApplication({ inputs: [a, b, list[0], group.c] }));`,
  });
  const { graph } = await holding(root, isApp);
  const declarations = (name: string) =>
    graph.definitions.find((node) => node.names.includes(name))?.location?.declaration;
  assert.equal(declarations("a"), JSON.stringify(["[]", "[0]", "a"]));
  assert.equal(declarations("b"), JSON.stringify(["[]", "[1]", "b"]));
  assert.equal(declarations("c"), JSON.stringify(["[]", "group", "c"]));
  // A slot of a list has no declaration of its own, whether the App reaches it or not.
  const slots = graph.definitions.filter(({ names }) => names.every((name) => name === "" || name.startsWith("list")));
  assert.equal(slots.length, 2);
  assert.ok(slots.every(({ location }) => location?.declaration === undefined));
});

test("a target's ID is the only record of whether it is a container", async (t) => {
  const root = await workspace(t, "studio-target-class-");
  await files(root, {
    "main.ts": `${wire}runApplication(defineApplication({ inputs: [] }));`,
  });
  const targets = await staticTargets(root);
  assert.equal(targets.length, 1);
  assert.ok(isApp(targets[0]!.application.id));
  assert.ok(!("container" in targets[0]!));
});

test("primitives a factory makes together and a constant destructures show only when reached", async (t) => {
  for (const [label, body, inputs, expectedUnits] of [
    [
      "nested object",
      `const dep = unit({ factory: () => 0 });
const make = (d: typeof dep) => ({ group: { u: unit({ requirements: { d }, factory: () => 1 }), v: unit({ factory: () => 2 }) } });
const { group } = make(dep);`,
      "group.u, dep",
      2,
    ],
    [
      "nested array",
      `const dep = unit({ factory: () => 0 });
const make = (d: typeof dep) => [[unit({ requirements: { d }, factory: () => 1 }), unit({ factory: () => 2 })]] as const;
const [[u]] = make(dep);`,
      "u, dep",
      2,
    ],
    [
      "called twice",
      `const dep1 = unit({ factory: () => 0 });
const dep2 = unit({ factory: () => 1 });
const make = (d: typeof dep1) => ({ group: { u: unit({ requirements: { d }, factory: () => 1 }), v: unit({ factory: () => 2 }) } });
const { group: g1 } = make(dep1);
const { group: g2 } = make(dep2);`,
      "g1.u, dep1, g2.u, dep2",
      4,
    ],
  ] as const) {
    await t.test(label, async (subtest) => {
      const root = await workspace(subtest, "studio-destructured-exception-");
      await files(root, {
        "main.ts": `${wire}\n${body}\nrunApplication(defineApplication({ inputs: [${inputs}] }));\n`,
      });
      const { graph, unused } = await holding(root, isApp);
      const units = graph.definitions.filter(({ kind }) => kind === "unit");
      assert.equal(
        units.length,
        expectedUnits,
        JSON.stringify(units.map(({ names, instance }) => ({ names, instance }))),
      );
      assert.deepEqual(unused, []);
      assert.deepEqual(graph.problems, []);
    });
  }

  await t.test("a package whose Flow roots are destructured exports keeps its target", async (subtest) => {
    const root = await workspace(subtest, "studio-destructured-flow-target-");
    await files(root, {
      "ports.ts": `${flow}
const make = () => ({ first: expose({}), second: expose({}) });
export const { first, second } = make();`,
    });
    const targets = await staticTargets(root);
    assert.equal(targets.length, 1);
    assert.equal(targets[0]!.application.id, "static:package:package.json:module");
    assert.deepEqual(
      targets[0]!.graph.definitions
        .filter(({ kind }) => kind === "expose")
        .flatMap(({ names }) => names)
        .sort(),
      ["first", "second"],
    );
  });

  await t.test(
    "primitives in literals and a single-primitive factory constant still show when unreached",
    async (subtest) => {
      const root = await workspace(subtest, "studio-single-factory-literal-");
      await files(root, {
        "main.ts": `${wire}
const makeSingle = (n: number) => unit({ factory: () => n });
const alone = makeSingle(1);
const group = { inObject: unit({ factory: () => 2 }) };
const list = [unit({ factory: () => 3 })];
runApplication(defineApplication({ inputs: [] }));`,
      });
      const { graph, unused } = await holding(root, isApp);
      assert.equal(graph.definitions.filter(({ kind }) => kind === "unit").length, 3);
      assert.equal(unused.length, 3);
      assert.ok(unused.includes("alone"));
      assert.ok(unused.includes("inObject"));
      assert.ok(unused.some((name) => name.includes("[0]")));
    },
  );
});
