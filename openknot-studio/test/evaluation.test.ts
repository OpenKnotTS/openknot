import { nodeName, type Graph } from "../src/graph.ts";
import { texts } from "../src/texts/index.ts";
import { files, run, tsc } from "./fixtures/discovery.ts";
import { staticTargets, temporaryWorkspace } from "./fixtures/workspace.ts";
import assert from "node:assert/strict";
import { join } from "node:path";
import test, { type TestContext } from "node:test";

const head = `import { composeModule, config, defineApplication, override, plug, providePlugs, resource, runApplication, unit } from "@openknot-ts/wire";
import { command, expose, writer } from "@openknot-ts/flow";
import { actorResolver, provideFlow } from "@openknot-ts/flow/wire";
import { error, failure, model, operation, standalone } from "@openknot-ts/behavior";
import { provideBehavior } from "@openknot-ts/behavior/wire";
const handler = command()({ run() { return 1; } });
const one = expose({ handler }), two = expose({ handler }), three = expose({ handler });
const make = operation()({ run() { return 1; } }), other = operation()({ run() { return 1; } });
const resolver = actorResolver({ resolve: (token: string) => ({ token }) as any });
const failed = error("Failed");
const Order = model<{ id: string }>()({ mutations: { create: () => ({ id: "1" }) } });
declare function go(): boolean;
`;
const starting = (options: string, before = "", overrides = "") =>
  `${before}\nrunApplication(defineApplication(${options})${overrides && `, { overrides: [${overrides}] }`});`;

type Case = {
  source: string;
  inputs?: string[];
  providers?: string[];
  /** The parts of the problems that the graph tells, one for each. */
  problems?: string[];
  check?: (graph: Graph) => void;
};

/** Describes the application of each case, which are the files of one workspace, and compares it with what the case says. */
const cases = async (t: TestContext, listed: Record<string, Case>) => {
  const root = await temporaryWorkspace(t, "studio-evaluation-");
  const entries = Object.entries(listed);
  await files(
    root,
    Object.fromEntries(entries.map(([, { source }], index) => [`case${index}.ts`, `${head}${source}`])),
  );
  const targets = await staticTargets(root);
  for (const [index, [name, { inputs = ["one"], providers, problems = [], check }]] of entries.entries()) {
    await t.test(name, () => {
      const app = targets.find(({ application: { kind, file } }) => kind === "app" && file === `case${index}.ts`);
      assert.ok(app, targets.map(({ application }) => application.id).join(", "));
      const { graph } = app;
      const named = (id: number) => nodeName(graph.definitions.find((node) => node.id === id)!);
      assert.deepEqual((graph.inputs ?? []).map(named), inputs, JSON.stringify(graph.problems));
      if (providers) {
        assert.deepEqual(
          graph.composition?.find(({ name }) => name === "providers")?.entries.map(({ name }) => name) ?? [],
          providers,
        );
      }
      assert.equal(graph.problems.length, problems.length, JSON.stringify(graph.problems));
      for (const problem of problems) {
        assert.ok(
          graph.problems.some(({ message }) => message.includes(problem)),
          `${problem}: ${JSON.stringify(graph.problems)}`,
        );
      }
      check?.(graph);
    });
  }
};
const found = (graph: Graph, name: string) => {
  const node = graph.definitions.find((node) => nodeName(node) === name);
  assert.ok(node, `${name}: ${graph.definitions.map(nodeName).join(", ")}`);
  return node;
};
const section = (graph: Graph, node: string, name: string) =>
  found(graph, node)
    .sections?.find((section) => section.name === name)
    ?.entries.map((entry) => entry.name);

test("what a function that composes a module accepts is what Wire accepts, by the kind of the definition", async (t) => {
  await cases(t, {
    "an actor resolver is a unit that a Flow provides": {
      source: starting("{ modules: [provideFlow([one, resolver])] }"),
      providers: ["resolver"],
    },
    "an actor resolver is a unit that plugs are provided with": {
      source: starting("{ inputs: [one], modules: [providePlugs([resolver])] }"),
      providers: ["resolver"],
    },
    "an error is no source of a Flow": {
      source: starting("{ modules: [provideFlow([one, failed])] }"),
      inputs: [],
      problems: [texts.analysis.notAccepted("provideFlow", "error", "failed")],
    },
    "an error is no member of a source of a Flow": {
      source: starting("{ modules: [provideFlow([{ one, failed }])] }"),
      inputs: [],
      problems: [texts.analysis.invalidExport("provideFlow", "failed")],
    },
    "a model is no member of a source of a Behavior": {
      source: starting("{ inputs: [one], modules: [provideBehavior([{ make, Order }])] }"),
      providers: [],
      problems: [texts.analysis.invalidExport("provideBehavior", "Order")],
    },
    "an exposure is no source of a Behavior": {
      source: starting("{ inputs: [one], modules: [provideBehavior([one])] }"),
      problems: [texts.analysis.notAccepted("provideBehavior", "expose", "one")],
    },
    "a command is no source of plugs": {
      source: starting("{ inputs: [one], modules: [providePlugs([handler])] }"),
      problems: [texts.analysis.notAccepted("providePlugs", "command", "handler")],
    },
    "an object with a kind that Wire does not know is no source": {
      source: starting("{ inputs: [one], modules: [providePlugs([{ kind: 'other' } as any])] }"),
      problems: ["providePlugs does not accept other"],
    },
    "the operations of a composition are selected as those of a list are": {
      source: starting(
        "{ inputs: [one], modules: [provideBehavior([operation.compose({ make, other })]).includeOnly([make])] }",
      ),
      providers: ["make"],
    },
    "the operations of a namespace are selected as those of a list are": {
      source: starting("{ inputs: [one], modules: [provideBehavior([{ make, other }]).includeOnly([make])] }"),
      providers: ["make"],
    },
  });
});

test("every reader of an expression follows it to its value in the same way", async (t) => {
  const svc = "const svc = unit({ factory: () => 1 });";
  await cases(t, {
    "the sources of a Flow that a pattern binds": {
      source: starting("{ modules: [provideFlow(sources)] }", "const { sources } = { sources: [one] as const };"),
    },
    "the sources of a Flow that are a member": {
      source: starting("{ modules: [provideFlow(kit.sources)] }", "const kit = { sources: [one] as const };"),
    },
    "sources that are not known": {
      source: starting("{ modules: [provideFlow(sources)] }", "declare const sources: any;"),
      inputs: [],
      problems: ["(sources)"],
    },
    "what a module leaves out that a pattern binds": {
      source: starting(
        "{ modules: [provideFlow([one, two]).exclude(hidden)] }",
        "const { hidden } = { hidden: [two] as const };",
      ),
    },
    "an order of resources that a pattern binds": {
      source: starting(
        "{ inputs: [one], resourceOrder: order }",
        "const db = resource({ initialize: () => 1 }); const { order } = { order: [db] };",
      ),
      check: (graph) =>
        assert.deepEqual(graph.composition?.find(({ name }) => name === "resourceOrder")?.entries, [
          { name: "db", id: found(graph, "db").id },
        ]),
    },
    "modules that a pattern binds": {
      source: starting("{ inputs: [one], modules: list }", `${svc} const { list } = { list: [svc] };`),
      providers: ["svc"],
    },
    "the providers of a module that a pattern binds": {
      source: starting(
        "{ inputs: [one], modules: [composeModule({ providers: list })] }",
        `${svc} const { list } = { list: [{ svc }] };`,
      ),
      providers: ["svc"],
    },
    "a tag that a pattern binds": {
      source: starting("{ inputs: [expose({ tag: called, handler })] }", 'const { called } = { called: "tagged" };'),
      inputs: ["tagged"],
    },
    "a unit that a pattern takes of what a factory returns is called as the pattern calls it": {
      source: starting(
        "{ inputs: [one], modules: [first] }",
        "const build = () => ({ part: unit({ factory: () => 1 }) }); const { part: first } = build();",
      ),
      providers: ["first"],
    },
    "a model that a factory makes": {
      source: starting(
        "{ inputs: [one], modules: [provideBehavior([create])] }",
        'const build = () => model<{ id: string }>()({ mutations: { add: () => ({ id: "1" }) } }); const Made = build(); const create = operation()({ run() { return Made.add(); } });',
      ),
      check: (graph) => assert.deepEqual(section(graph, "create", "models"), ["Made"]),
    },
    "a model that a pattern binds": {
      source: starting(
        "{ inputs: [one], modules: [provideBehavior([create])] }",
        "const { Bound } = { Bound: Order }; const create = operation()({ run() { return Bound.create(); } });",
      ),
      check: (graph) => assert.deepEqual(section(graph, "create", "models"), ["Order"]),
    },
  });
});

test("a parameter is what the call gives it, and is not known where the call does not say", async (t) => {
  await cases(t, {
    "a call inside a call of the same function": {
      source: starting("{ inputs: [same(same(one))] }", "const same = (port: any) => port;"),
    },
    "a rest": {
      source: starting("{ inputs: all(one, two) }", "const all = (...ports: any[]) => ports;"),
      inputs: [],
      problems: ["(ports)"],
    },
    "a parameter after a spread": {
      source: starting(
        "{ inputs: [second(...both, three)] }",
        "const both = [one, two] as const; const second = (first: any, port: any, last?: any) => port;",
      ),
      inputs: [],
      problems: ["(port)"],
    },
  });
});

test("a standalone operation that requires itself is told, and is walked once", async (t) => {
  await cases(t, {
    "a standalone operation that requires itself": {
      source: starting(
        "{ inputs: [expose({ tag: 'whole', handler: command()({ requirements: { again }, run() { return 1; } }) })] }",
        "const whole: any = operation()({ requirements: { get again() { return again; } }, run() { return 1; } } as any); const again: any = standalone(whole);",
      ),
      inputs: ["whole"],
      problems: ["(standalone(whole))"],
    },
  });
});

test("a key of a member is read by its value", async (t) => {
  await cases(t, {
    "a constant that names a constant": {
      source: starting(
        "{ inputs: [ports[key]] }",
        'const name = "a"; const key = name; const ports = { a: one, name: two };',
      ),
    },
    "a constant, a template and an index before another member": {
      source: starting(
        "{ inputs: [groups[K].a, groups[`y`].a, list[0].a] }",
        'const K = "x"; const groups = { x: { a: one }, y: { a: two } }; const list = [{ a: three }];',
      ),
      inputs: ["one", "two", "three"],
    },
    "what a local function returns": {
      source: starting("{ inputs: [ports[key()]] }", 'const key = () => "a"; const ports = { a: one, b: two };'),
    },
    "a key that is not known": {
      source: starting("{ inputs: [ports[key]] }", "declare const key: string; const ports: any = { a: one, b: two };"),
      inputs: [],
      problems: ["(ports[key])"],
    },
  });
});

test("whether an object changes is one question, whoever asks it", async (t) => {
  await cases(t, {
    "an assignment of members before a parameter takes the object apart": {
      source: starting(
        "{ inputs: [build()] }",
        "const kit = { a: one }; Object.assign(kit, { a: two }); const pick = ({ a }: any) => a; const build = () => pick(kit);",
      ),
      inputs: [],
      problems: ["(a)"],
    },
    "a write through a pattern inside a pattern": {
      source: starting(
        "{ inputs: [base.x.a.b] }",
        "const base = { x: { a: { b: one } } }; const { x: { a } } = base; a.b = two;",
      ),
      inputs: [],
      problems: ["(base.x.a.b)"],
    },
    "a write to another member of what an alias names": {
      source: starting("{ inputs: [alias.a] }", "const base = { a: one, b: two }; base.b = three; const alias = base;"),
    },
    "a write to what an override gives": {
      source: starting(
        "{ inputs: [one], modules: [value] }",
        "const value = config({ load: () => ({ a: 0 }) }); const given = { a: 1 }; given.a = 2;",
        "override(value, given)",
      ),
      problems: ["(given)"],
    },
    "a list that a function fills before a loop starts the application for each": {
      source: `const names: string[] = []; function fill(list: string[]) { list.push("a"); } fill(names);
for (const name of names) { runApplication(defineApplication({ inputs: [one] })); }`,
      problems: [texts.analysis.controlFlow],
    },
  });
});

test("a constant has one value for every reader", async (t) => {
  await cases(t, {
    "a member that is false": {
      source: starting("{ modules: [provideFlow([one]).when(flags.off)] }", "const flags = { off: false } as const;"),
      inputs: [],
    },
    "a negation": { source: starting("{ modules: [provideFlow([one]).when(!false)] }") },
    "an undefined member, which a default stands for": {
      source: starting(
        "{ inputs: [pick(kit.port)] }",
        "const kit = { port: undefined }; const pick = (port: any = one) => port;",
      ),
    },
    "a negative number that an override gives": {
      source: starting(
        "{ inputs: [one], modules: [value] }",
        "const value = config({ load: () => 1 });",
        "override(value, -1)",
      ),
      check: (graph) => assert.equal(found(graph, "value").overrideValue, "-1"),
    },
    "the type of an error": {
      source: starting(
        "{ inputs: [one], modules: [provideBehavior([create])] }",
        'const type = "Refused"; const Refused = error(type); const create = operation()({ run() { return failure(Refused()); } });',
      ),
      check: (graph) => {
        assert.deepEqual(section(graph, "create", "errors"), ["Refused"]);
        assert.equal(found(graph, "Refused").sections?.[0]?.entries[0]?.value, "Refused");
      },
    },
  });
});

test("the run of an operation is read the same way inline, by its name and as a shorthand", async (t) => {
  const run = "() => { Order.create(); return failure(failed()); }";
  const compose = "{ inputs: [one], modules: [provideBehavior([create])] }";
  const check = (graph: Graph) => {
    assert.deepEqual(section(graph, "create", "models"), ["Order"]);
    assert.deepEqual(section(graph, "create", "errors"), ["failed"]);
  };
  await cases(t, {
    inline: { source: starting(compose, `const create = operation()({ run: ${run} });`), check },
    "by its name": {
      source: starting(compose, `const act = ${run}; const create = operation()({ run: act });`),
      check,
    },
    shorthand: { source: starting(compose, `const run = ${run}; const create = operation()({ run });`), check },
  });
});

test("a start is found through the statements and the functions that lead to it", async (t) => {
  const app = "const app = defineApplication({ inputs: [one] });";
  const { controlFlow, wrapperControlFlow } = texts.analysis;
  await cases(t, {
    "a wrapper that tests its argument": {
      source: `${app} function boot(run: any, a: any) { if (!run) { throw new Error("x"); } run(a); } boot(runApplication, app);`,
      problems: [wrapperControlFlow],
    },
    "a helper that a pattern binds": {
      source: `${app} const helpers = { start: (a: any) => runApplication(a) }; const { start } = helpers; start(app);`,
    },
    "a while": { source: `${app} while (go()) { runApplication(app); }`, problems: [controlFlow] },
    "a do": { source: `${app} do { runApplication(app); } while (go());`, problems: [controlFlow] },
    "a do that runs once": { source: `${app} do { runApplication(app); } while (false);` },
    "a for of the keys": {
      source: `${app} for (const key in process.env) { runApplication(app); }`,
      problems: [controlFlow],
    },
    "a while in a function": {
      source: `${app} function main() { while (go()) { runApplication(app); } } main();`,
      problems: [wrapperControlFlow],
    },
    "a statement with a label": { source: `${app} start: { runApplication(app); }` },
    "what follows a statement that a jump ends": { source: `${app} skip: { break skip; } runApplication(app);` },
    "what follows a loop that a jump ends": {
      source: `${app} loop: while (true) { while (true) { if (go()) break loop; } } runApplication(app);`,
    },
    "what a jump to a label may pass over": {
      source: `${app} start: { if (go()) break start; runApplication(app); }`,
      problems: [controlFlow],
    },
    "what a jump out of an inner loop may pass over": {
      source: `${app} start: { for (const name of [1]) { if (go()) break start; } runApplication(app); }`,
      problems: [controlFlow],
    },
    "what a break of a switch may pass over": {
      source: `${app} switch (1 as number) { case 1: if (go()) break; runApplication(app); }`,
      problems: [controlFlow],
    },
    "what a continue may pass over": {
      source: `${app} do { if (go()) continue; runApplication(app); } while (false);`,
      problems: [controlFlow],
    },
    "what an error that is caught may pass over": {
      source: `${app} try { if (go()) throw new Error("x"); runApplication(app); } catch {}`,
      problems: [controlFlow],
    },
    "what an error that ends the program may pass over": {
      source: `${app} if (go()) throw new Error("x"); runApplication(app);`,
    },
    "a parameter that is another one where a jump leaves": {
      source: `${app} const second = defineApplication({ inputs: [two] });
function boot(a: any) { start: { if (go()) { a = second; break start; } } runApplication(a); } boot(app);`,
      inputs: [],
      problems: [wrapperControlFlow, "(a)"],
    },
  });
});

test("a start that no run of its module reaches is none", async (t) => {
  const root = await temporaryWorkspace(t, "studio-unreached-");
  const unreached = [
    "start: { break start; runApplication(app); }",
    "start: { do { break start; } while (false); runApplication(app); }",
    "turn: do { do { continue turn; } while (false); runApplication(app); } while (false);",
    "while (true) { while (true) { go(); break; } } runApplication(app);",
    "function main() { do { return; } while (go()); runApplication(app); } main();",
  ];
  await files(
    root,
    Object.fromEntries(
      unreached.map((source, at) => [
        `case${at}.ts`,
        `${head}const app = defineApplication({ inputs: [one] }); ${source}`,
      ]),
    ),
  );
  const starts = (await staticTargets(root)).filter(({ application }) => application.kind === "app");
  assert.deepEqual(
    starts.map(({ application }) => unreached[Number(/\d/.exec(application.file))]),
    [],
  );
});

test("a node is called by its name wherever an entry says it, whatever an import calls it", async (t) => {
  const root = await temporaryWorkspace(t, "studio-entry-names-");
  await files(root, {
    "order.ts": `import { model } from "@openknot-ts/behavior"; export const Order = model<{ id: string }>()({ mutations: { create: () => ({ id: "1" }) } });`,
    "app.ts": `${head.replace("const Order", "const Unread")}import { Order as Renamed } from "./order.ts";
const save = writer(Renamed); const create = operation()({ run() { return Renamed.create(); } });
runApplication(defineApplication({ inputs: [expose({ handler: command()({ requirements: { save, create }, run() { return 1; } }) })] }));`,
  });
  const app = (await staticTargets(root)).find(({ application }) => application.kind === "app")!;
  assert.deepEqual(section(app.graph, "save", "model"), ["Order"]);
  assert.deepEqual(section(app.graph, "create", "models"), ["Order"]);
});

test("the output of a build without source maps is not taken for a source that a configuration would emit there", async (t) => {
  const root = await temporaryWorkspace(t, "studio-built-");
  const ports = (tag: string) =>
    `import { command, expose } from "@openknot-ts/flow";\nexport const lone = expose({ tag: "${tag}", handler: command()({ run() { return 1; } }) });\n`;
  const config = (rootDir: string) =>
    JSON.stringify({
      compilerOptions: { module: "nodenext", target: "esnext", declaration: true, outDir: "dist", rootDir, types: [] },
      include: [rootDir],
      exclude: ["dist"],
    });
  await files(root, {
    "lib/package.json": JSON.stringify({
      name: "lib",
      type: "module",
      dependencies: { "@openknot-ts/flow": "*" },
    }),
    // The editor reads one configuration, and the package is built by another: each writes `dist/ports.js`, from another source.
    "lib/tsconfig.json": config("."),
    "lib/tsconfig.build.json": config("src"),
    "lib/ports.ts": ports("example"),
    "lib/src/ports.ts": ports("built"),
    "app/app.ts": `import { lone } from "../lib/dist/ports.js"; import { defineApplication, runApplication } from "@openknot-ts/wire";
runApplication(defineApplication({ inputs: [lone] }));`,
  });
  await run(process.execPath, [tsc, "--noCheck", "-p", join(root, "lib/tsconfig.build.json")]);
  const { graph } = (await staticTargets(root)).find(({ application }) => application.kind === "app")!;
  assert.deepEqual(graph.inputs, []);
  assert.equal(graph.problems.length, 1);
});

test("a test defines no target, by its name or by its folder", async (t) => {
  const root = await temporaryWorkspace(t, "studio-test-files-");
  const ports = `import { command, expose } from "@openknot-ts/flow"; export const lone = expose({ handler: command()({ run() { return 1; } }) });`;
  await files(root, {
    "src/a.test.ts": ports,
    "src/__tests__/a.ts": ports,
    "src/test/a.ts": ports,
    "src/index.ts": "",
  });
  assert.deepEqual(await staticTargets(root), []);
});
