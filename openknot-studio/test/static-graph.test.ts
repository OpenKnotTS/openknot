import { compositionGroups, nodeName, shownName } from "../src/graph.ts";
import type { Graph } from "../src/graph.ts";
import { nodeIdentity } from "../src/identity.ts";
import { graphProblem } from "../src/plan-analysis.ts";
import { readGeneratedModule } from "../src/source-map.ts";
import { sourceFiles } from "../src/static-graph.ts";
import { targetIndex } from "../src/target-index.ts";
import { texts } from "../src/texts/index.ts";
import { flowGraph, applicationGraph } from "./fixtures/containers.ts";
import { files, pick, workspace } from "./fixtures/discovery.ts";
import { assertUnconnected, connected, declared, sameNode, unusedNames } from "./fixtures/graph.ts";
import {
  commonJsApi,
  commonJsExportTypes,
  connectStudioIn,
  declarationOf,
  moduleManifest,
  packageManifest,
  staticTargets,
  temporaryWorkspace,
} from "./fixtures/workspace.ts";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, symlink, utimes, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { basename, join, relative } from "node:path";
import { test } from "node:test";
import type { TestContext } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const exposureFixture = `import { expose, query } from "@openknot-ts/flow";
import { provideFlow } from "@openknot-ts/flow/wire";
import { defineApplication, requiredBy, runApplication } from "@openknot-ts/wire";
const handler = query()({ run: () => 1 });\n`;

for (const [scenario, source, uncertainSource, unresolved] of [
  [
    "named Flow namespace",
    "const endpoint = expose({ handler }); const ports = { endpoint }; runApplication(defineApplication({ modules: [provideFlow([ports])] }));",
    "const ports = { endpoint: expose({ handler }) }; declare const replacement: typeof ports.endpoint; ports.endpoint = replacement; runApplication(defineApplication({ modules: [provideFlow([ports])] }));",
    "ports",
  ],
  [
    "array binding",
    "const pair = [null, expose({ handler })] as const; const [, endpoint] = pair; runApplication(defineApplication({ inputs: [endpoint] }));",
    "declare const prefix: readonly unknown[]; const pair = [...prefix, expose({ handler })] as const; const [, endpoint] = pair; runApplication(defineApplication({ inputs: [endpoint] }));",
    "endpoint",
  ],
  [
    "requiredBy tuple spread",
    "const endpoint = expose({ handler }); const modules = [provideFlow([endpoint])] as const; runApplication(defineApplication({ modules: requiredBy(...modules) }));",
    "declare const modules: readonly ReturnType<typeof provideFlow>[]; runApplication(defineApplication({ modules: requiredBy(...modules) }));",
    "modules",
  ],
] as const) {
  test(`remaining review: ${scenario} activates the exposure`, async (t) => {
    const root = await temporaryWorkspace(t, "studio-review-app-input-");
    const file = join(root, "main.ts");
    await writeFile(file, exposureFixture + source);
    // Run the same fixture through Wire's description, without starting the application.
    await mkdir(join(root, "test"));
    const runtime = join(root, "test/runtime.mts");
    await writeFile(
      runtime,
      (exposureFixture + source)
        .replace("requiredBy, runApplication", "requiredBy, describeApplication")
        .replace("runApplication(", "const description = await describeApplication(") +
        '\nconsole.log(JSON.stringify(description.definitions.filter((node) => node.roles.includes("root")).map((node) => node.kind)));',
    );
    const roots = JSON.parse(execFileSync(process.execPath, [runtime], { encoding: "utf8" }));
    assert.deepEqual(roots, ["expose"]);
    const { structuredContent } = await applicationGraph(root);
    assert.ok("descriptionGraph" in structuredContent);
    const graph = (await flowGraph(root)).containers?.[0]?.graph;
    assert.ok(graph);
    assert.deepEqual(
      graph.inputs?.map((id) => graph.definitions.find((node) => node.id === id)?.kind),
      roots,
    );
    await writeFile(file, exposureFixture + uncertainSource);
    const uncertainTarget = (await staticTargets(root)).find((target) =>
      target.application.id.startsWith("static:app:"),
    );
    assert.ok(uncertainTarget);
    const uncertain = uncertainTarget.graph;
    assert.deepEqual(uncertain.inputs, []);
    assert.ok(uncertain.problems.some(({ message }) => message.endsWith(`(${unresolved})`)));
  });
}

test("remaining review: a compiled BindingElement links Send to the original declaration", async (t) => {
  const root = await temporaryWorkspace(t, "studio-review-binding-map-");
  await writeFile(join(root, "package.json"), moduleManifest);
  const file = join(root, "ports.ts");
  await writeFile(
    file,
    `import { expose, query } from "@openknot-ts/flow";
const handler = query()({ run: () => 1 });
export const {
  endpoint,
} = { endpoint: expose({ handler }) };`,
  );
  execFileSync(
    process.execPath,
    [
      fileURLToPath(new URL("../node_modules/typescript/bin/tsc", import.meta.url)),
      "--ignoreConfig",
      "--module",
      "NodeNext",
      "--declaration",
      "--declarationMap",
      "--noCheck",
      "--outDir",
      join(root, "dist"),
      file,
    ],
    { cwd: root },
  );
  await writeFile(
    join(root, "main.ts"),
    `import { endpoint } from "./dist/ports.js";
import { defineApplication, runApplication } from "@openknot-ts/wire";
runApplication(defineApplication({ inputs: [endpoint] }));`,
  );
  const { structuredContent } = await applicationGraph(root);
  assert.ok("descriptionGraph" in structuredContent);
  const graph = (await flowGraph(root)).containers?.[0]?.graph;
  assert.ok(graph);
  const exposure = graph.definitions.find((node) => graph.inputs?.includes(node.id));
  assert.equal(exposure?.kind, "expose");
  assert.equal(exposure.location?.file, file);
  assert.equal(exposure.location?.line, 4);
  assert.equal(exposure.location.uri, pathToFileURL(file).href + "#L4");
});

test("remaining review: a shorthand Flow member stays in its explicit composition", async (t) => {
  const root = await temporaryWorkspace(t, "studio-review-flow-member-");
  await writeFile(
    join(root, "main.ts"),
    exposureFixture +
      `
export const one = expose({ handler });
export const two = expose({ handler });
export const selected = provideFlow([{ one }]);`,
  );
  const targets = await staticTargets(root);
  // The composition is the Flow of the package: the exposure that it does not name is a node of it, and is not wired.
  assert.deepEqual(
    targets.map(({ application }) => declarationOf(application)),
    ["selected"],
  );
  const { graph } = targets[0]!;
  assert.deepEqual(
    graph.definitions.filter((node) => node.kind === "expose").flatMap((node) => node.names),
    ["one", "two"],
  );
  assert.deepEqual(unusedNames(graph), ["two"]);
  assertUnconnected(graph, "two");
});

test("tuple exports and aliases share their original Flow composition in the picker", async (t) => {
  const root = await temporaryWorkspace(t, "studio-tuple-flow-picker-");
  await writeFile(
    join(root, "ports.ts"),
    `import { expose } from "@openknot-ts/flow";
export const [[a]] = [[expose({ run: () => 1 })]] as const;`,
  );
  const entry = join(root, "composed.ts");
  const composition = `import * as ports from "./ports.ts";
import { provideFlow } from "@openknot-ts/flow/wire";
import { expose } from "@openknot-ts/flow";
export const composed = provideFlow([ports]);
const registry = { composed };
export const alias = registry.composed;
export const direct = composed;
export const distinct = provideFlow([expose({ run: () => 2 })]);`;
  await writeFile(entry, composition);
  await writeFile(
    join(root, "independent.ts"),
    `import { expose } from "@openknot-ts/flow";
export const independent = expose({ run: () => 3 });`,
  );
  const described = execFileSync(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      `import { alias, composed, distinct } from "./composed.ts";
import { defineApplication, describeApplication } from "@openknot-ts/wire";
const graph = await describeApplication(defineApplication({ modules: [alias] }));
console.log(JSON.stringify({ same: alias === composed, distinct: distinct !== composed,
  roots: graph.definitions.filter((node) => node.roles.includes("root")).map((node) => node.kind) }));`,
    ],
    { cwd: root, encoding: "utf8" },
  );
  assert.deepEqual(JSON.parse(described), { same: true, distinct: true, roots: ["expose"] });
  // An alias is the composition that it names, exported or not, and so is a tuple member of it. The exposure that is declared in
  // no composition is a node of the Flow of its package, which the compositions are, and is not wired.
  const targets = await staticTargets(root);
  assert.deepEqual(
    targets.map(({ application }) => declarationOf(application)),
    ["composed", "distinct"],
  );
  assert.deepEqual(targets[0]!.graph.definitions.filter((node) => node.kind === "expose").map(nodeName), [
    "a",
    "independent",
  ]);
  assertUnconnected(targets[0]!.graph, "independent");
  assert.deepEqual(unusedNames(targets[0]!.graph), ["independent"]);
  await writeFile(
    entry,
    composition.replace("export const composed", "const composed").replace("export const direct", "const direct"),
  );
  // The composition is the same target whether or not it is exported.
  const aliasOnly = await staticTargets(root);
  assert.deepEqual(
    aliasOnly.map(({ application }) => declarationOf(application)),
    ["composed", "distinct"],
  );
});

test("a compiled tuple export maps through the emitted JavaScript pattern", async (t) => {
  const root = await temporaryWorkspace(t, "studio-tuple-export-map-");
  await writeFile(join(root, "package.json"), moduleManifest);
  const file = join(root, "ports.ts");
  await writeFile(
    file,
    `import { expose } from "@openknot-ts/flow";
export const [[
  a,
]] = [[expose({ run: () => 1 })]] as const;`,
  );
  const outDir = join(root, "dist");
  execFileSync(
    process.execPath,
    [
      fileURLToPath(new URL("../node_modules/typescript/bin/tsc", import.meta.url)),
      "--ignoreConfig",
      "--module",
      "NodeNext",
      "--target",
      "ES2024",
      "--declaration",
      "--declarationMap",
      "false",
      "--sourceMap",
      "--noCheck",
      "--outDir",
      outDir,
      file,
    ],
    { cwd: root },
  );
  assert.match(await readFile(join(outDir, "ports.js"), "utf8"), /export const \[\[\s*a/);
  assert.match(await readFile(join(outDir, "ports.d.ts"), "utf8"), /declare const a:/);
  assert.equal(existsSync(join(outDir, "ports.d.ts.map")), false);
  await writeFile(
    join(root, "main.ts"),
    `import { a } from "./dist/ports.js";
import { defineApplication, runApplication } from "@openknot-ts/wire";
runApplication(defineApplication({ inputs: [a] }));`,
  );
  const { structuredContent } = await applicationGraph(root);
  assert.ok("descriptionGraph" in structuredContent);
  const graph = (await flowGraph(root)).containers?.[0]?.graph;
  assert.ok(graph);
  const exposure = graph.definitions.find((node) => graph.inputs?.includes(node.id));
  assert.equal(exposure?.kind, "expose");
  assert.equal(exposure.location?.file, file);
  assert.equal(exposure.location?.line, 3);
  assert.equal(exposure.location.uri, `${pathToFileURL(file)}#L3`);
});

test("compiled CommonJS tuple inputs follow the source map and loader namespace", async (t) => {
  const root = await temporaryWorkspace(t, "studio-commonjs-tuple-map-");
  const file = join(root, "ports.cts");
  const flow = fileURLToPath(new URL("../../openknot-flow/dist/index.js", import.meta.url));
  await writeFile(
    file,
    `import { expose } from ${JSON.stringify(flow)};
export const [[
  endpoint,
]] = [[expose({ run: () => 1 })]] as const;`,
  );
  const outDir = join(root, "dist");
  execFileSync(
    process.execPath,
    [
      fileURLToPath(new URL("../node_modules/typescript/bin/tsc", import.meta.url)),
      "--ignoreConfig",
      "--module",
      "NodeNext",
      "--target",
      "ES2024",
      "--declaration",
      "--declarationMap",
      "false",
      "--sourceMap",
      "--noCheck",
      "--outDir",
      outDir,
      file,
    ],
    { cwd: root },
  );
  const compiled = join(outDir, "ports.cjs");
  assert.match(await readFile(compiled, "utf8"), /\[\[exports\.endpoint\]\] =/);
  assert.equal(existsSync(join(outDir, "ports.d.cts.map")), false);

  const header = 'import { defineApplication, describeApplication, runApplication } from "@openknot-ts/wire";\n';
  const named =
    'import { endpoint } from "./dist/ports.cjs";\nconst app = defineApplication({ inputs: [endpoint] });\n';
  const loader =
    'import { provideFlow } from "@openknot-ts/flow/wire";\nconst app = defineApplication({ modules: [provideFlow([() => import("./dist/ports.cjs")])] });\n';
  const main = join(root, "main.mts");
  const describe = (source: string, expression: string) => {
    const code = header + source.replace("./dist/ports.cjs", "./ports.cjs") + expression;
    return execFileSync(process.execPath, ["--input-type=module", "-e", code], { cwd: outDir, encoding: "utf8" });
  };
  assert.deepEqual(
    JSON.parse(
      describe(
        named,
        'console.log(JSON.stringify((await describeApplication(app)).definitions.filter((node) => node.roles.includes("root")).map((node) => node.kind)));',
      ),
    ),
    ["expose"],
  );
  await writeFile(main, header + named + "runApplication(app);");
  const result = (await applicationGraph(root)).structuredContent;
  assert.ok("descriptionGraph" in result);
  const containerGraph = (await flowGraph(root)).containers?.[0]?.graph;
  assert.ok(containerGraph);
  const exposure = containerGraph.definitions.find((node) => containerGraph.inputs?.includes(node.id));
  assert.equal(exposure?.kind, "expose");
  assert.equal(exposure.location?.file, file);
  assert.equal(exposure.location?.line, 3);

  const diagnostic = "provideFlow() received an invalid export '__esModule'.";
  const namespace = execFileSync(
    process.execPath,
    ["--input-type=module", "-e", 'console.log(JSON.stringify(Object.keys(await import("./ports.cjs"))));'],
    { cwd: outDir, encoding: "utf8" },
  );
  assert.deepEqual(JSON.parse(namespace), ["__esModule", "default", "endpoint", "module.exports"]);
  assert.equal(
    describe(loader, "try { await describeApplication(app); } catch (error) { console.log(error.message); }").trim(),
    diagnostic,
  );
  await writeFile(main, header + loader + "runApplication(app);");
  const rejected = (await staticTargets(root)).find((target) => target.application.id.startsWith("static:app:"));
  assert.ok(rejected);
  assert.deepEqual(
    rejected.graph.problems.map(({ message, source }) => [message, source?.file]),
    [[diagnostic, main]],
  );
  assert.deepEqual(rejected.graph.inputs, []);
  assert.ok(rejected.graph.definitions.every((node) => node.kind !== "expose" || !connected(rejected.graph, node)));
});

test("review: selectors preserve a separately listed dependency in either module order", async (t) => {
  const root = await temporaryWorkspace(t, "studio-selection-dependency-");
  const wire = await import("../../openknot-wire/dist/index.js");
  const dependency = wire.resource({ initialize: async () => ({ value: 1, release() {} }) });
  const carrier = wire.unit({ requirements: { dependency }, factory: ({ dependency }) => dependency });
  const module = wire.composeModule({ providers: { carrier } });
  for (const [selector, selected] of [
    ["when(false)", module.when(false)],
    ["exclude([carrier])", module.exclude([carrier])],
  ] as const) {
    for (const order of ["before", "after", "absent"] as const) {
      await t.test(`${selector}, dependency ${order}`, async () => {
        const modules =
          order === "before" ? [dependency, selected] : order === "after" ? [selected, dependency] : [selected];
        const runtime = await wire.describeApplication(wire.defineApplication({ modules }));
        assert.deepEqual(runtime.problems, []);
        assert.equal(
          runtime.definitions.some((node) => node.kind === "resource" && node.roles.includes("root")),
          order !== "absent",
        );
        await writeFile(
          join(root, "main.ts"),
          `import { composeModule, defineApplication, resource, runApplication, unit } from "@openknot-ts/wire";
const dependency = resource({ initialize: async () => ({ value: 1, release() {} }) });
const carrier = unit({ requirements: { dependency }, factory: ({ dependency }) => dependency });
const selected = composeModule({ providers: { carrier } }).${selector};
runApplication(defineApplication({ modules: [${order === "before" ? "dependency, selected" : order === "after" ? "selected, dependency" : "selected"}] }));`,
        );
        const app = (await staticTargets(root)).find((target) => target.application.id.startsWith("static:app:"));
        assert.ok(app);
        // What the selection takes out is a node all the same: the module declares it, and nothing in the target wires it.
        assert.ok(app.graph.definitions.some((node) => node.names.includes("carrier")));
        assert.ok(unusedNames(app.graph).includes("carrier"));
        assert.equal(unusedNames(app.graph).includes("dependency"), order === "absent");
      });
    }
  }
});

for (const [body, runtimeType, expected, uncertain] of [
  ['module["exports"] = { endpoint };', "object", true, false],
  ["exports.endpoint = endpoint; Object.assign(exports, { endpoint: undefined });", "undefined", false, false],
  ['exports.endpoint = endpoint; Object.assign(exports, JSON.parse("{}"));', "object", false, true],
  ["const ports = { endpoint }; module.exports = ports;", "object", true, false],
  ["exports.endpoint = endpoint; (() => { delete exports.endpoint; })();", "undefined", false, false],
  [
    "exports.endpoint = endpoint; (() => { delete exports.endpoint; })(); exports.endpoint = endpoint;",
    "object",
    true,
    false,
  ],
  [
    "const ports = { endpoint }; module.exports = ports; (() => { delete exports.endpoint; })();",
    "object",
    true,
    false,
  ],
  [
    "exports.endpoint = endpoint; (() => { const exports = { endpoint }; delete exports.endpoint; })();",
    "object",
    true,
    false,
  ],
  [
    'exports.endpoint = endpoint; (() => { delete exports[JSON.parse("\\"endpoint\\"")]; })();',
    "undefined",
    false,
    true,
  ],
  [
    'exports.endpoint = endpoint; (() => { if (JSON.parse("true")) return; delete exports.endpoint; })();',
    "object",
    false,
    true,
  ],
] as const) {
  test(`review: CommonJS ${body}`, async (t) => {
    const root = await temporaryWorkspace(t, "studio-review-cts-");
    await writeFile(
      join(root, "tsconfig.json"),
      JSON.stringify({
        compilerOptions: { module: "nodenext", moduleResolution: "nodenext" },
        include: ["*.ts", "*.cts"],
      }),
    );
    await writeFile(join(root, "package.json"), moduleManifest);
    const ports = join(root, "ports.cts");
    await writeFile(ports, `const { expose } = ${commonJsApi("flow")}; const endpoint = expose({ run() {} }); ${body}`);
    assert.equal(commonJsExportTypes(ports).endpoint ?? "undefined", runtimeType);
    await writeFile(
      join(root, "main.ts"),
      'import { runApplication, defineApplication } from "@openknot-ts/wire"; import { provideFlow } from "@openknot-ts/flow/wire"; import ports from "./ports.cts"; runApplication(defineApplication({ modules: [provideFlow([ports])] }));',
    );
    const targets = await staticTargets(root);
    const app = targets.find((target) => target.application.id.startsWith("static:app:"));
    assert.ok(app);
    // The module declares the exposure, so the graph has it, whatever the module exports: what it exports is what reaches it.
    assert.equal(declared(app.graph, "endpoint")?.connected, expected, "graph");
    assert.equal(
      app.graph.inputs?.some((id) => app.graph.definitions.find((node) => node.id === id)?.names.includes("endpoint")),
      expected,
      "App inputs",
    );
    assert.equal(
      app.graph.problems.some(({ message }) => /\((ports|exports\.endpoint)\)$/.test(message)),
      uncertain,
    );
  });
}

test("review: an exported object member exposes the original Flow declaration", async (t) => {
  const root = await temporaryWorkspace(t, "studio-review-member-export-");
  const file = join(root, "main.ts");
  await writeFile(
    file,
    `import { expose } from "@openknot-ts/flow";
const endpoint = expose({});
const api = { endpoint };
export const publicEndpoint = api.endpoint;`,
  );
  // The package is the target, and the alias that exports the exposure adds no node to its own: the exposure is the declaration.
  const targets = await staticTargets(root);
  assert.deepEqual(
    targets.map(({ application }) => [application.id, application.file, application.line]),
    [["static:package:package.json:module", "package.json", 1]],
  );
  const exposures = targets[0]!.graph.definitions.filter((node) => node.kind === "expose");
  assert.equal(exposures.length, 1);
  assert.equal(exposures[0]?.location?.file, file);
  assert.equal(exposures[0]?.location?.line, 2);
});

test("review: a tuple element is an active App input", async (t) => {
  const root = await temporaryWorkspace(t, "studio-review-tuple-input-");
  const wire = await import("../../openknot-wire/dist/index.js");
  const flow = await import("../../openknot-flow/dist/index.js");
  await import("../../openknot-flow/dist/wire.js");
  const handler = flow.query()({ run: () => ({}) } as never);
  const endpoint = flow.expose({ handler });
  const ports = [endpoint] as const;
  const runtime = await wire.describeApplication(wire.defineApplication({ inputs: [ports[0]] }));
  assert.deepEqual(runtime.problems, []);
  assert.ok(runtime.definitions.some((node) => node.kind === "expose" && node.roles.includes("root")));
  const file = join(root, "main.ts");
  const source = `import { runApplication, defineApplication } from "@openknot-ts/wire";
import { expose, query } from "@openknot-ts/flow";
const handler = query()({ run: () => ({}) });
const endpoint = expose({ handler });
const ports = [endpoint] as const;
runApplication(defineApplication({ inputs: [ports[0]] }));`;
  await writeFile(file, source);
  const { structuredContent } = await applicationGraph(root);
  assert.ok("descriptionGraph" in structuredContent);
  assert.deepEqual(
    (await flowGraph(root)).containers?.[0]?.graph.app?.sections?.[0]?.entries.map((entry) => entry.name),
    ["endpoint"],
  );
  await writeFile(
    file,
    source
      .replace("runApplication(defineApplication", "declare const index: number;\nrunApplication(defineApplication")
      .replace("ports[0]", "ports[index]"),
  );
  const app = (await staticTargets(root)).find((target) => target.application.id.startsWith("static:app:"));
  assert.ok(app);
  assert.deepEqual(app.graph.inputs, []);
  assert.ok(app.graph.problems.some(({ message }) => message.endsWith("(ports[index])")));
});

test("default MTS export maps through TypeScript declaration and JavaScript maps", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "studio-default-mts-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, "src"), { recursive: true });
  await mkdir(join(root, "node_modules/@openknot-ts"), { recursive: true });
  await symlink(new URL("../../openknot-wire", import.meta.url).pathname, join(root, "node_modules/@openknot-ts/wire"));
  const source = join(root, "src/factory.mts");
  await writeFile(
    source,
    `import { defineApplication, unit } from "@openknot-ts/wire";\nconst dependency = unit({ factory: () => 1 });\nexport default defineApplication({ modules: [dependency] });\n`,
  );
  execFileSync(
    process.execPath,
    [
      fileURLToPath(new URL("../node_modules/typescript/bin/tsc", import.meta.url)),
      "--module",
      "nodenext",
      "--moduleResolution",
      "nodenext",
      "--declaration",
      "--declarationMap",
      "--sourceMap",
      "--noCheck",
      "--outDir",
      join(root, "dist"),
      source,
    ],
    { cwd: root },
  );
  const declarationMap = JSON.parse(await readFile(join(root, "dist/factory.d.mts.map"), "utf8"));
  assert.equal(declarationMap.mappings, "");
  await writeFile(
    join(root, "main.mts"),
    `import { runApplication } from "@openknot-ts/wire"; import app from "./dist/factory.mjs"; runApplication(app);`,
  );
  const app = (await staticTargets(root)).find((item) => item.application.id.startsWith("static:app:"));
  assert.ok(app);
  assert.ok(
    app.graph.definitions.some(
      (node) => node.names.includes("dependency") && node.location?.file === source && node.location.line === 2,
    ),
    JSON.stringify(app.graph),
  );
  await rm(join(root, "dist/factory.mjs"));
  const declarationOnly = (await staticTargets(root)).find((item) => item.application.kind === "app")!;
  assert.ok(declarationOnly.graph.definitions.some((node) => node.location?.file === source));

  for (const data of ["{", "null", JSON.stringify({ sources: ["../src/missing.mts"] })]) {
    await writeFile(join(root, "dist/factory.d.mts.map"), data);
    const unresolved = (await staticTargets(root)).find((item) => item.application.kind === "app")!;
    assert.ok(
      unresolved.graph.definitions.every(
        (node) => node.location?.file !== source || !connected(unresolved.graph, node),
      ),
      data,
    );
    assert.ok(
      unresolved.graph.problems.some(({ message }) => message.endsWith("(app)")),
      data,
    );
  }
  await rm(join(root, "dist/factory.d.mts.map"));
  await writeFile(join(root, "dist/factory.d.mts"), "declare const app: unknown; export default app;");
  const missing = (await staticTargets(root)).find((item) => item.application.kind === "app")!;
  assert.ok(missing.graph.problems.some(({ message }) => message.endsWith("(app)")));
});

for (const inline of [false, true]) {
  test(`index follows ${inline ? "inline" : "external"} maps across TS projects`, async (t) => {
    const root = await mkdtemp(join(tmpdir(), "studio-cross-project-map-"));
    t.after(() => rm(root, { recursive: true, force: true }));
    await mkdir(join(root, "library/src"), { recursive: true });
    await mkdir(join(root, "consumer"), { recursive: true });
    const source = join(root, "library/src/api file.mts");
    const consumer = join(root, "consumer/main.mts");
    await writeFile(
      join(root, "library/tsconfig.json"),
      JSON.stringify({
        compilerOptions: {
          module: "nodenext",
          noCheck: true,
          rootDir: "src",
          outDir: "dist",
          ...(inline ? { inlineSourceMap: true } : { sourceMap: true }),
        },
        include: ["src/*.mts"],
      }),
    );
    await writeFile(
      join(root, "consumer/tsconfig.json"),
      JSON.stringify({ compilerOptions: { module: "nodenext" }, include: ["*.mts"] }),
    );
    await writeFile(source, `export const job = 1;`);
    execFileSync(
      process.execPath,
      [
        fileURLToPath(new URL("../node_modules/typescript/bin/tsc", import.meta.url)),
        "--project",
        join(root, "library/tsconfig.json"),
      ],
      { cwd: root },
    );
    await writeFile(
      consumer,
      `import { runApplication } from "@openknot-ts/wire"; import { job } from "../library/dist/api file.mjs"; export { job, runApplication };`,
    );
    const generated = join(root, "library/dist/api file.mjs");
    const code = await readFile(generated, "utf8");
    if (!inline) {
      assert.match(code, /sourceMappingURL=api%20file\.mjs\.map/);
    }
    const index = targetIndex([source, consumer]);
    assert.ok(index.possibleRoots.includes(consumer));
    assert.ok(index.openFiles.includes(source));
    if (inline) {
      await writeFile(generated, code.replace(/\/\/[#@] sourceMappingURL=[^\n]+/, ""));
    } else {
      await rm(`${generated}.map`);
    }
    assert.ok(
      !targetIndex([source, consumer]).openFiles.includes(source),
      "without the map no edge reaches the source",
    );
  });
}

test("reassigned alias targets do not retain the old declaration", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "studio-reassigned-alias-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, "node_modules/@openknot-ts"), { recursive: true });
  for (const name of ["wire", "flow"]) {
    await symlink(
      new URL(`../../openknot-${name}`, import.meta.url).pathname,
      join(root, `node_modules/@openknot-ts/${name}`),
    );
  }
  const file = join(root, "main.ts");
  for (const [setup, write] of [
    ["let target = old;", "for (target of [replacement]) {}"],
    ["let target = old;", "({ target } = { target: replacement });"],
    ["let { target } = { target: old };", "target = replacement;"],
    ["let holder = { target: old };", "for (holder of [{ target: replacement }]) {} const { target } = holder;"],
  ]) {
    await writeFile(
      file,
      `import { expose } from "@openknot-ts/flow"; import { runApplication, defineApplication } from "@openknot-ts/wire";
const old = expose({}); const replacement = expose({}); ${setup} ${write} runApplication(defineApplication({ inputs: [target] }));`,
    );
    const app = (await staticTargets(root)).find((item) => item.application.id.startsWith("static:app:"));
    assert.ok(app);
    assert.ok(
      !app.graph.definitions.some((node) => node.names.includes("old") && app.graph.inputs?.includes(node.id)),
      write,
    );
  }
});

test("for-of property writes do not retain an alias target's old source location", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "studio-loop-property-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, "node_modules/@openknot-ts"), { recursive: true });
  await symlink(new URL("../../openknot-wire", import.meta.url).pathname, join(root, "node_modules/@openknot-ts/wire"));
  await writeFile(
    join(root, "main.ts"),
    `import { runApplication, defineApplication, unit } from "@openknot-ts/wire";
const old = unit({ factory: () => 1 });
const replacement = unit({ factory: () => 2 });
const box = { value: old };
for (box.value of [replacement]) {}
const alias = box.value;
const consumer = unit({ requirements: { alias }, factory: () => 1 });
runApplication(defineApplication({ modules: [consumer] }));`,
  );
  const app = (await staticTargets(root)).find((item) => item.application.id.startsWith("static:app:"));
  assert.ok(app);
  const consumer = app.graph.definitions.find((node) => node.names.includes("consumer"));
  assert.ok(consumer);
  const alias = app.graph.definitions.find(
    (node) => node.id === consumer.dependencies.find((edge) => edge.name === "alias")?.id,
  );
  assert.ok(consumer.dependencies.some((edge) => edge.name === "alias"));
  assert.notEqual(alias?.location?.line, 2);
});

test("for-of writes to an API property do not invent an App", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "studio-loop-api-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, "node_modules/@openknot-ts"), { recursive: true });
  await symlink(new URL("../../openknot-wire", import.meta.url).pathname, join(root, "node_modules/@openknot-ts/wire"));
  await writeFile(
    join(root, "main.ts"),
    `import { runApplication, defineApplication } from "@openknot-ts/wire";
const api = { start: runApplication };
for (api.start of [() => {}]) {}
api.start(defineApplication({}));`,
  );
  assert.ok(!(await staticTargets(root)).some((item) => item.application.id.startsWith("static:app:")));
});

test("shorthand for-of writes invalidate the API binding without invalidating untouched bindings", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "studio-loop-shorthand-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, "node_modules/@openknot-ts"), { recursive: true });
  await symlink(new URL("../../openknot-wire", import.meta.url).pathname, join(root, "node_modules/@openknot-ts/wire"));
  const file = join(root, "main.ts");
  for (const [write, expected] of [
    ["", true],
    ["for ({ start } of [{ start: () => {} }]) {}", false],
    ["for ({ value = start } of [{}]) {}", true],
  ] as const) {
    await writeFile(
      file,
      `import { runApplication, defineApplication } from "@openknot-ts/wire"; let start = runApplication; ${write} start(defineApplication({}));`,
    );
    assert.equal(
      (await staticTargets(root)).some((item) => item.application.id.startsWith("static:app:")),
      expected,
      write,
    );
  }
});

test("assignment patterns distinguish default reads from wrapped binding writes", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "studio-default-reads-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, "node_modules/@openknot-ts"), { recursive: true });
  await symlink(new URL("../../openknot-wire", import.meta.url).pathname, join(root, "node_modules/@openknot-ts/wire"));
  const ts = join(root, "main.ts");
  for (const [change, expected] of [
    ["for ({ value = api.start } of [{}]) {}", true],
    ["(start!) = () => {};", false],
    ["(start as typeof start) = () => {};", false],
  ] as const) {
    await writeFile(
      ts,
      `import { runApplication, defineApplication } from "@openknot-ts/wire"; let value; const api = { start: runApplication }; let start = api.start; ${change} start(defineApplication({}));`,
    );
    assert.equal(
      (await staticTargets(root)).some((item) => item.application.id.startsWith("static:app:")),
      expected,
      change,
    );
  }
  await rm(ts);
  const entry = fileURLToPath(new URL("../../openknot-wire/dist/index.js", import.meta.url));
  await writeFile(
    join(root, "main.cts"),
    `import wire = require(${JSON.stringify(entry)}); let value; for ({ value = wire.runApplication } of [{}]) {} wire.runApplication(wire.defineApplication({}));`,
  );
  assert.ok((await staticTargets(root)).some((item) => item.application.id.startsWith("static:app:")));
});

test("destructuring default reads do not mutate config inputs", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "studio-config-default-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, "node_modules/@openknot-ts"), { recursive: true });
  for (const name of ["wire", "flow"]) {
    await symlink(
      new URL(`../../openknot-${name}`, import.meta.url).pathname,
      join(root, `node_modules/@openknot-ts/${name}`),
    );
  }
  await writeFile(
    join(root, "main.ts"),
    `import { runApplication, defineApplication } from "@openknot-ts/wire"; import { expose } from "@openknot-ts/flow"; const port = expose({}); const config = { inputs: [port] }; let value; for ({ value = config.inputs } of [{}]) {} runApplication(defineApplication(config));`,
  );
  const app = (await staticTargets(root)).find((item) => item.application.id.startsWith("static:app:"));
  assert.ok(app);
  assert.ok(app.graph.definitions.some((node) => node.names.includes("port") && app.graph.inputs?.includes(node.id)));
});

test("TypeScript maps for filenames with hash and question marks resolve as local files", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "studio-map-special-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  for (const name of ["api #hash", "api ?query"]) {
    const source = join(root, `${name}.mts`);
    await writeFile(source, "export const value = 1;\n");
    execFileSync(
      process.execPath,
      [
        fileURLToPath(new URL("../node_modules/typescript/bin/tsc", import.meta.url)),
        "--sourceMap",
        "--noCheck",
        "--outDir",
        join(root, "dist"),
        source,
      ],
      { cwd: root },
    );
    const generated = join(root, "dist", `${name}.mjs`);
    const code = await readFile(generated, "utf8");
    const map = readGeneratedModule(generated)?.map;
    assert.equal(map?.mapFile, `${generated}.map`);
    const encoded = code.replaceAll("#hash", "%23hash").replaceAll("?query", "%3Fquery");
    assert.equal(readGeneratedModule(generated, encoded)?.map?.mapFile, `${generated}.map`);
    const consumer = join(root, "consumer.mts");
    await writeFile(
      consumer,
      `import { runApplication } from "@openknot-ts/wire"; import { value } from "./dist/${name}.mjs"; export { runApplication, value };`,
    );
    assert.ok(targetIndex([source, consumer]).openFiles.includes(source));
    await rm(`${generated}.map`);
    assert.equal(readGeneratedModule(generated)?.hasMap, true);
    assert.equal(readGeneratedModule(generated)?.map, undefined);
    const invalidPath = code.replace(/sourceMappingURL=.*/, "sourceMappingURL=invalid%00.map");
    assert.equal(readGeneratedModule(generated, invalidPath)?.map, undefined);
    assert.ok(!targetIndex([source, consumer]).openFiles.includes(source));
  }
});

test("destructured exports respect final properties including spreads", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "studio-destructure-precedence-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, "node_modules/@openknot-ts"), { recursive: true });
  await symlink(new URL("../../openknot-flow", import.meta.url).pathname, join(root, "node_modules/@openknot-ts/flow"));
  const file = join(root, "main.ts");
  for (const override of ["get endpoint() { return unknown; }", "endpoint() {}", "[key]() {}", "...unknown"]) {
    const source = `import { expose } from "@openknot-ts/flow";
import { provideFlow } from "@openknot-ts/flow/wire";
declare const key: string; declare const unknown: any;
const base = { endpoint: expose({}) }; export const { endpoint } = { ...base, ${override} };
export const flow = provideFlow([endpoint]);`;
    const wired = async () => {
      const flow = (await staticTargets(root)).find(({ application }) => declarationOf(application) === "flow")!;
      return flow.graph.definitions.filter(({ kind, id }) => kind === "expose" && !flow.graph.unused?.includes(id));
    };
    await writeFile(file, source);
    assert.equal((await wired()).length, 0, override);
    await writeFile(file, source.replace(`${override} };`, `${override}, endpoint: expose({}) };`));
    assert.equal((await wired()).length, 1, override);
  }
});

test("exported standalone calls keep distinct overrides and destructured exposures are roots", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "studio-exported-roots-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, "node_modules/@openknot-ts"), { recursive: true });
  for (const name of ["wire", "flow", "behavior"]) {
    await symlink(
      new URL(`../../openknot-${name}`, import.meta.url).pathname,
      join(root, `node_modules/@openknot-ts/${name}`),
    );
  }
  await writeFile(
    join(root, "tsconfig.json"),
    JSON.stringify({ compilerOptions: { module: "nodenext", moduleResolution: "nodenext" }, include: ["*.ts"] }),
  );
  await writeFile(
    join(root, "main.ts"),
    `
import { operation, reader, standalone } from "@openknot-ts/behavior";
import { override } from "@openknot-ts/wire";
import { expose, command } from "@openknot-ts/flow";
const read = reader();
const action = operation({ requirements: { read }, run() {} });
export const one = standalone(action, [override(read, 1)]);
export const two = standalone(action, [override(read, 2)]);
const defs = { getRole: expose({ handler: command()({ run() {} }) }) };
export const { getRole } = defs;
`,
  );
  const targets = await staticTargets(root);
  const one = targets.find((target) => target.application.name === "one");
  const two = targets.find((target) => target.application.name === "two");
  assert.ok(one && two);
  assert.ok(!targets.some((target) => target.application.name === "action"));
  assert.ok(one.graph.definitions.some((node) => node.kind === "operation"));
  assert.ok(two.graph.definitions.some((node) => node.kind === "operation"));
  assert.notEqual(one.application.id, two.application.id);
  assert.equal(one.graph.definitions.find((node) => node.kind === "reader")?.overrideValue, "1");
  assert.equal(two.graph.definitions.find((node) => node.kind === "reader")?.overrideValue, "2");
  // The destructured exposure is a root of the package, which is a Flow whatever else it declares: the standalone calls are beside it.
  assert.deepEqual(targets.map(({ application }) => application.kind).sort(), ["behavior", "behavior", "flow"]);
  const flow = targets.find((target) => target.application.kind === "flow");
  assert.ok(flow?.graph.definitions.some((node) => node.kind === "expose" && node.names.includes("getRole")));
});

test("a replaced handler remains public and private dependencies stay in the Flow graph", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "studio-public-command-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, "node_modules/@openknot-ts"), { recursive: true });
  await symlink(new URL("../../openknot-flow", import.meta.url).pathname, join(root, "node_modules/@openknot-ts/flow"));
  await writeFile(
    join(root, "main.ts"),
    `
import { command, expose } from "@openknot-ts/flow";
const dependency = command()({ run() {} });
export const publicCommand = command()({ run() {} });
export const endpoint = expose({ handler: publicCommand, handler: dependency });
export const otherEndpoint = expose({ handler: dependency });
`,
  );
  const targets = await staticTargets(root);
  const flow = targets.find((item) => item.application.id.startsWith("static:package:"));
  assert.ok(flow);
  assert.ok(flow.graph.definitions.some((node) => node.names.includes("publicCommand")));
  assert.ok(flow.graph.definitions.some((node) => node.names.includes("dependency")));
});

test("top-level caught throws continue and unreachable catches do not start apps", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "studio-top-level-try-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, "node_modules/@openknot-ts"), { recursive: true });
  await symlink(new URL("../../openknot-wire", import.meta.url).pathname, join(root, "node_modules/@openknot-ts/wire"));
  await writeFile(
    join(root, "main.ts"),
    `import { runApplication, defineApplication } from "@openknot-ts/wire";
try { throw 1; } catch {} runApplication(defineApplication({}));
try {} catch { runApplication(defineApplication({})); }`,
  );
  assert.equal((await staticTargets(root)).filter((item) => item.application.id.startsWith("static:app:")).length, 1);
});

test("scripts with imports and no exports expose standalone roots", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "studio-script-roots-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, "node_modules/@openknot-ts"), { recursive: true });
  for (const name of ["flow", "behavior"]) {
    await symlink(
      new URL(`../../openknot-${name}`, import.meta.url).pathname,
      join(root, `node_modules/@openknot-ts/${name}`),
    );
  }
  await writeFile(
    join(root, "main.ts"),
    `import { command } from "@openknot-ts/flow"; import { operation } from "@openknot-ts/behavior";
const job = command()({ run() {} }); const action = operation({});`,
  );
  // A module that declares a command and an operation is one package, and one Flow, which has both.
  const targets = await staticTargets(root);
  assert.deepEqual(
    targets.map(({ application }) => application.kind),
    ["flow"],
  );
  assert.deepEqual(
    targets[0]!.graph.definitions.flatMap((node) => node.names).filter((name) => name !== "defaultUnitOfWork"),
    ["job", "action"],
  );
});

test("CommonJS exported assignments expose Flow roots", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "studio-cjs-exports-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, "node_modules/@openknot-ts"), { recursive: true });
  await symlink(new URL("../../openknot-flow", import.meta.url).pathname, join(root, "node_modules/@openknot-ts/flow"));
  await writeFile(
    join(root, "main.cts"),
    `const { expose } = ${commonJsApi("flow")}; exports.endpoint = expose({ run() {} });`,
  );
  assert.equal(commonJsExportTypes(join(root, "main.cts")).endpoint, "object");
  const targets = await staticTargets(root);
  assert.deepEqual(
    targets.map(({ application }) => application.kind),
    ["flow"],
  );
  assert.ok(targets[0]!.graph.definitions.some((node) => node.kind === "expose" && node.names.includes("endpoint")));
});

test("CommonJS package format exposes Flow roots in .ts", async (t) => {
  const root = await temporaryWorkspace(t, "studio-cjs-ts-format-");
  await writeFile(join(root, "package.json"), packageManifest({ type: "commonjs" }));
  const flow = join(root, "node_modules/@openknot-ts/flow");
  await rm(flow);
  await mkdir(flow);
  await symlink(fileURLToPath(new URL("../../openknot-flow/dist", import.meta.url)), join(flow, "dist"));
  await writeFile(
    join(flow, "package.json"),
    JSON.stringify({
      name: "@openknot-ts/flow",
      type: "module",
      exports: { ".": { types: "./dist/index.d.ts", require: "./dist/index.js" } },
    }),
  );
  const file = join(root, "main.ts");
  await writeFile(
    file,
    'const { expose, query } = require("@openknot-ts/flow"); const handler = query()({ run: () => 1 }); exports.endpoint = expose({ handler });',
  );
  const exported = createRequire(import.meta.url)(file);
  assert.deepEqual(Object.keys(exported), ["endpoint"]);
  const targets = await staticTargets(root);
  assert.equal(targets.length, 1);
  assert.deepEqual(
    [targets[0]!.application.id, targets[0]!.application.name],
    ["static:package:package.json:module", basename(root)],
  );
  assert.ok(targets[0]!.graph.definitions.some((node) => node.kind === "expose"));
});

test("CommonJS exports follow object identity for composition and picker", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "studio-cjs-identity-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, "node_modules/@openknot-ts"), { recursive: true });
  for (const name of ["wire", "flow"]) {
    await symlink(
      new URL(`../../openknot-${name}`, import.meta.url).pathname,
      join(root, `node_modules/@openknot-ts/${name}`),
    );
  }
  await writeFile(
    join(root, "tsconfig.json"),
    JSON.stringify({
      compilerOptions: { module: "nodenext", moduleResolution: "nodenext" },
      include: ["*.ts", "*.cts"],
    }),
  );
  await writeFile(join(root, "package.json"), moduleManifest);
  await writeFile(
    join(root, "main.ts"),
    `import { runApplication, defineApplication } from "@openknot-ts/wire"; import { provideFlow } from "@openknot-ts/flow/wire"; import ports from "./ports.cts"; runApplication(defineApplication({ modules: [provideFlow([ports])] }));`,
  );
  for (const [body, expected] of [
    ["exports = {}; exports.endpoint = endpoint;", false],
    ["module.exports = {}; exports = module.exports; exports.endpoint = endpoint;", true],
    ["exports.endpoint = endpoint; delete exports.endpoint;", false],
    ["exports.endpoint = endpoint; const alias = exports; delete alias.endpoint;", false],
    ["exports.endpoint = endpoint;", true],
    ["module.exports = { endpoint };", true],
    ["module.exports = {}; exports.endpoint = endpoint;", false],
    ["module.exports = {}; exports.endpoint = endpoint; module.exports = exports;", true],
    ["module.exports = exports = {}; exports.endpoint = endpoint;", true],
  ] as const) {
    await writeFile(
      join(root, "ports.cts"),
      `const { expose } = ${commonJsApi("flow")}; const endpoint = expose({ run() {} }); ${body}`,
    );
    assert.equal(commonJsExportTypes(join(root, "ports.cts")).endpoint, expected ? "object" : undefined);
    const targets = await staticTargets(root);
    const app = targets.find((item) => item.application.id.startsWith("static:app:"));
    assert.ok(app, body);
    assert.equal(declared(app.graph, "endpoint")?.connected, expected, `graph: ${body}`);
  }
});

test("inline JavaScript source maps resolve original declarations", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "studio-inline-map-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, "src"), { recursive: true });
  await mkdir(join(root, "node_modules/@openknot-ts"), { recursive: true });
  await symlink(new URL("../../openknot-wire", import.meta.url).pathname, join(root, "node_modules/@openknot-ts/wire"));
  await writeFile(join(root, "package.json"), moduleManifest);
  const source = join(root, "src/factory.ts");
  await writeFile(
    source,
    `import { defineApplication, unit } from "@openknot-ts/wire";\nconst dependency = unit({ factory: () => 1 });\nexport function make() { return defineApplication({ modules: [dependency] }); }`,
  );
  execFileSync(
    process.execPath,
    [
      fileURLToPath(new URL("../node_modules/typescript/bin/tsc", import.meta.url)),
      "--module",
      "nodenext",
      "--moduleResolution",
      "nodenext",
      "--declaration",
      "--inlineSourceMap",
      "--inlineSources",
      "--noCheck",
      "--outDir",
      join(root, "dist"),
      source,
    ],
    { cwd: root },
  );
  await writeFile(
    join(root, "main.ts"),
    `import { runApplication } from "@openknot-ts/wire"; import { make } from "./dist/factory.js"; runApplication(make());`,
  );
  const app = (await staticTargets(root)).find((item) => item.application.id.startsWith("static:app:"));
  assert.ok(app);
  assert.ok(
    app.graph.definitions.some(
      (node) => node.names.includes("dependency") && node.location?.file === source && node.location.line === 2,
    ),
  );
  const generated = join(root, "dist/factory.js");
  const emitted = await readFile(generated, "utf8");
  await writeFile(generated, emitted.replace(/base64,\S+/, "base64,ew=="));
  const invalid = readGeneratedModule(generated);
  assert.equal(invalid?.hasMap, true);
  assert.equal(invalid?.map, undefined);
  const unresolved = (await staticTargets(root)).find((item) => item.application.kind === "app")!;
  assert.ok(
    unresolved.graph.definitions.every((node) => node.location?.file !== source || !connected(unresolved.graph, node)),
  );
  assert.ok(unresolved.graph.problems.some(({ message }) => message.includes("make()")));
});

test("startup wrappers follow caught throws and skip unreachable catches and generator bodies", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "studio-control-flow-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, "node_modules/@openknot-ts"), { recursive: true });
  await symlink(new URL("../../openknot-wire", import.meta.url).pathname, join(root, "node_modules/@openknot-ts/wire"));
  const file = join(root, "main.ts");
  const header = `
import { runApplication, defineApplication } from "@openknot-ts/wire";
const app = defineApplication({});
`;
  for (const [source, expected] of [
    ["function caught() { try { throw 1; } catch {} runApplication(app); } caught();", 1],
    ["function unreachable() { try { return; } catch { runApplication(app); } } unreachable();", 0],
    [
      "declare function unknown(): void; function uncertain() { try { unknown(); } catch { runApplication(app); } } uncertain();",
      1,
    ],
    ["function* lazy() { runApplication(app); } lazy();", 0],
  ] as const) {
    await writeFile(file, header + source);
    const targets = await staticTargets(root);
    assert.equal(targets.filter((item) => item.application.id.startsWith("static:app:")).length, expected, source);
  }
});

test("Flow module inputs are active App ports", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "studio-flow-input-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, "node_modules/@openknot-ts"), { recursive: true });
  for (const name of ["wire", "flow"]) {
    await symlink(
      new URL(`../../openknot-${name}`, import.meta.url).pathname,
      join(root, `node_modules/@openknot-ts/${name}`),
    );
  }
  await writeFile(
    join(root, "main.ts"),
    `
import { defineApplication, runApplication, resource } from "@openknot-ts/wire";
import { expose, command } from "@openknot-ts/flow";
import { provideFlow } from "@openknot-ts/flow/wire";
const endpoint = expose({ handler: command()({ run() {} }) });
const database = resource({ factory: () => ({}) });
runApplication(defineApplication({ modules: [provideFlow([endpoint]), database] }));
`,
  );
  const app = (await staticTargets(root)).find((item) => item.application.id.startsWith("static:app:"));
  assert.ok(app);
  assert.deepEqual(
    app.graph.inputs?.map((id) => app.graph.definitions.find((node) => node.id === id)?.names[0]),
    ["endpoint"],
  );
});

test("creating a generator iterator does not execute its startup", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "studio-generator-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, "node_modules/@openknot-ts"), { recursive: true });
  await symlink(new URL("../../openknot-wire", import.meta.url).pathname, join(root, "node_modules/@openknot-ts/wire"));
  await writeFile(
    join(root, "main.ts"),
    `import { runApplication, defineApplication } from "@openknot-ts/wire";
function* lazy() { runApplication(defineApplication({})); } lazy();`,
  );
  assert.ok(!(await staticTargets(root)).some((item) => item.application.id.startsWith("static:app:")));
});

test("renamed ESM exports use JavaScript source maps without declaration maps", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "studio-esm-map-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, "src"), { recursive: true });
  await mkdir(join(root, "node_modules/@openknot-ts"), { recursive: true });
  await symlink(new URL("../../openknot-wire", import.meta.url).pathname, join(root, "node_modules/@openknot-ts/wire"));
  await writeFile(join(root, "package.json"), moduleManifest);
  const source = join(root, "src/factory.ts");
  await writeFile(
    source,
    `import { defineApplication, unit } from "@openknot-ts/wire";
const dependency = unit({ factory: () => 1 });
function createApp() { return defineApplication({ modules: [dependency] }); }
export { createApp as make };`,
  );
  execFileSync(
    process.execPath,
    [
      fileURLToPath(new URL("../node_modules/typescript/bin/tsc", import.meta.url)),
      "--module",
      "nodenext",
      "--moduleResolution",
      "nodenext",
      "--declaration",
      "--sourceMap",
      "--noCheck",
      "--outDir",
      join(root, "dist"),
      source,
    ],
    { cwd: root },
  );
  await writeFile(
    join(root, "main.ts"),
    `import { runApplication } from "@openknot-ts/wire"; import { make } from "./dist/factory.js"; runApplication(make());`,
  );
  const app = (await staticTargets(root)).find((item) => item.application.id.startsWith("static:app:"));
  assert.ok(app);
  assert.ok(app.graph.definitions.some((node) => node.names.includes("dependency") && node.location?.file === source));
});

test("includeOnly retains selected providers and their available dependencies", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "studio-include-only-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, "node_modules/@openknot-ts"), { recursive: true });
  await symlink(new URL("../../openknot-wire", import.meta.url).pathname, join(root, "node_modules/@openknot-ts/wire"));
  await writeFile(
    join(root, "main.ts"),
    `import { runApplication, defineApplication, composeModule, unit } from "@openknot-ts/wire";
const dependency = unit({ factory: () => 1 });
const one = unit({ requirements: { dependency }, factory: () => 1 });
const two = unit({ factory: () => 2 });
runApplication(defineApplication({ modules: [composeModule({ providers: { one, two, dependency } }).includeOnly([one])] }));`,
  );
  const app = (await staticTargets(root)).find((item) => item.application.id.startsWith("static:app:"));
  assert.ok(app);
  const one = app.graph.definitions.find((node) => node.names.includes("one"));
  const dependency = app.graph.definitions.find((node) => node.names.includes("dependency"));
  assert.ok(one && dependency);
  assert.equal(one.dependencies.find((edge) => edge.name === "dependency")?.id, dependency.id);
});

test("Flow module includeOnly limits active inputs", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "studio-selected-inputs-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, "node_modules/@openknot-ts"), { recursive: true });
  for (const name of ["wire", "flow"]) {
    await symlink(
      new URL(`../../openknot-${name}`, import.meta.url).pathname,
      join(root, `node_modules/@openknot-ts/${name}`),
    );
  }
  await writeFile(
    join(root, "main.ts"),
    `import { runApplication, defineApplication } from "@openknot-ts/wire";
import { provideFlow } from "@openknot-ts/flow/wire"; import { expose } from "@openknot-ts/flow";
const one = expose({}); const two = expose({});
runApplication(defineApplication({ modules: [provideFlow([one, two]).includeOnly([one])] }));`,
  );
  const app = (await staticTargets(root)).find((item) => item.application.id.startsWith("static:app:"));
  assert.ok(app);
  assert.deepEqual(
    app.graph.inputs?.map((id) => app.graph.definitions.find((node) => node.id === id)?.names[0]),
    ["one"],
  );
});

test("Flow includeOnly rejects the entire selection when an input is foreign", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "studio-foreign-input-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, "node_modules/@openknot-ts"), { recursive: true });
  for (const name of ["wire", "flow"]) {
    await symlink(
      new URL(`../../openknot-${name}`, import.meta.url).pathname,
      join(root, `node_modules/@openknot-ts/${name}`),
    );
  }
  await writeFile(
    join(root, "main.ts"),
    `
import { runApplication, defineApplication } from "@openknot-ts/wire";
import { provideFlow } from "@openknot-ts/flow/wire";
import { expose } from "@openknot-ts/flow";
const one = expose({}); const foreign = expose({});
runApplication(defineApplication({ modules: [provideFlow([one]).includeOnly([one, foreign])] }));`,
  );
  const app = (await staticTargets(root)).find((item) => item.application.id.startsWith("static:app:"));
  assert.ok(app);
  assert.deepEqual(app.graph.inputs, []);
  // The selection holds for none, and both exposures are what the module declares, so that nothing in the target wires them.
  assert.deepEqual(unusedNames(app.graph), ["one", "foreign"]);
  // What the module gives is undecided, and is the one of them that it declares: the selection that was rejected names the other.
  assert.deepEqual(
    app.graph.definitions.filter(({ id }) => app.graph.unresolved?.includes(id)).flatMap((node) => node.names),
    ["one"],
  );
});

test("Behavior includeOnly retains its selected operation", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "studio-selected-behavior-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, "node_modules/@openknot-ts"), { recursive: true });
  for (const name of ["wire", "behavior"]) {
    await symlink(
      new URL(`../../openknot-${name}`, import.meta.url).pathname,
      join(root, `node_modules/@openknot-ts/${name}`),
    );
  }
  await writeFile(
    join(root, "main.ts"),
    `
import { runApplication, defineApplication } from "@openknot-ts/wire";
import { provideBehavior } from "@openknot-ts/behavior/wire";
import { operation } from "@openknot-ts/behavior";
const op = operation({ run: () => 1 });
runApplication(defineApplication({ modules: [provideBehavior([op]).includeOnly([op])] }));`,
  );
  const app = (await staticTargets(root)).find((item) => item.application.id.startsWith("static:app:"));
  assert.ok(app);
  assert.ok(app.graph.definitions.some((node) => node.names.includes("op") && node.kind === "operation"));
});

test("direct module input ports appear in App inputs", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "studio-listed-input-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, "node_modules/@openknot-ts"), { recursive: true });
  for (const name of ["wire", "flow"]) {
    await symlink(
      new URL(`../../openknot-${name}`, import.meta.url).pathname,
      join(root, `node_modules/@openknot-ts/${name}`),
    );
  }
  await writeFile(
    join(root, "main.ts"),
    `
import { runApplication, defineApplication } from "@openknot-ts/wire";
import { expose, command } from "@openknot-ts/flow";
const endpoint = expose({}); const action = command({});
runApplication(defineApplication({ modules: [endpoint, action] }));`,
  );
  const app = (await staticTargets(root)).find((item) => item.application.id.startsWith("static:app:"));
  assert.ok(app);
  assert.deepEqual(
    app.graph.inputs?.map((id) => app.graph.definitions.find((node) => node.id === id)?.names[0]),
    ["endpoint"],
  );
});

test("App inputs follow module factories and selected object properties", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "studio-module-values-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, "node_modules/@openknot-ts"), { recursive: true });
  for (const name of ["wire", "flow"]) {
    await symlink(
      new URL(`../../openknot-${name}`, import.meta.url).pathname,
      join(root, `node_modules/@openknot-ts/${name}`),
    );
  }
  const header = `import { runApplication, defineApplication } from "@openknot-ts/wire"; import { expose } from "@openknot-ts/flow"; const endpoint = expose({}); const unrelated = expose({});`;
  for (const [setup, modules] of [
    ["const getModules = () => [endpoint];", "getModules()"],
    ["const setup = { modules: [endpoint], other: unrelated };", "setup.modules"],
    [
      "const setup = { modules: [endpoint], other: unrelated }; const getModules = () => [...setup.modules];",
      "getModules()",
    ],
  ] as const) {
    await writeFile(
      join(root, "main.ts"),
      `${header} ${setup} runApplication(defineApplication({ modules: ${modules} }));`,
    );
    const app = (await staticTargets(root)).find((item) => item.application.id.startsWith("static:app:"));
    assert.ok(app);
    assert.deepEqual(
      app.graph.inputs?.map((id) => app.graph.definitions.find((node) => node.id === id)?.names[0]),
      ["endpoint"],
    );
    assertUnconnected(app.graph, "unrelated");
  }
});

test("includeOnly resolves spread Behavior sources and exported Flow selections", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "studio-selection-roots-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, "node_modules/@openknot-ts"), { recursive: true });
  for (const name of ["wire", "flow", "behavior"]) {
    await symlink(
      new URL(`../../openknot-${name}`, import.meta.url).pathname,
      join(root, `node_modules/@openknot-ts/${name}`),
    );
  }
  await writeFile(
    join(root, "main.ts"),
    `import { runApplication, defineApplication } from "@openknot-ts/wire"; import { operation } from "@openknot-ts/behavior"; import { provideBehavior } from "@openknot-ts/behavior/wire"; const op = operation({}); const ops = [op]; runApplication(defineApplication({ modules: [provideBehavior([...ops]).includeOnly([op])] }));`,
  );
  const app = (await staticTargets(root)).find((item) => item.application.id.startsWith("static:app:"));
  assert.ok(app?.graph.definitions.some((node) => node.kind === "operation" && node.names.includes("op")));
  await rm(join(root, "main.ts"));
  await writeFile(
    join(root, "flow.ts"),
    `import { expose } from "@openknot-ts/flow"; import { provideFlow } from "@openknot-ts/flow/wire"; const one = expose({}); const two = expose({}); export const flow = provideFlow([one, two]).includeOnly([one]);`,
  );
  const flow = (await staticTargets(root)).find(
    (item) => item.application.file === "flow.ts" && declarationOf(item.application) === "flow",
  );
  assert.ok(flow);
  assert.ok(flow.graph.definitions.some((node) => node.names.includes("one")));
  // What the selection leaves out is a node of the target that nothing wires.
  assert.deepEqual(unusedNames(flow.graph), ["two"]);
  await writeFile(
    join(root, "flow.ts"),
    `import { expose } from "@openknot-ts/flow"; import { provideFlow } from "@openknot-ts/flow/wire"; export const one = expose({}); export const two = expose({}); export const flow = provideFlow([one, two]).includeOnly([one]);`,
  );
  // An exposure that the composition leaves out stays in the composition, which is the Flow of the package: it is not a target of its own.
  const selected = (await staticTargets(root)).filter((item) => item.application.file === "flow.ts");
  assert.deepEqual(
    selected.map((item) => declarationOf(item.application)),
    ["flow"],
  );
  assert.deepEqual(unusedNames(selected[0]!.graph), ["two"]);
  await writeFile(
    join(root, "flow.ts"),
    `import { expose } from "@openknot-ts/flow"; import { provideFlow } from "@openknot-ts/flow/wire"; export const one = expose({}); export const foreign = expose({}); export const flow = provideFlow([one]).includeOnly([foreign]);`,
  );
  const invalid = (await staticTargets(root)).find(
    (item) => item.application.file === "flow.ts" && declarationOf(item.application) === "flow",
  );
  assert.ok(invalid);
  // The selection holds for none, so that the exposures are what the module declares and nothing in the target wires them.
  assert.deepEqual(
    invalid.graph.definitions.filter((node) => node.kind === "expose").map((node) => node.names[0]),
    ["one", "foreign"],
  );
  assert.deepEqual(unusedNames(invalid.graph), ["one", "foreign"]);
});

test("switch case evaluation and termination follow execution order", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "studio-switch-order-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, "node_modules/@openknot-ts"), { recursive: true });
  await symlink(new URL("../../openknot-wire", import.meta.url).pathname, join(root, "node_modules/@openknot-ts/wire"));
  const header = `import { defineApplication, runApplication } from "@openknot-ts/wire"; const app = defineApplication({});`;
  for (const [body, count] of [
    [`switch (0) { case 0: throw Error(); } runApplication(app);`, 0],
    [
      `function key() { runApplication(app); return 1; } function start() { switch (0) { case key(): break; } } start();`,
      1,
    ],
    [`function key() { runApplication(app); return 1; } switch (0) { case key(): break; }`, 1],
    [`function start() { switch (0) { case 0: throw Error(); } runApplication(app); } start();`, 0],
    [`function key() { runApplication(app); return 1; } switch (0) { case 0: break; case key(): break; }`, 0],
    [`switch (3) { default: runApplication(app); break; case 1: break; }`, 1],
    [`switch (1) { case 1: case 2: runApplication(app); break; default: runApplication(app); }`, 1],
    [`function start() { switch (3) { default: runApplication(app); break; case 1: break; } } start();`, 1],
    [
      `function start() { switch (1) { case 1: case 2: runApplication(app); break; default: runApplication(app); } } start();`,
      1,
    ],
  ] as const) {
    await writeFile(join(root, "main.ts"), `${header} ${body}`);
    assert.equal(
      (await staticTargets(root)).filter((item) => item.application.id.startsWith("static:app:")).length,
      count,
      body,
    );
  }
});

test("known switches follow matching cases, default, fallthrough and break", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "studio-switch-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, "node_modules/@openknot-ts"), { recursive: true });
  await symlink(new URL("../../openknot-wire", import.meta.url).pathname, join(root, "node_modules/@openknot-ts/wire"));
  await writeFile(
    join(root, "main.ts"),
    `
import { runApplication, defineApplication } from "@openknot-ts/wire";
switch (0) { case 1: runApplication(defineApplication({})); break; }
switch (2) { case 1: break; case 2: case 3: runApplication(defineApplication({})); break; default: runApplication(defineApplication({})); }
function start(n: number) { switch (n) { case 1: runApplication(defineApplication({})); break; default: runApplication(defineApplication({})); break; } }
start(0);`,
  );
  const apps = (await staticTargets(root)).filter((item) => item.application.id.startsWith("static:app:"));
  assert.equal(apps.length, 2);
  assert.deepEqual(
    apps.map((item) => item.application.line),
    [4, 6],
  );
});

test("composeModule includeOnly limits Flow inputs", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "studio-compose-inputs-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, "node_modules/@openknot-ts"), { recursive: true });
  for (const name of ["wire", "flow"]) {
    await symlink(
      new URL(`../../openknot-${name}`, import.meta.url).pathname,
      join(root, `node_modules/@openknot-ts/${name}`),
    );
  }
  await writeFile(
    join(root, "main.ts"),
    `import { runApplication, defineApplication, composeModule } from "@openknot-ts/wire"; import { provideFlow } from "@openknot-ts/flow/wire"; import { expose } from "@openknot-ts/flow";
const one = expose({}); const two = expose({}); runApplication(defineApplication({ modules: [composeModule({ modules: [provideFlow([one, two])] }).includeOnly([one])] }));`,
  );
  const app = (await staticTargets(root)).find((item) => item.application.id.startsWith("static:app:"));
  assert.ok(app);
  assert.deepEqual(
    app.graph.inputs?.map((id) => app.graph.definitions.find((node) => node.id === id)?.names[0]),
    ["one"],
  );
});

const describedEdges = (node: Graph["definitions"][number]) => [
  ...new Set([...node.references, ...node.dependencies.flatMap((edge) => (edge.id === undefined ? [] : [edge.id]))]),
];

test("nested includeOnly projects active inputs and their Unit of Work into the App graph", async (t) => {
  const root = await temporaryWorkspace(t, "studio-nested-active-flow-");
  const fixture = `import { defineApplication, composeModule } from "@openknot-ts/wire";
import { provideFlow } from "@openknot-ts/flow/wire";
import { expose, query, unitOfWork } from "@openknot-ts/flow";
const shared = unitOfWork({}); const exclusive = unitOfWork({});
const a = expose({ handler: query()({ unitOfWork: shared, run: () => 1 }) });
const b = expose({ handler: query()({ unitOfWork: exclusive, run: () => 2 }) });
const other = expose({ handler: query()({ unitOfWork: exclusive, run: () => 3 }) });
`;
  const selected = "composeModule({ modules: [provideFlow([a, b]).includeOnly([a])] })";
  const additional = "provideFlow([other])";
  for (const [modules, expectedRoots] of [
    [[selected], ["a"]],
    [
      [selected, additional],
      ["a", "other"],
    ],
    [
      [additional, selected],
      ["other", "a"],
    ],
  ] as const) {
    const source = fixture + `const app = defineApplication({ modules: [${modules.join(", ")}] });`;
    await writeFile(
      join(root, "main.mts"),
      source + '\nimport { runApplication } from "@openknot-ts/wire"; runApplication(app);',
    );
    const { structuredContent } = await applicationGraph(root);
    assert.ok("descriptionGraph" in structuredContent);
    const graph = (await flowGraph(root)).containers?.[0]?.graph;
    assert.ok(graph);
    assert.deepEqual(
      graph.app?.sections?.find((section) => section.name === "inputs")?.entries.map((entry) => entry.name),
      expectedRoots,
    );
    // `b` is what the selection takes out, and is a node that nothing in the target wires, as `a` is wired.
    assert.ok(unusedNames(graph).includes("b"));
    assert.ok(!unusedNames(graph).includes("a"));
    // `other` is declared whether the application lists it or not, and with it the unit of work that it takes.
    const work = ["exclusive", "shared"];
    assert.deepEqual(
      graph.definitions
        .filter((node) => node.kind === "unit-of-work")
        .map(nodeName)
        .sort(),
      work,
    );
  }
});

for (const kind of ["publisher", "topic", "broadcast"]) {
  test(`module requiredBy keeps the plug that binds an active ${kind} requirement`, async (t) => {
    const root = await temporaryWorkspace(t, "studio-required-binding-");
    const source = `import { composeModule, defineApplication, plug } from "@openknot-ts/wire";
import { expose, command, ${kind} } from "@openknot-ts/flow";
import { provideFlow } from "@openknot-ts/flow/wire";
const store = ${kind === "publisher" ? "publisher()" : kind + "()({})"};
const implementation = plug({ port: store, bind: () => ${kind === "publisher" ? "() => {}" : "({ publish() {}, async *subscribe() {} })"} });
const handler = command()({ requirements: { store }, run: () => 1 });
const endpoint = expose({ handler });
const app = defineApplication({ modules: composeModule({ providers: { implementation } }).requiredBy(provideFlow([endpoint])) });
`;
    await mkdir(join(root, "test"));
    const runtime = join(root, "test/describe.mts");
    await writeFile(
      runtime,
      source +
        `
import { describeApplication } from "@openknot-ts/wire";
console.log(JSON.stringify(await describeApplication(app)));`,
    );
    const described: Graph = JSON.parse(execFileSync(process.execPath, [runtime], { encoding: "utf8" }));
    const runtimePort = described.definitions.find((node) => node.kind === kind);
    const runtimeHandler = described.definitions.find((node) => node.kind === "command");
    assert.equal(runtimePort?.binding, "implementation");
    assert.ok(runtimeHandler && describedEdges(runtimeHandler).includes(runtimePort.id));
    const adapter = described.definitions.find((node) => node.kind === "plug");
    assert.ok(adapter && describedEdges(runtimePort).includes(adapter.id));

    await writeFile(
      join(root, "main.mts"),
      source + '\nimport { runApplication } from "@openknot-ts/wire"; runApplication(app);',
    );
    const { structuredContent } = await applicationGraph(root);
    assert.ok("descriptionGraph" in structuredContent);
    const graph = (await flowGraph(root)).containers?.[0]?.graph;
    assert.ok(graph);
    assert.deepEqual(
      graph.app?.sections?.[0]?.entries.map((entry) => entry.name),
      ["endpoint"],
    );
    const store = graph.definitions.find((node) => nodeName(node) === "store");
    const binding = graph.definitions.find((node) => nodeName(node) === "implementation");
    const handler = graph.definitions.find((node) => node.names.includes("handler"));
    assert.ok(store && binding && handler);
    assert.equal(handler.dependencies.find((edge) => edge.name === "store")?.id, store.id);
    assert.equal(binding.kind, "plug");
    assert.deepEqual(binding.references, [store.id]);
    assert.equal(binding.sections?.find((section) => section.name === "port")?.entries[0]?.id, store.id);
    assert.ok(!unusedNames(graph).includes("implementation"));
  });
}

test("Flow sources resolve namespace, loader and spread as active inputs", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "studio-flow-sources-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, "node_modules/@openknot-ts"), { recursive: true });
  for (const name of ["wire", "flow"]) {
    await symlink(
      new URL(`../../openknot-${name}`, import.meta.url).pathname,
      join(root, `node_modules/@openknot-ts/${name}`),
    );
  }
  await writeFile(
    join(root, "ports.ts"),
    `import { expose } from "@openknot-ts/flow"; export const endpoint = expose({});`,
  );
  for (const source of ["ports", "() => import('./ports.ts')", "...[ports.endpoint]"]) {
    await writeFile(
      join(root, "main.ts"),
      `import { runApplication, defineApplication } from "@openknot-ts/wire"; import { provideFlow } from "@openknot-ts/flow/wire"; import * as ports from "./ports.ts"; runApplication(defineApplication({ modules: [provideFlow([${source}])] }));`,
    );
    const app = (await staticTargets(root)).find((item) => item.application.id.startsWith("static:app:"));
    assert.ok(app);
    assert.ok(
      app.graph.inputs?.some((id) => app.graph.definitions.find((node) => node.id === id)?.names.includes("endpoint")),
      source,
    );
  }
});

test("cross-file handlers are grouped with their exposure while independent commands remain", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "studio-cross-file-roots-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, "node_modules/@openknot-ts"), { recursive: true });
  await symlink(new URL("../../openknot-flow", import.meta.url).pathname, join(root, "node_modules/@openknot-ts/flow"));
  await writeFile(
    join(root, "commands.ts"),
    `import { command } from "@openknot-ts/flow"; export const create = command()({ run() {} }); export const alone = command()({ run() {} });`,
  );
  await writeFile(
    join(root, "endpoint.ts"),
    `import { expose } from "@openknot-ts/flow"; import { create } from "./commands.ts"; export const endpoint = expose({ handler: create });`,
  );
  // The package is the target: the exposure, the handler that it takes from another file and the command that nothing takes.
  const targets = await staticTargets(root);
  assert.deepEqual(
    targets.map((item) => item.application.id),
    ["static:package:.:module"],
  );
  const { graph } = targets[0]!;
  const handler = (name: string) =>
    graph.definitions.find((node) => node.names.includes(name))?.sections?.find(({ name }) => name === "handler")
      ?.entries[0]?.id;
  assert.equal(handler("endpoint"), declared(graph, "create")?.node.id);
  assert.ok(declared(graph, "alone"));
  // A target that is a package has no container to lack anything.
  assert.equal(graph.unused, undefined);
});

test("indirect constant options and aliases retain confirmed handler relations", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "studio-indirect-relations-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, "node_modules/@openknot-ts"), { recursive: true });
  await symlink(new URL("../../openknot-flow", import.meta.url).pathname, join(root, "node_modules/@openknot-ts/flow"));
  await writeFile(
    join(root, "commands.ts"),
    `import { command } from "@openknot-ts/flow"; export const create = command()({ run() {} }); export const alone = command()({ run() {} });`,
  );
  await writeFile(
    join(root, "endpoint.ts"),
    `import { expose } from "@openknot-ts/flow"; import { create } from "./commands.ts"; const alias = create; const defaults = { handler: alias }; const options = { ...defaults }; export const endpoint = expose(options);`,
  );
  const targets = await staticTargets(root);
  assert.deepEqual(
    targets.map((item) => item.application.id),
    ["static:package:.:module"],
  );
  const { graph } = targets[0]!;
  // The exposure reaches the command that the aliases and the spread of its options say, and the other command is a root as well.
  const endpoint = declared(graph, "endpoint")!.node;
  assert.equal(
    endpoint.sections?.find(({ name }) => name === "handler")?.entries[0]?.id,
    declared(graph, "create")?.node.id,
  );
  assert.ok(declared(graph, "alone"));
});

test("input getters override spreads and false for loops do not start apps", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "studio-getter-loop-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, "node_modules/@openknot-ts"), { recursive: true });
  for (const name of ["wire", "flow"]) {
    await symlink(
      new URL(`../../openknot-${name}`, import.meta.url).pathname,
      join(root, `node_modules/@openknot-ts/${name}`),
    );
  }
  await writeFile(
    join(root, "tsconfig.json"),
    JSON.stringify({ compilerOptions: { module: "nodenext", moduleResolution: "nodenext" }, include: ["*.ts"] }),
  );
  await writeFile(
    join(root, "main.ts"),
    `
import { runApplication, defineApplication } from "@openknot-ts/wire";
import { expose, command } from "@openknot-ts/flow";
const endpoint = expose({ handler: command()({ run: () => {} }) });
const old = { inputs: [endpoint] };
for (; false;) { runApplication(defineApplication({ inputs: [endpoint] })); }
runApplication(defineApplication({ ...old, get inputs() { return unknownInputs; } }));
`,
  );
  const apps = (await staticTargets(root)).filter((target) => target.application.id.startsWith("static:app:"));
  assert.equal(apps.length, 1);
  assert.deepEqual(apps[0]!.graph.inputs, []);
  assert.ok(apps[0]!.graph.problems.some(({ message }) => message.includes("cannot be resolved")));
  const nested = `import { runApplication, defineApplication } from "@openknot-ts/wire";
import { expose } from "@openknot-ts/flow";
const endpoint = expose({}); const base = { inputs: [endpoint] };
const later = { ...base, get inputs() { return unknownInputs; } };
runApplication(defineApplication({ ...base, ...later }));`;
  await writeFile(join(root, "main.ts"), nested);
  const graph = (await staticTargets(root)).find((target) => target.application.id.startsWith("static:app:"))!.graph;
  assert.deepEqual(graph.inputs, []);
  assert.ok(graph.problems.some(({ message }) => message.includes("cannot be resolved")));
  await writeFile(join(root, "main.ts"), nested.replace("...base, ...later", "...later, ...base"));
  const restored = (await staticTargets(root)).find((target) => target.application.id.startsWith("static:app:"))!.graph;
  assert.equal(restored.inputs?.length, 1);
});

test("default export retains identity on moving but not replacement", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "studio-default-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, "node_modules/@openknot-ts"), { recursive: true });
  await symlink(new URL("../../openknot-flow", import.meta.url).pathname, join(root, "node_modules/@openknot-ts/flow"));
  await writeFile(
    join(root, "tsconfig.json"),
    JSON.stringify({ compilerOptions: { module: "nodenext", moduleResolution: "nodenext" }, include: ["*.ts"] }),
  );
  const file = join(root, "main.ts");
  const source = 'import { expose } from "@openknot-ts/flow";\nexport default expose({});\n';
  const fetch = async () =>
    (await staticTargets(root)).find((target) => target.application.id.startsWith("static:package:"))!.graph;
  await writeFile(file, source);
  const first = await fetch();
  const selected = first.definitions.find((node) => node.kind === "expose")!;
  assert.ok(selected.location?.declaration);
  await writeFile(file, `\n\n${source}`);
  const moved = await fetch();
  const retained = sameNode(selected, first, moved);
  assert.equal(retained?.location?.line, 4);
});

test("router, composed exposures and factory parameters retain their declared relationships", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "studio-relations-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, "node_modules/@openknot-ts"), { recursive: true });
  for (const name of ["wire", "flow", "behavior"]) {
    await symlink(
      new URL(`../../openknot-${name}`, import.meta.url).pathname,
      join(root, `node_modules/@openknot-ts/${name}`),
    );
  }
  await symlink(
    new URL("../../openknot-plugs/trpc/trpc-router", import.meta.url).pathname,
    join(root, "node_modules/@openknot-ts/trpc-router"),
  );
  await writeFile(
    join(root, "tsconfig.json"),
    JSON.stringify({ compilerOptions: { module: "nodenext", moduleResolution: "nodenext" }, include: ["*.ts"] }),
  );
  await writeFile(
    join(root, "main.ts"),
    `
import { runApplication, defineApplication, providePlugs } from "@openknot-ts/wire";
import { command, query, expose } from "@openknot-ts/flow";
import { operation } from "@openknot-ts/behavior";
import { trpcRouter } from "@openknot-ts/trpc-router";
const op = operation({});
const makeQuery = () => query()({ requirements: { op }, run: () => {} });
const one = makeQuery(); const two = makeQuery();
const handler = command()({ run: () => {} });
const makeExposure = (handler: unknown, view: unknown) => expose({ handler, view });
const endpoint = makeExposure(handler, one);
const other = expose({ handler: two });
const endpoints = expose.compose({ endpoint, other });
const router = trpcRouter({ requirements: { endpoint }, routes: () => ({}) });
runApplication(defineApplication({ inputs: [endpoints], modules: [providePlugs([router])] }));
`,
  );
  const project = (await staticTargets(root)).find((item) => item.application.id.startsWith("static:app:"));
  assert.ok(project);
  const nodes = project.graph.definitions;
  const endpoint = nodes.find((node) => node.names.includes("endpoint"));
  const router = nodes.find((node) => node.names.includes("router"));
  assert.equal(router?.kind, "unit");
  assert.equal(router?.dependencies.find((edge) => edge.name === "endpoint")?.id, endpoint?.id);
  assert.ok(endpoint?.dependencies.find((edge) => edge.name === "handler")?.id);
  assert.ok(endpoint?.dependencies.find((edge) => edge.name === "view")?.id);
  const queries = nodes.filter((node) => node.kind === "query");
  assert.equal(queries.length, 2);
  const shared = queries.map((node) => node.dependencies.find((edge) => edge.name === "op")?.id);
  assert.ok(shared[0]);
  assert.equal(shared[0], shared[1]);
  assert.equal(nodes.filter((node) => node.kind === "operation").length, 1);
  await writeFile(
    join(root, "main.ts"),
    `
import { runApplication, defineApplication } from "@openknot-ts/wire";
import { command, expose } from "@openknot-ts/flow";
const handler = command()({ run: () => {} });
const endpoint = expose({ handler });
const config = { ports: [endpoint] };
runApplication(defineApplication({ inputs: config.ports }));
`,
  );
  const inputGraph = (await staticTargets(root)).find((item) => item.application.id.startsWith("static:app:"))!.graph;
  assert.ok(
    inputGraph.inputs?.some((id) => inputGraph.definitions.find((node) => node.id === id)?.names.includes("endpoint")),
  );
  const wire = await import("../../openknot-wire/dist/index.js");
  const flow = await import("../../openknot-flow/dist/index.js");
  await import("../../openknot-flow/dist/wire.js");
  const { trpcRouter } = await import("../../openknot-plugs/trpc/trpc-router/dist/index.js");
  const realHandler = flow.query()({ run: () => ({}) } as never);
  const realEndpoint = flow.expose({ handler: realHandler });
  const realRouter = trpcRouter({ requirements: { endpoint: realEndpoint }, routes: () => ({}) });
  const runtime = await wire.describeApplication(
    wire.defineApplication({
      inputs: [flow.expose.compose({ endpoint: realEndpoint })],
      modules: [wire.providePlugs([realRouter])],
    }),
  );
  const realExposure = runtime.definitions.find((node) => node.names.includes("endpoint"));
  const realUnit = runtime.definitions.find((node) => node.dependencies.some((edge) => edge.name === "endpoint"));
  assert.equal(realExposure?.kind, endpoint?.kind);
  assert.equal(realUnit?.kind, router?.kind);
  assert.equal(realUnit?.dependencies.find((edge) => edge.name === "endpoint")?.id, realExposure?.id);
});

test("mutated composition objects and arrays do not confirm their old initializers", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "studio-mutations-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, "node_modules/@openknot-ts"), { recursive: true });
  for (const name of ["wire", "flow"]) {
    await symlink(
      new URL(`../../openknot-${name}`, import.meta.url).pathname,
      join(root, `node_modules/@openknot-ts/${name}`),
    );
  }
  await writeFile(
    join(root, "tsconfig.json"),
    JSON.stringify({ compilerOptions: { module: "nodenext", moduleResolution: "nodenext" }, include: ["*.ts"] }),
  );
  await writeFile(
    join(root, "main.ts"),
    `
import { runApplication, defineApplication, unit } from "@openknot-ts/wire";
import { command, expose } from "@openknot-ts/flow";
const old = command()({}); const replacement = command()({});
const options = { handler: old }; const alias = options; alias.handler = replacement;
const escaped = { handler: old }; declare function change(value: unknown): void; change(escaped);
const requirements = { old }; change(requirements);
const consumer = unit({ requirements, factory: () => 1 });
const endpoint = expose(options); const other = expose(escaped); const inputs = [endpoint]; inputs.push(endpoint);
runApplication(defineApplication({ inputs: [endpoint, other, consumer], modules: inputs }));
`,
  );
  const graph = (await staticTargets(root)).find((target) => target.application.id.startsWith("static:app:"))!.graph;
  assert.ok(graph.problems.some(({ message }) => message.includes("options")));
  assert.ok(graph.problems.some(({ message }) => message.includes("inputs")));
  assert.ok(graph.problems.some(({ message }) => message.includes("escaped")));
  assert.ok(graph.problems.some(({ message }) => message.includes("requirements")));
  // The mutations leave `old` unconfirmed as what anything takes; it is declared, and so a node.
  assertUnconnected(graph, "old");
});

test("uncertain wrapper assignments and calls do not retain stale input ports", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "studio-uncertain-inputs-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, "node_modules/@openknot-ts"), { recursive: true });
  for (const name of ["wire", "flow"]) {
    await symlink(
      new URL(`../../openknot-${name}`, import.meta.url).pathname,
      join(root, `node_modules/@openknot-ts/${name}`),
    );
  }
  const file = join(root, "main.ts");
  const header = `import { runApplication, defineApplication } from "@openknot-ts/wire";
import { command, expose } from "@openknot-ts/flow";
const handler = command()({ run: () => {} }); const endpoint = expose({ handler });
const original = defineApplication({ inputs: [endpoint] });
`;
  for (const code of [
    "function boot(app: any, flag: boolean) { if (flag) app = unknownApp(); runApplication(app); } boot(original, Math.random() > 0.5);",
    "function boot(app: any, flag: boolean) { while (flag) { app = unknownApp(); break; } runApplication(app); } boot(original, Math.random() > 0.5);",
    "function boot(app: any) { change(app); runApplication(app); } boot(original);",
    "function boot(app: any) { function change() { app = unknownApp(); } change(); runApplication(app); } boot(original);",
    "const ports = [endpoint]; change(ports); const app = defineApplication({ inputs: ports }); runApplication(app);",
  ]) {
    await writeFile(file, header + code);
    const target = (await staticTargets(root)).find((item) => item.application.id.startsWith("static:app:"));
    assert.ok(target, code);
    assert.equal(target.graph.inputs?.length, 0, code);
    assert.ok(
      target.graph.problems.some(({ message }) => message.includes("cannot be resolved statically")),
      code,
    );
  }
});

test("wrapper invocations produce separate Apps identified by the application that each gives under their anchor", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "studio-wrapper-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, "node_modules/@openknot-ts"), { recursive: true });
  for (const name of ["wire", "flow"]) {
    await symlink(
      new URL(`../../openknot-${name}`, import.meta.url).pathname,
      join(root, `node_modules/@openknot-ts/${name}`),
    );
  }
  await writeFile(
    join(root, "tsconfig.json"),
    JSON.stringify({ compilerOptions: { module: "nodenext", moduleResolution: "nodenext" }, include: ["*.ts"] }),
  );
  const file = join(root, "main.ts");
  const header = `import { runApplication, defineApplication } from "@openknot-ts/wire";
import { command } from "@openknot-ts/flow";
const one = command()({}); const two = command()({});
const a = defineApplication({ inputs: [one] }); const b = defineApplication({ inputs: [two] });
const boot = (app: unknown) => runApplication(app);\n`;
  await writeFile(file, `${header}boot(a);\nboot(b);\n`);
  const projects = async () =>
    (await staticTargets(root)).filter((item) => item.application.id.startsWith("static:app:"));
  const first = await projects();
  assert.equal(first.length, 2);
  assert.deepEqual(
    first.map((target) => target.graph.definitions[0]?.names[0]),
    ["one", "two"],
  );
  for (const code of [
    "let start = runApplication; start(a); start = () => {};",
    "const service = { start(app: unknown) { return runApplication(app); } }; service.start(a);",
    "const service = { start: (app: unknown) => runApplication(app) }; service.start(a);",
    "function invoke(callback: () => unknown) { callback(); } invoke(() => boot(a));",
    'import * as wire from "@openknot-ts/wire"; const { ["runApplication"]: start } = wire; start(a);',
  ]) {
    await writeFile(file, `${header}\n${code}`);
    assert.equal((await projects()).length, 1, code);
  }
  await writeFile(file, `${header}\nfunction change(app: unknown) { app = b; runApplication(app); } change(a);`);
  const changedArgument = await projects();
  assert.ok(changedArgument[0]!.graph.definitions.some((node) => node.names.includes("two")));
  assertUnconnected(changedArgument[0]!.graph, "one");
  await writeFile(file, `${header}\nconst service = { start() { runApplication(a); } };`);
  assert.equal((await projects()).length, 0);
  await writeFile(
    file,
    `${header}\nfunction invoke(start: typeof runApplication) { return start(a); }\ninvoke(runApplication);`,
  );
  const passedApi = await projects();
  assert.equal(passedApi.length, 1);
  assert.ok(passedApi[0]!.graph.definitions.some((node) => node.names.includes("one")));
  await writeFile(
    file,
    `${header}\nasync function start() { const running = await runApplication(a); return running; }\nawait start();`,
  );
  const asyncProjects = await projects();
  assert.equal(asyncProjects.length, 1);
  assert.ok(asyncProjects[0]!.graph.definitions.some((node) => node.names.includes("one")));
  await writeFile(
    file,
    `${header}\nconst api = { launch: runApplication }; Object.assign(api, { launch: () => undefined }); api.launch(a);`,
  );
  assert.equal((await projects()).length, 0);
  await writeFile(file, `${header}boot(b);\nboot(a);\n`);
  const reordered = await projects();
  // Each start is named by the application that its call gives the wrapper, so reordering the calls keeps the ID of each and what it shows.
  const shown = (targets: typeof first) =>
    new Map(targets.map((target) => [target.application.id, target.graph.definitions[0]?.names[0]]));
  assert.deepEqual(shown(reordered), shown(first));
  assert.deepEqual(
    [...shown(first)],
    [
      ["static:app:main.ts:(module):a:1", "one"],
      ["static:app:main.ts:(module):b:1", "two"],
    ],
  );
  await writeFile(file, `${header}boot(a);\nboot(a);\n`);
  const ambiguous = await projects();
  assert.equal(ambiguous.length, 2);
  assert.equal(new Set(ambiguous.map((target) => target.application.id)).size, 2);
  await writeFile(
    file,
    `${header}\nfunction recursive(app: unknown) { if (Math.random()) recursive(app); return runApplication(app); }\nrecursive(a);`,
  );
  const recursive = await projects();
  assert.equal(recursive.length, 1);
  assert.ok(recursive[0]!.graph.problems.some(({ message }) => message.includes("recursion")));
  assert.ok(recursive[0]!.graph.problems.some(({ message }) => message.includes("control flow")));
});

test("static graph applies mutations only from runtime module loads", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "studio-runtime-graph-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, "node_modules/@openknot-ts"), { recursive: true });
  for (const name of ["wire", "flow"]) {
    await symlink(
      new URL(`../../openknot-${name}`, import.meta.url).pathname,
      join(root, `node_modules/@openknot-ts/${name}`),
    );
  }
  await writeFile(
    join(root, "ports.ts"),
    `import { command } from "@openknot-ts/flow"; export const action = command()({}); export const options = { handler: action };`,
  );
  await writeFile(
    join(root, "mutate.cts"),
    `import { options } from "./ports.js"; options.handler = undefined as never; export type T = number; export const marker = 1;`,
  );
  for (const entry of [
    { load: `import { type T } from "./mutate.cjs";`, verbatim: false, expected: true },
    { load: `import { type T } from "./mutate.cjs";`, verbatim: true, expected: false },
    { load: `export { type T } from "./mutate.cjs";`, verbatim: false, expected: true },
    { load: `export { type T } from "./mutate.cjs";`, verbatim: true, expected: false },
    { load: `export type { T } from "./mutate.cjs";`, verbatim: true, expected: true },
    { load: `function unused() { require("./mutate.cjs"); }`, verbatim: false, expected: true },
    { load: `import x = require("./mutate.cjs"); void x.marker;`, verbatim: false, expected: false },
  ]) {
    await writeFile(
      join(root, "tsconfig.json"),
      JSON.stringify({
        compilerOptions: { module: "nodenext", moduleResolution: "nodenext", verbatimModuleSyntax: entry.verbatim },
        include: ["*.ts", "*.cts"],
      }),
    );
    await writeFile(
      join(root, "main.ts"),
      `import { runApplication, defineApplication } from "@openknot-ts/wire"; import { expose } from "@openknot-ts/flow"; import { options } from "./ports.js"; ${entry.load} const endpoint = expose(options); runApplication(defineApplication({ modules: [endpoint] }));`,
    );
    const app = (await staticTargets(root)).find((item) => item.application.id.startsWith("static:app:"));
    assert.ok(app);
    assert.equal(declared(app.graph, "action")?.connected, entry.expected, entry.load + ` verbatim=${entry.verbatim}`);
  }
});

test("elided named imports do not mutate the selected ports", async (t) => {
  const root = await temporaryWorkspace(t, "studio-elided-import-");
  await writeFile(join(root, "package.json"), moduleManifest);
  await writeFile(
    join(root, "tsconfig.json"),
    JSON.stringify({
      compilerOptions: { module: "nodenext", verbatimModuleSyntax: false, noCheck: true, outDir: "dist" },
      include: ["*.ts"],
    }),
  );
  await writeFile(
    join(root, "ports.ts"),
    'import { expose, query } from "@openknot-ts/flow"; export const ports = { endpoint: expose({ handler: query()({ run: () => 1 }) }) };',
  );
  await writeFile(
    join(root, "mutate.ts"),
    'import { ports } from "./ports.js"; ports.endpoint = undefined as never; export const marker = 1;',
  );
  const tsc = fileURLToPath(new URL("../node_modules/typescript/bin/tsc", import.meta.url));
  for (const [load, removed] of [
    ['import { marker } from "./mutate.js";', true],
    ['import { marker } from "./mutate.js"; type Marker = typeof marker;', true],
    ['import { marker } from "./mutate.js"; { const marker = 2; void marker; }', true],
    ['import { marker } from "./mutate.js"; void marker;', false],
    ['import { marker } from "./mutate.js"; export { marker };', false],
    ['import "./mutate.js";', false],
  ] as const) {
    await writeFile(
      join(root, "main.ts"),
      `import { defineApplication, runApplication } from "@openknot-ts/wire"; import { ports } from "./ports.js"; ${load}
runApplication(defineApplication({ inputs: [ports.endpoint] }));`,
    );
    execFileSync(process.execPath, [tsc, "-p", root]);
    const emitted = await readFile(join(root, "dist/main.js"), "utf8");
    assert.equal(!emitted.includes("./mutate.js"), removed, load);
    const app = (await staticTargets(root)).find((item) => item.application.id.startsWith("static:app:"));
    assert.ok(app, load);
    assert.equal(
      app.graph.definitions.some((node) => node.kind === "expose" && !app.graph.unused?.includes(node.id)),
      removed,
      load,
    );
  }
});

test("Flow namespace excludes exports that originate in type-only imports", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "studio-type-barrel-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, "node_modules/@openknot-ts"), { recursive: true });
  for (const name of ["wire", "flow"]) {
    await symlink(
      new URL(`../../openknot-${name}`, import.meta.url).pathname,
      join(root, `node_modules/@openknot-ts/${name}`),
    );
  }
  await writeFile(
    join(root, "ports.ts"),
    `import { expose } from "@openknot-ts/flow"; export const endpoint = expose({}); export const active = expose({});`,
  );
  await writeFile(
    join(root, "barrel.ts"),
    `import type { endpoint } from "./ports.js"; export { endpoint }; export { active } from "./ports.js";`,
  );
  await writeFile(join(root, "barrel2.ts"), `export { endpoint as renamed, active } from "./barrel.js";`);
  await writeFile(
    join(root, "main.ts"),
    `import { defineApplication, runApplication } from "@openknot-ts/wire"; import { provideFlow } from "@openknot-ts/flow/wire"; import * as namespaceAlias from "./barrel2.js"; runApplication(defineApplication({ modules: [provideFlow([namespaceAlias])] }));`,
  );
  const app = (await staticTargets(root)).find((item) => item.application.id.startsWith("static:app:"));
  assert.ok(app);
  assert.ok(app.graph.definitions.some((node) => node.names.includes("active")));
  assertUnconnected(app.graph, "endpoint");
  assert.ok(!app.graph.definitions.some((node) => node.names.includes("renamed")));
  await writeFile(
    join(root, "main.ts"),
    `import { defineApplication, runApplication } from "@openknot-ts/wire"; import type { endpoint } from "./ports.js"; runApplication(defineApplication({ modules: [endpoint] }));`,
  );
  const direct = (await staticTargets(root)).find((item) => item.application.id.startsWith("static:app:"));
  assert.ok(direct);
  assertUnconnected(direct.graph, "endpoint");
});

test("discovery ignores unreachable and type-only Wire calls", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "studio-unreachable-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, "node_modules/@openknot-ts"), { recursive: true });
  await symlink(new URL("../../openknot-wire", import.meta.url).pathname, join(root, "node_modules/@openknot-ts/wire"));
  const file = join(root, "main.ts");
  const projects = async () =>
    (await staticTargets(root)).filter((item) => item.application.id.startsWith("static:app:"));
  for (const code of [
    'import type { runApplication } from "@openknot-ts/wire"; runApplication({});',
    'import { runApplication } from "@openknot-ts/wire"; if (0) runApplication({});',
    'import { runApplication } from "@openknot-ts/wire"; throw Error(); runApplication({});',
    'import { runApplication } from "@openknot-ts/wire"; { throw Error(); } runApplication({});',
    'import { runApplication } from "@openknot-ts/wire"; if (false) { runApplication({}); }',
    'import { runApplication } from "@openknot-ts/wire"; function boot() { throw Error(); runApplication({}); } boot();',
  ]) {
    await writeFile(file, code);
    assert.equal((await projects()).length, 0, code);
  }
  await writeFile(join(root, "barrel.ts"), 'export type { runApplication } from "@openknot-ts/wire";');
  await writeFile(file, 'import { runApplication } from "./barrel"; runApplication({});');
  assert.equal((await projects()).length, 0, "type-only re-export");
  await writeFile(
    file,
    'import { runApplication } from "@openknot-ts/wire"; function consume(value: unknown) {} function boot() { consume(runApplication({})); } boot();',
  );
  assert.equal((await projects()).length, 1);
  await writeFile(file, 'import { runApplication } from "@openknot-ts/wire"; if (Math.random()) runApplication({});');
  assert.ok((await projects())[0]!.graph.problems.some(({ message }) => message.includes("control flow")));
});

test("CommonJS discovery does not invent a missing Wire package", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "studio-missing-wire-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(
    join(root, "main.ts"),
    'const { runApplication } = require("@openknot-ts/wire"); runApplication({});',
  );
  assert.equal((await staticTargets(root)).filter((item) => item.application.id.startsWith("static:app:")).length, 0);
});

test("CommonJS require uses Wire's runtime export conditions", async (t) => {
  const root = await temporaryWorkspace(t, "studio-wire-require-conditions-");
  const supported = await temporaryWorkspace(t, "studio-wire-module-sync-");
  const wire = join(supported, "node_modules/@openknot-ts/wire");
  await rm(wire);
  await mkdir(wire);
  await symlink(fileURLToPath(new URL("../../openknot-wire/dist", import.meta.url)), join(wire, "dist"));
  await writeFile(
    join(wire, "package.json"),
    JSON.stringify({
      name: "@openknot-ts/wire",
      type: "module",
      exports: { ".": { types: "./dist/index.d.ts", node: { "module-sync": "./dist/index.js" } } },
    }),
  );
  assert.throws(() => createRequire(join(root, "main.cts"))("@openknot-ts/wire"), {
    code: "ERR_PACKAGE_PATH_NOT_EXPORTED",
  });
  assert.equal(typeof createRequire(join(supported, "main.cts"))("@openknot-ts/wire").runApplication, "function");
  for (const source of [
    'const { runApplication } = require("@openknot-ts/wire"); runApplication({});',
    'import wire = require("@openknot-ts/wire"); wire.runApplication({});',
  ]) {
    for (const [workspace, expected] of [
      [root, 0],
      [supported, 1],
    ] as const) {
      await writeFile(join(workspace, "main.cts"), source);
      const targets = await staticTargets(workspace);
      assert.equal(targets.filter((item) => item.application.id.startsWith("static:app:")).length, expected, source);
    }
  }
});

test("CommonJS destructuring confirms the installed Wire entry's export", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "studio-commonjs-wire-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const file = join(root, "main.ts");
  const entry = fileURLToPath(new URL("../../openknot-wire/dist/index.js", import.meta.url));
  await writeFile(file, `const { runApplication } = require(${JSON.stringify(entry)}); runApplication({});`);
  assert.equal((await staticTargets(root)).filter((item) => item.application.id.startsWith("static:app:")).length, 1);
  const pkg = join(root, "node_modules/@openknot-ts/wire");
  await mkdir(pkg, { recursive: true });
  await writeFile(
    join(pkg, "package.json"),
    JSON.stringify({
      name: "@openknot-ts/wire",
      type: "module",
      exports: { ".": { import: "./index.js", require: "./index.js" } },
    }),
  );
  await writeFile(join(pkg, "index.js"), "export const other = 1;");
  await writeFile(file, 'const { runApplication } = require("@openknot-ts/wire"); runApplication({});');
  assert.equal((await staticTargets(root)).filter((item) => item.application.id.startsWith("static:app:")).length, 0);
});

test("startup discovery resolves the callee at the point of invocation", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "studio-callee-order-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, "node_modules/@openknot-ts"), { recursive: true });
  await symlink(new URL("../../openknot-wire", import.meta.url).pathname, join(root, "node_modules/@openknot-ts/wire"));
  const file = join(root, "main.ts");
  const header = 'import { runApplication } from "@openknot-ts/wire"; const app = {}; const fake = () => {};\n';
  const cases: [string, number][] = [
    ["const api = { launch: runApplication, ...{ launch: fake } }; api.launch(app);", 0],
    ["const api = { ...{ launch: fake }, launch: runApplication }; api.launch(app);", 1],
    ["const api = { ...{ launch: runApplication } }; api.launch(app);", 1],
    ["const base = { launch: runApplication }; const api = { ...base }; api.launch(app);", 1],
    ["const api = { launch: runApplication, ...{} }; api.launch(app);", 1],
    [
      "declare const unknown: Record<string, any>; const api = { launch: runApplication, ...unknown }; api.launch(app);",
      0,
    ],
    [
      "const replacement = { launch: fake }; const api = { launch: runApplication, ...replacement }; api.launch(app);",
      0,
    ],
    ["function boot(start: any) { ({ start } = { start: fake }); start(app); } boot(runApplication);", 0],
    ["function boot(start: any) { start(app); ({ start } = { start: fake }); } boot(runApplication);", 1],
    ["const api = { launch: runApplication }; function change() { api.launch = fake; } change(); api.launch(app);", 0],
    ["const api = { launch: runApplication }; function change() { api.launch = fake; } api.launch(app); change();", 1],
    [
      "const api = { launch: runApplication }; const change = () => { api.launch = fake; }; change(); api.launch(app);",
      0,
    ],
    [
      "const api = { launch: runApplication }; function change() { api.launch = fake; } function boot() { api.launch(app); } change(); boot();",
      0,
    ],
    [
      "const api = { launch: runApplication }; function change() { api.launch = fake; } function boot() { api.launch(app); } boot(); change();",
      1,
    ],
  ];
  for (const [code, count] of cases) {
    await writeFile(file, header + code);
    const projects = (await staticTargets(root)).filter((item) => item.application.id.startsWith("static:app:"));
    assert.equal(projects.length, count, code);
  }
});

test("a Wire internal namesake is not the public startup export", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "studio-wire-export-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const pkg = join(root, "node_modules/@openknot-ts/wire");
  await mkdir(pkg, { recursive: true });
  await writeFile(join(root, "package.json"), moduleManifest);
  await writeFile(
    join(pkg, "package.json"),
    JSON.stringify({
      name: "@openknot-ts/wire",
      type: "module",
      exports: { ".": { types: "./index.d.ts" }, "./internal": { types: "./internal.d.ts" } },
    }),
  );
  await writeFile(join(pkg, "index.d.ts"), 'export { runApplication } from "./public.js";');
  await writeFile(join(pkg, "public.d.ts"), "export declare function runApplication(value: unknown): void;");
  await writeFile(join(pkg, "internal.d.ts"), "export declare function runApplication(value: unknown): void;");
  await writeFile(
    join(root, "main.ts"),
    'import { runApplication } from "@openknot-ts/wire/internal"; runApplication({});',
  );
  assert.equal((await staticTargets(root)).filter((item) => item.application.id.startsWith("static:app:")).length, 0);
});

test("a callback reference does not consume an independent Flow root", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "studio-callback-roots-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, "node_modules/@openknot-ts"), { recursive: true });
  await symlink(new URL("../../openknot-flow", import.meta.url).pathname, join(root, "node_modules/@openknot-ts/flow"));
  await writeFile(
    join(root, "main.ts"),
    'import { command } from "@openknot-ts/flow"; const first = command()({}); const second = command()({ execute: () => first });',
  );
  const targets = (await staticTargets(root)).filter((item) => item.application.id.startsWith("static:package:"));
  assert.equal(targets.length, 1);
  assert.ok(targets[0]!.graph.definitions.some((node) => node.names.includes("first")));
  assert.ok(targets[0]!.graph.definitions.some((node) => node.names.includes("second")));
});

test("workspace declaration maps only locate the source module, which is read as it is", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "studio-declaration-map-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const pkg = join(root, "lib");
  await mkdir(join(pkg, "src"), { recursive: true });
  await mkdir(join(pkg, "dist"), { recursive: true });
  await mkdir(join(root, "node_modules/@openknot-ts"), { recursive: true });
  await symlink(new URL("../../openknot-wire", import.meta.url).pathname, join(root, "node_modules/@openknot-ts/wire"));
  await symlink(pkg, join(root, "node_modules/workspace-lib"));
  await writeFile(
    join(root, "tsconfig.json"),
    JSON.stringify({ compilerOptions: { module: "nodenext", moduleResolution: "nodenext" }, include: ["**/*.ts"] }),
  );
  await writeFile(join(pkg, "package.json"), packageManifest({ name: "workspace-lib", types: "dist/index.d.ts" }));
  const source = join(pkg, "src/index.ts");
  await writeFile(
    source,
    'export const part = unit({ factory: () => 1 });\nimport { unit } from "@openknot-ts/wire";\n',
  );
  await writeFile(join(pkg, "dist/index.d.ts"), "export const part: unknown;\n//# sourceMappingURL=index.d.ts.map");
  await writeFile(
    join(pkg, "dist/index.d.ts.map"),
    JSON.stringify({ version: 3, sources: ["../src/index.ts"], names: [], mappings: "aAAa" }),
  );
  await writeFile(
    join(root, "main.ts"),
    'import { runApplication, defineApplication } from "@openknot-ts/wire"; import { part } from "workspace-lib"; runApplication(defineApplication({ inputs: [part] }));',
  );
  const graph = async () =>
    (await staticTargets(root)).find((item) => item.application.id.startsWith("static:app:"))!.graph;
  assert.equal((await graph()).definitions.find((node) => node.names.includes("part"))?.location?.file, source);
  await writeFile(join(pkg, "dist/index.d.ts"), "export const part: unknown;\n");
  const placed = await graph();
  assert.ok(placed.definitions.every((node) => node.location?.file !== source || !connected(placed, node)));
  await writeFile(join(pkg, "dist/index.d.ts"), "export const part: unknown;\n//# sourceMappingURL=index.d.ts.map");
  // Neither the modification times nor the positions of the map matter: the module is read as it is now.
  const future = new Date(Date.now() + 10_000);
  await utimes(source, future, future);
  await writeFile(
    source,
    '// moved\n\nimport { unit } from "@openknot-ts/wire";\nexport const part = unit({ factory: () => 2 });\n',
  );
  const current = (await graph()).definitions.find((node) => node.names.includes("part"));
  assert.equal(current?.location?.file, source);
  assert.equal(current.location.line, 4);
  // A map that names a module without that declaration leaves the edge open.
  await writeFile(
    source,
    'import { unit } from "@openknot-ts/wire";\nexport const other = unit({ factory: () => 2 });\n',
  );
  const missing = await graph();
  assert.ok(!missing.definitions.some((node) => node.names.includes("part")));
  assert.ok(missing.problems.some(({ message }) => message.includes("part")));
});

test("refresh retains a unique static declaration moved to another line", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "studio-move-declaration-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, "node_modules/@openknot-ts"), { recursive: true });
  await symlink(new URL("../../openknot-flow", import.meta.url).pathname, join(root, "node_modules/@openknot-ts/flow"));
  const file = join(root, "main.ts");
  const source = 'import { command } from "@openknot-ts/flow";\nconst job = command()({});\n';
  await writeFile(file, source);
  const before = (await staticTargets(root)).find((item) => item.application.id.startsWith("static:package:"))!.graph;
  await writeFile(file, `\n\n${source}`);
  const after = (await staticTargets(root)).find((item) => item.application.id.startsWith("static:package:"))!.graph;
  const selected = sameNode(before.definitions[0]!, before, after);
  assert.equal(selected?.location?.line, before.definitions[0]!.location!.line + 2);
});

test("refresh distinguishes same-named declarations in different function scopes", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "studio-scoped-declaration-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, "node_modules/@openknot-ts"), { recursive: true });
  for (const name of ["flow", "wire"]) {
    await symlink(
      new URL(`../../openknot-${name}`, import.meta.url).pathname,
      join(root, `node_modules/@openknot-ts/${name}`),
    );
  }
  const file = join(root, "main.ts");
  const header =
    'import { command } from "@openknot-ts/flow"; import { runApplication, defineApplication } from "@openknot-ts/wire";\n';
  const first = "const first = () => { const job = command()({}); return job; };\n";
  const second = "const second = () => { const job = command()({}); return job; };\n";
  const graph = async () =>
    (await staticTargets(root)).find((item) => item.application.id.startsWith("static:app:"))!.graph;
  await writeFile(file, `${header}${first}${second}runApplication(defineApplication({ inputs: [first()] }));`);
  const before = await graph();
  const job = before.definitions.find((node) => node.names.includes("job"))!;
  assert.ok(job.location?.declaration);
  await writeFile(file, `\n\n${header}${first}${second}runApplication(defineApplication({ inputs: [first()] }));`);
  const moved = await graph();
  assert.equal(sameNode(job, before, moved)?.location?.line, job.location!.line + 2);
  await writeFile(file, `${header}${first}${second}runApplication(defineApplication({ inputs: [second()] }));`);
  const otherScope = await graph();
  assert.equal(sameNode(job, before, otherScope), undefined);
  await writeFile(file, `${header}${second}runApplication(defineApplication({ inputs: [second()] }));`);
  const replaced = await graph();
  assert.ok(replaced.definitions.find((node) => node.names.includes("job"))?.location?.declaration);
  assert.equal(sameNode(job, before, replaced), undefined);
});

test("requiredBy traverses modules and providePlugs follows a plug factory", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "studio-modules-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, "node_modules/@openknot-ts"), { recursive: true });
  await symlink(new URL("../../openknot-wire", import.meta.url).pathname, join(root, "node_modules/@openknot-ts/wire"));
  await writeFile(
    join(root, "main.ts"),
    `import { runApplication, defineApplication, requiredBy, composeModule, providePlugs, plug, unit } from "@openknot-ts/wire";
const port = unit({ factory: () => 1 });
const makePlug = () => plug({ port, bind: () => 1 });
runApplication(defineApplication({ modules: [requiredBy(composeModule({ providers: { port } })), providePlugs([makePlug()])] }));`,
  );
  const graph = (await staticTargets(root)).find((item) => item.application.id.startsWith("static:app:"))!.graph;
  assert.ok(graph.definitions.some((node) => node.kind === "plug"));
  assert.ok(graph.definitions.some((node) => node.names.includes("port")));
});

test("unknown computed options cannot confirm an override", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "studio-overrides-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, "node_modules/@openknot-ts"), { recursive: true });
  await symlink(new URL("../../openknot-wire", import.meta.url).pathname, join(root, "node_modules/@openknot-ts/wire"));
  await writeFile(
    join(root, "main.ts"),
    `import { runApplication, defineApplication, unit, override } from "@openknot-ts/wire";
const dep = unit({ factory: () => 1 });
declare const key: string;
runApplication(defineApplication({ inputs: [dep] }), { overrides: [override(dep, 3)], [key]: [] });`,
  );
  const graph = (await staticTargets(root)).find((item) => item.application.id.startsWith("static:app:"))!.graph;
  assert.notEqual(graph.definitions.find((node) => node.names.includes("dep"))?.binding, "override");
  assert.ok(graph.problems.some(({ message }) => message.includes("[key]")));
});

test("standalone factory calls exclude unrelated properties and policies", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "studio-standalone-factories-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, "node_modules/@openknot-ts"), { recursive: true });
  for (const name of ["flow", "behavior"]) {
    await symlink(
      new URL(`../../openknot-${name}`, import.meta.url).pathname,
      join(root, `node_modules/@openknot-ts/${name}`),
    );
  }
  await writeFile(
    join(root, "main.ts"),
    `import { command } from "@openknot-ts/flow";
import { operation } from "@openknot-ts/behavior";
import { guard } from "@openknot-ts/flow";
const makeCommand = () => command()({});
export const job = makeCommand();
const policy = guard()({});
const features = { action: operation({}), task: makeCommand() };`,
  );
  // The command that the factory makes is the root of the package. What a property holds, and a policy, are no root, so no
  // Behavior of the package is told by them.
  const targets = await staticTargets(root);
  assert.deepEqual(
    targets.map((item) => item.application.id),
    ["static:package:.:module"],
  );
  assert.ok(targets[0]!.graph.definitions.some((node) => node.kind === "command" && node.names.includes("job")));
});

test("explicit Flow and Behavior roots retain selected declarations", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "studio-roots-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, "node_modules/@openknot-ts"), { recursive: true });
  for (const name of ["flow", "behavior"]) {
    await symlink(
      new URL(`../../openknot-${name}`, import.meta.url).pathname,
      join(root, `node_modules/@openknot-ts/${name}`),
    );
  }
  await writeFile(
    join(root, "main.ts"),
    `
import { command, expose, guard } from "@openknot-ts/flow";
import { provideFlow } from "@openknot-ts/flow/wire";
import { operation } from "@openknot-ts/behavior";
import { provideBehavior } from "@openknot-ts/behavior/wire";
const unrelated = guard()({});
const job = command()({});
const action = operation({});
export const flows = provideFlow([expose({ handler: job })]);
export const behaviors = provideBehavior([action]);
`,
  );
  const targets = await staticTargets(root);
  assert.equal(targets.length, 2);
  assert.ok(
    targets
      .find((item) => declarationOf(item.application) === "flows")
      ?.graph.definitions.some((node) => node.names.includes("job")),
  );
  assert.ok(
    targets
      .find((item) => declarationOf(item.application) === "behaviors")
      ?.graph.definitions.some((node) => node.names.includes("action")),
  );
  for (const item of targets) {
    assertUnconnected(item.graph, "unrelated");
  }
});

test("selected roots follow declared unit of work hooks and model capabilities", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "studio-uow-capabilities-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, "node_modules/@openknot-ts"), { recursive: true });
  for (const name of ["wire", "flow", "behavior"]) {
    await symlink(
      new URL(`../../openknot-${name}`, import.meta.url).pathname,
      join(root, `node_modules/@openknot-ts/${name}`),
    );
  }
  await writeFile(
    join(root, "main.ts"),
    `
import { defineApplication, runApplication } from "@openknot-ts/wire";
import { command, expose, hook, unitOfWork } from "@openknot-ts/flow";
import { capability, model } from "@openknot-ts/behavior";
const stamp = capability()({ name: "stamp", fields: [] });
const Item = model({ invariants: {}, capabilities: [stamp] });
const audit = hook()({ run() {} });
const unused = hook()({ run() {} });
const phases = { beforeCommit: [audit] };
const database = unitOfWork({ hooks: phases });
const action = command()({ unitOfWork: database, requirements: { Item }, run() {} });
const endpoint = expose({ handler: action });
declare const runtimeOptions: object;
const uncertainAction = command()({ run() {}, ...runtimeOptions });
const uncertainEndpoint = expose({ handler: uncertainAction });
runApplication(defineApplication({ inputs: [endpoint, uncertainEndpoint] }));`,
  );
  const result = (await applicationGraph(root)).structuredContent;
  assert.ok("descriptionGraph" in result);
  const containerGraph = (await flowGraph(root)).containers?.[0]?.graph;
  assert.ok(containerGraph);
  const nodes = containerGraph.definitions;
  const action = nodes.find((node) => node.kind === "command")!;
  const database = nodes.find((node) => node.kind === "unit-of-work")!;
  const audit = nodes.find((node) => node.kind === "flow-hook")!;
  const model = nodes.find((node) => node.kind === "model")!;
  const capability = nodes.find((node) => node.kind === "capability")!;
  assert.equal(action.dependencies.find((edge) => edge.name === "unitOfWork")?.id, database.id);
  assert.equal(database.dependencies.find((edge) => edge.name === "hooks.beforeCommit")?.id, audit.id);
  assert.equal(model.dependencies.find((edge) => edge.name === "capabilities")?.id, capability.id);
  assert.ok([database, audit, model, capability].every((node) => node.location?.file === join(root, "main.ts")));
  assert.ok(nodes.some((node) => node.names.includes("unused")));
  const uncertainEndpoint = nodes.find((node) => node.names.includes("uncertainEndpoint"));
  const uncertain = nodes.find(
    (node) => node.id === uncertainEndpoint?.dependencies.find((edge) => edge.name === "handler")?.id,
  );
  assert.ok(uncertain);
  assert.ok(!uncertain.dependencies.some((edge) => edge.name === "unitOfWork" && edge.id !== undefined));
  assert.ok(containerGraph.problems.some(({ message }) => message.includes("runtimeOptions")));
});

test("TypeScript declaration maps locate CTS and MTS source declarations", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "studio-ts-emit-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  for (const ext of ["cts", "mts"]) {
    const pkg = join(root, ext);
    await mkdir(join(pkg, "src"), { recursive: true });
    await mkdir(join(pkg, "node_modules/@openknot-ts"), { recursive: true });
    await symlink(
      new URL("../../openknot-flow", import.meta.url).pathname,
      join(pkg, "node_modules/@openknot-ts/flow"),
    );
    const source = join(pkg, `src/index.${ext}`);
    const load =
      ext === "cts" ? `const { command } = ${commonJsApi("flow")};` : 'import { command } from "@openknot-ts/flow";';
    await writeFile(source, `${load}\n\nexport const job = command()({ run() {} });\n`);
    execFileSync(
      process.execPath,
      [
        fileURLToPath(new URL("../node_modules/typescript/bin/tsc", import.meta.url)),
        "--declaration",
        "--declarationMap",
        "--noCheck",
        "--outDir",
        join(pkg, "dist"),
        source,
      ],
      { cwd: pkg },
    );
    await writeFile(
      join(pkg, "package.json"),
      packageManifest({ name: `mapped-${ext}`, exports: { ".": { types: `./dist/index.d.${ext}` } } }),
    );
    if (ext === "cts") {
      assert.equal(commonJsExportTypes(join(pkg, "dist/index.cjs")).job, "object");
    }
    // The package is the target, whatever its `exports` say, and its declaration is the source that the compiler maps it to.
    const target = (await staticTargets(pkg, undefined, null)).find(
      (item) => item.application.name === `mapped-${ext}`,
    );
    assert.ok(target, ext);
    assert.equal(target.application.file, "package.json");
    assert.equal(target.graph.definitions.find((node) => node.names.includes("job"))?.location?.file, source);
    assert.equal(target.graph.definitions.find((node) => node.names.includes("job"))?.location?.line, 3);
  }
});

test("two startups retain distinct overrides and reject the old definition ID", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "studio-started-definition-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, "node_modules/@openknot-ts"), { recursive: true });
  await symlink(new URL("../../openknot-wire", import.meta.url).pathname, join(root, "node_modules/@openknot-ts/wire"));
  await symlink(new URL("../../openknot-flow", import.meta.url).pathname, join(root, "node_modules/@openknot-ts/flow"));
  await writeFile(
    join(root, "definition.ts"),
    `import { defineApplication, unit } from "@openknot-ts/wire";
import { expose } from "@openknot-ts/flow";
export const endpoint = expose({});
export const dependency = unit({ factory: () => 1 });
export const app = defineApplication({ inputs: [endpoint], modules: [dependency] });`,
  );
  await writeFile(
    join(root, "main.ts"),
    `import { runApplication, override } from "@openknot-ts/wire";
import { app as base, dependency } from "./definition.ts";
const boot = (value: unknown, replacement: unknown) => runApplication(value, { overrides: [override(dependency, replacement)] });
boot(base, 1); boot(base, 2); runApplication(base, { overrides: [{ target: dependency, value: 3 }] });`,
  );
  const result = (await applicationGraph(root)).structuredContent;
  assert.ok("descriptionGraph" in result && result.descriptionGraph);
  const startups = (await flowGraph(root)).containers ?? [];
  assert.equal(startups.length, 3);
  const values: string[] = [];
  for (const startup of startups) {
    const dependency = startup.graph.definitions.find((node) => node.names.includes("dependency"));
    assert.equal(dependency?.binding, "override");
    assert.ok(dependency?.overrideValue);
    values.push(dependency.overrideValue);
  }
  assert.deepEqual(values.sort(), ["1", "2", "3"]);
  const wire = await import("../../openknot-wire/dist/index.js");
  const dependency = wire.unit({ factory: () => 0 });
  const definition = wire.defineApplication({ modules: [dependency] });
  for (const value of [1, 2, 3]) {
    const app = await wire.runApplication(definition, {
      overrides: [value === 3 ? { target: dependency, value } : wire.override(dependency, value)],
    });
    try {
      assert.equal(app.resolve(dependency), value);
    } finally {
      await app.stop();
    }
  }
  assert.ok(!result.applications.some((item) => item.id === "definition.ts:app"));
  const explicit = (await applicationGraph(root, "definition.ts:app")).structuredContent;
  assert.equal("selectionMissing" in explicit && explicit.selectionMissing, true);
});

test("unrelated resources do not alter a selected startup graph", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "studio-unrelated-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, "node_modules/@openknot-ts"), { recursive: true });
  await symlink(new URL("../../openknot-wire", import.meta.url).pathname, join(root, "node_modules/@openknot-ts/wire"));
  await symlink(new URL("../../openknot-flow", import.meta.url).pathname, join(root, "node_modules/@openknot-ts/flow"));
  await writeFile(
    join(root, "main.ts"),
    `import { runApplication, defineApplication, unit } from "@openknot-ts/wire";
import { expose } from "@openknot-ts/flow";
const endpoint = expose({});
const used = unit({ factory: () => 1 });
runApplication(defineApplication({ inputs: [endpoint], modules: [used] }));`,
  );
  const before = (await applicationGraph(root)).structuredContent;
  const beforeContainer = (await flowGraph(root)).containers[0]?.graph;
  await writeFile(
    join(root, "unrelated.ts"),
    `import { unit } from "@openknot-ts/wire";\n${Array.from({ length: 1000 }, (_, i) => `const item${i} = unit({ factory: () => ${i} });`).join("\n")}`,
  );
  const after = (await applicationGraph(root)).structuredContent;
  assert.deepEqual(after.applications, before.applications);
  assert.ok("descriptionGraph" in before && "descriptionGraph" in after);
  const afterContainer = (await flowGraph(root)).containers[0]?.graph;
  assert.ok(beforeContainer && afterContainer);
  // The declarations are nodes, which come after the nodes that the application reaches and leave them as they were.
  assert.equal(afterContainer.definitions.length, beforeContainer.definitions.length + 1000);
  assert.deepEqual(
    afterContainer.definitions.slice(0, beforeContainer.definitions.length),
    beforeContainer.definitions,
  );
  assert.deepEqual(afterContainer.inputs, beforeContainer.inputs);
  assert.deepEqual(afterContainer.composition, beforeContainer.composition);
});

test("declaration maps resolve re-exported workspace wrapper functions", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "studio-mapped-wrapper-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const pkg = join(root, "lib");
  await mkdir(join(pkg, "src"), { recursive: true });
  await mkdir(join(pkg, "dist"), { recursive: true });
  await mkdir(join(root, "node_modules/@openknot-ts"), { recursive: true });
  await symlink(new URL("../../openknot-wire", import.meta.url).pathname, join(root, "node_modules/@openknot-ts/wire"));
  await symlink(pkg, join(root, "node_modules/workspace-lib"));
  await writeFile(
    join(root, "tsconfig.json"),
    JSON.stringify({ compilerOptions: { module: "nodenext", moduleResolution: "nodenext" }, include: ["**/*.ts"] }),
  );
  await writeFile(join(pkg, "package.json"), packageManifest({ name: "workspace-lib", types: "dist/index.d.ts" }));
  await writeFile(
    join(pkg, "src/wrapper.ts"),
    'export function make() { return defineApplication({ inputs: [] }); }\nimport { defineApplication } from "@openknot-ts/wire";',
  );
  await writeFile(
    join(pkg, "dist/wrapper.d.ts"),
    "export declare function make(): unknown;\n//# sourceMappingURL=wrapper.d.ts.map",
  );
  await writeFile(
    join(pkg, "dist/wrapper.d.ts.map"),
    JSON.stringify({ version: 3, sources: ["../src/wrapper.ts"], names: [], mappings: "wBAAgB" }),
  );
  await writeFile(join(pkg, "dist/index.d.ts"), 'export { make as create } from "./wrapper.js";');
  await writeFile(
    join(root, "main.ts"),
    'import { runApplication } from "@openknot-ts/wire"; import { create as alias } from "workspace-lib"; runApplication(alias());',
  );
  const target = (await staticTargets(root)).find((item) => item.application.id.startsWith("static:app:"));
  assert.ok(target);
  assert.ok(!target.graph.problems.some(({ message }) => message.includes("alias()")));
});

test("the Modular startup App resolves workspace imports to source definitions", async () => {
  const root = fileURLToPath(new URL("../../example/modular", import.meta.url));
  const target = (await staticTargets(root)).find(
    (item) => item.application.file === "container/src/serve.ts" && item.application.id.startsWith("static:app:"),
  );
  assert.ok(target);
  const exposure = target.graph.definitions.find((node) => node.names.includes("createRoleExposure"));
  assert.ok(exposure);
  assert.equal(exposure.kind, "expose");
  assert.equal(
    target.graph.definitions
      .find((node) => node.names.includes("trpcRouter"))
      ?.dependencies.find((edge) => edge.name === "createRoleExposure")?.id,
    exposure.id,
  );
  assert.equal(exposure.location?.file, join(root, "app/flow/src/exposures.ts"));
  const { application } = await import("../../example/modular/container/src/application.ts");
  const { describeApplication } = await import("../../openknot-wire/dist/index.js");
  const runtime = await describeApplication(application);
  const described = runtime.definitions.find((node) => node.names.includes("createRoleExposure"));
  assert.equal(described?.kind, exposure.kind);
  assert.equal(described?.binding, "implementation");
  assert.equal(exposure.binding, "unknown");
  const database = target.graph.definitions.find((node) => node.names.includes("database"));
  assert.equal(database?.kind, runtime.definitions.find((node) => node.names.includes("database"))?.kind);
  assert.equal(database?.location?.file, join(root, "plugs/io/src/database.ts"));
  const transaction = target.graph.definitions.find((node) => node.names.includes("transaction"));
  const runtimeTransaction = runtime.definitions.find((node) => node.names.includes("transaction"));
  assert.equal(transaction?.dependencies.find((edge) => edge.name === "database")?.id, database?.id);
  assert.equal(
    runtimeTransaction?.dependencies.find((edge) => edge.name === "database")?.id,
    runtime.definitions.find((node) => node.names.includes("database"))?.id,
  );
  assert.equal(transaction?.location?.file, join(root, "plugs/io/src/database.ts"));
});

test("the Quick Start startup App resolves local source definitions", async () => {
  const root = fileURLToPath(new URL("../../example/quick-start", import.meta.url));
  const target = (await staticTargets(root)).find(
    (item) => item.application.file === "src/index.ts" && item.application.id.startsWith("static:app:"),
  );
  assert.ok(target);
  const work = target.graph.definitions.find(
    (node) => node.kind === "unit-of-work" && node.names.includes("defaultUnitOfWork"),
  );
  const binding = target.graph.definitions.find((node) => node.kind === "plug" && node.names.includes("unitOfWork"));
  const handler = target.graph.definitions.find(
    (node) => node.kind === "command" && node.names.includes("createRoleCommand"),
  );
  assert.ok(work && binding && handler);
  assert.equal(handler.location?.file, join(root, "src/app/flow/commands.ts"));
  assert.equal(handler.location?.line, 9);
  assert.equal(handler.location?.declaration, JSON.stringify(["[]", "createRoleCommand"]));
  assert.equal(handler.dependencies.find((edge) => edge.name === "unitOfWork")?.id, work.id);
  assert.ok(binding.references.includes(work.id));
  assert.ok(binding.dependencies.find((edge) => edge.name === "transaction")?.id);
  assert.equal(work.binding, "unknown");
  const role = target.graph.definitions.find((node) => node.kind === "model" && node.names.includes("Role"));
  const log = target.graph.definitions.find((node) => node.kind === "model" && node.names.includes("Log"));
  const writer = target.graph.definitions.find(
    (node) => node.kind === "writer" && node.names.includes("saveRoleWriter"),
  );
  assert.ok(role && log && writer);
  assert.equal(writer.dependencies.find((edge) => edge.name === "model")?.id, role.id);
  const capability = target.graph.definitions.find(
    (node) => node.kind === "capability" && node.names.includes("versioning"),
  );
  assert.ok(capability);
  assert.ok(role.dependencies.some((edge) => edge.name === "capabilities" && edge.id === capability.id));
  const exposure = target.graph.definitions.find((node) => node.names.includes("createRoleExposure"));
  assert.ok(exposure);
  assert.equal(
    target.graph.definitions
      .find((node) => node.names.includes("trpcRouter"))
      ?.dependencies.find((edge) => edge.name === "createRoleExposure")?.id,
    exposure.id,
  );
  const { application } = await import("../../example/quick-start/src/container/application.ts");
  const { describeApplication } = await import("../../openknot-wire/dist/index.js");
  const runtime = await describeApplication(application);
  const described = runtime.definitions.find((node) => node.names.includes("createRoleExposure"));
  assert.equal(exposure.kind, described?.kind);
  assert.equal(described?.binding, "implementation");
  assert.equal(exposure.binding, "unknown");
  assert.equal(exposure.location?.file, join(root, "src/app/flow/exposures.ts"));
  const groups = compositionGroups(target.graph);
  const listener = target.graph.definitions.find((node) => node.names.includes("roleChangedListener"));
  const adapter = target.graph.definitions.find((node) => node.names.includes("roleEvents"));
  assert.ok(listener && adapter);
  assert.ok(adapter.references.includes(listener.id));
  assert.ok(
    groups
      .find((group) => group.kind === "listeners")
      ?.branches.find((branch) => branch.node.id === listener.id)
      ?.children.some((branch) => branch.node.id === adapter.id && branch.relation === "adapter"),
  );
});

test("graph discovers a factory App alongside standalone flow and behavior without loading workspace code", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "studio-static-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const scope = join(root, "node_modules/@openknot-ts");
  await mkdir(scope, { recursive: true });
  for (const name of ["wire", "flow", "behavior"]) {
    await symlink(new URL(`../../openknot-${name}`, import.meta.url).pathname, join(scope, name));
  }
  await writeFile(
    join(root, "tsconfig.json"),
    JSON.stringify({
      compilerOptions: { module: "nodenext", moduleResolution: "nodenext", allowImportingTsExtensions: true },
      include: ["*.ts"],
    }),
  );
  await writeFile(
    join(root, "barrel.ts"),
    'export { runApplication as start, defineApplication as define, override } from "@openknot-ts/wire";',
  );
  await writeFile(
    join(root, "main.ts"),
    `
import { start as launch, define, override } from "./barrel.ts";
import { optional as maybeDependency } from "@openknot-ts/wire";
import { command, expose, guard } from "@openknot-ts/flow";
import { operation } from "@openknot-ts/behavior";
import { writeFileSync } from "node:fs";
writeFileSync(${JSON.stringify(join(root, "side-effect"))}, "executed");
const action = operation({});
const requirements = { action };
const handler = command()({ requirements: { ...requirements, maybe: maybeDependency(action) }, run: () => {} });
const policy = guard()({});
const guardAlias = policy;
const guards = { policy: guardAlias };
const exposure = expose({ handler, guards });
const base = { inputs: [exposure] };
const make = (inputs: unknown[], modules: unknown[]) => define({ ...base, inputs: [...inputs], modules: [...modules] });
const factoryAlias = make;
declare const runtimeModules: unknown[];
const overrides = [override(handler, {})];
launch(factoryAlias([exposure], runtimeModules), { ["overrides"]: overrides });
`,
  );
  const result = (await applicationGraph(root)).structuredContent;
  assert.equal(existsSync(join(root, "side-effect")), false);
  const apps = result.applications;
  // The package declares commands and an operation: it is one Flow, and not a Behavior or App besides.
  assert.deepEqual(
    apps.map((item) => item.id),
    ["static:package:.:module"],
  );
  const flow = apps[0]!;
  assert.equal("kind" in result && result.kind, "flow");
  const flowContainers = (await flowGraph(root)).containers;
  assert.equal(flowContainers.length, 1);
  const graph = flowContainers[0]!.graph;
  assert.ok(graph.definitions.some((node) => node.kind === "command" && node.binding === "override"));
  assert.ok(graph.definitions.some((node) => node.kind === "operation"));
  assert.ok(graph.definitions.some((node) => node.dependencies.some((edge) => edge.name === "action" && edge.id)));
  assert.ok(
    graph.definitions.some((node) =>
      node.dependencies.some((edge) => edge.name === "maybe" && edge.optional && edge.id),
    ),
  );
  assert.ok(graph.problems.some(({ message }) => message.includes("runtimeModules")));
  const flowResult = (await applicationGraph(root, flow.id)).structuredContent;
  assert.equal("kind" in flowResult && flowResult.kind, "flow");
  const selectedFlowGraph = (flowResult as { descriptionGraph: Graph }).descriptionGraph;
  const command = selectedFlowGraph.definitions.find((node) => node.kind === "command");
  assert.ok(command);
  assert.ok(command.location?.file.endsWith("main.ts"));
  assert.ok(command.dependencies.some((edge) => edge.name === "action" && edge.id));
  const exposureNode = selectedFlowGraph.definitions.find((node) => node.kind === "expose");
  assert.ok(exposureNode);
  assert.ok(exposureNode.dependencies.some((edge) => edge.name === "handler" && edge.id));
  assert.equal(exposureNode.references.length, 1);
  assert.ok(selectedFlowGraph.definitions.some((node) => node.kind === "operation" && node.location));
});

test("static targets preserve invocation identity, property precedence and stable identifiers", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "studio-regressions-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const scope = join(root, "node_modules/@openknot-ts");
  await mkdir(scope, { recursive: true });
  for (const name of ["wire", "flow", "behavior"]) {
    await symlink(new URL(`../../openknot-${name}`, import.meta.url).pathname, join(scope, name));
  }
  await writeFile(
    join(root, "tsconfig.json"),
    JSON.stringify({
      compilerOptions: { module: "nodenext", moduleResolution: "nodenext", allowImportingTsExtensions: true },
      include: ["*.ts"],
    }),
  );
  const file = join(root, "main.ts");
  const source = `
import { runApplication, defineApplication, override, plug, providePlugs, unit } from "@openknot-ts/wire";
import { command } from "@openknot-ts/flow";
import { operation, model } from "@openknot-ts/behavior";
const start = (runApplication as typeof runApplication);
const makeCommand = command();
const unfinished = command();
const shape = model()({ mutations: {} });
const left = operation({}); const right = operation({}); const outside = operation({});
const create = (dep: unknown) => { const requirements = { ['value']: dep }; const options = { requirements, run: () => {} }; return (command as typeof command)()(options); };
const first = create(left); const second = create(right);
declare const dynamic: object;
const uses = makeCommand({ requirements: { ['same']: left, ...{ same: right }, first, second, again: first, ...dynamic, safe: left }, run: () => {} });
const connections = command()({ requirements: { first, second, again: first, ['same']: left, ...{ same: right } }, run: () => {} });
const adapter = plug({ port: first, bind: () => ({}) });
const service = unit({ factory: () => 1 });
start(defineApplication({ inputs: [first, second, uses, connections], modules: [providePlugs([adapter, service])] }), { overrides: [override(outside, {})] });
start(defineApplication({ inputs: [], modules: [] }));
`;
  await writeFile(file, source);
  const result = (await applicationGraph(root)).structuredContent;
  const staticApps = result.applications.filter((item) => item.id.startsWith("static:"));
  assert.equal("selectedApplicationId" in result && result.selectedApplicationId, "static:package:.:module");
  // The package declares a model, operations and commands: it is one Flow, whose target is the package and no declaration of it.
  assert.deepEqual(
    staticApps.map((item) => item.id),
    ["static:package:.:module"],
  );
  const containers = (await flowGraph(root)).containers;
  // Only the first launch activates the Flow; the empty second launch is omitted.
  assert.equal(containers.length, 1);
  const graph = containers[0]!.graph;
  const commands = graph.definitions.filter((item) => item.kind === "command");
  assert.equal(commands.length, 4);
  const first = commands.find((item) => item.names.includes("first"));
  const second = commands.find((item) => item.names.includes("second"));
  assert.ok(first && second && first.id !== second.id);
  assert.notEqual(
    first.dependencies.find((edge) => edge.name === "value")?.id,
    second.dependencies.find((edge) => edge.name === "value")?.id,
  );
  const uses = commands.find((item) => item.names.includes("uses"));
  assert.ok(uses);
  assert.deepEqual(
    uses.dependencies.map((item) => item.name),
    ["unitOfWork", "safe"],
  );
  const connections = commands.find((item) => item.names.includes("connections"));
  assert.ok(connections);
  assert.equal(connections.dependencies.find((edge) => edge.name === "first")?.id, first.id);
  assert.equal(connections.dependencies.find((edge) => edge.name === "again")?.id, first.id);
  assert.equal(connections.dependencies.find((edge) => edge.name === "second")?.id, second.id);
  assert.equal(
    connections.dependencies.find((edge) => edge.name === "same")?.id,
    second.dependencies.find((edge) => edge.name === "value")?.id,
  );
  assert.deepEqual(graph.definitions.find((item) => item.kind === "plug")?.references, [first.id]);
  assert.ok(graph.definitions.some((item) => item.kind === "unit" && item.names.includes("service")));
  assert.ok(graph.problems.some(({ message }) => message.includes("dynamic")));
  // The override is of a definition that nothing reaches: it is reported, and applied to nothing.
  assert.ok(!graph.definitions.some((item) => item.binding === "override"));
  assertUnconnected(graph, "outside");
  await writeFile(file, `// unrelated comment\n\n${source}`);
  const refreshed = (await applicationGraph(root)).structuredContent;
  assert.deepEqual(
    refreshed.applications.filter((item) => item.id.startsWith("static:")).map((item) => item.id),
    staticApps.map((item) => item.id),
  );
  // A changed composition keeps the same Flow and container ID, and updates its content.
  const flowId = staticApps[0]!.id;
  await writeFile(file, source.replace("inputs: [first, second, uses, connections]", "inputs: [first]"));
  const edited = (await applicationGraph(root, flowId)).structuredContent;
  assert.ok(!("selectionMissing" in edited));
  const editedContainer = (await flowGraph(root, flowId)).containers[0];
  assert.equal(editedContainer?.id, containers[0]!.id);
  const editedGraph = editedContainer!.graph;
  assertUnconnected(editedGraph, "connections");
  assert.ok(editedGraph.definitions.some((item) => item.names.includes("first")));
});

test("static target IDs survive composition edits and members added to a module", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "studio-stable-ids-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const scope = join(root, "node_modules/@openknot-ts");
  await mkdir(scope, { recursive: true });
  for (const name of ["wire", "flow"]) {
    await symlink(new URL(`../../openknot-${name}`, import.meta.url).pathname, join(scope, name));
  }
  await writeFile(
    join(root, "tsconfig.json"),
    JSON.stringify({ compilerOptions: { module: "nodenext", moduleResolution: "nodenext" }, include: ["*.ts"] }),
  );
  const names = (graph: unknown) =>
    (graph as Graph).definitions
      .flatMap((node) => node.names)
      .filter((name) => name !== "defaultUnitOfWork")
      .sort((a, b) => a.localeCompare(b));
  /** What the application takes as inputs; the commands that it declares are nodes beside them. */
  const inputNames = (graph: unknown) =>
    ((graph as Graph).app?.sections?.find((section) => section.name === "inputs")?.entries ?? [])
      .map((entry) => entry.name)
      .sort((a, b) => a.localeCompare(b));
  const inputs = `import { runApplication, defineApplication } from "@openknot-ts/wire";
import { expose } from "@openknot-ts/flow";
const a = expose({}); const b = expose({});\n`;
  for (const [form, start] of [
    ["declared", (list: string) => `const app = await runApplication(defineApplication({ inputs: [${list}] }));`],
    ["anonymous", (list: string) => `await runApplication(defineApplication({ inputs: [${list}] }));`],
  ] as const) {
    const main = join(root, "main.ts");
    await writeFile(main, `${inputs}${start("a")}\n`);
    const before = (await applicationGraph(root)).structuredContent;
    const id = "selectedApplicationId" in before ? before.selectedApplicationId : undefined;
    assert.equal(id, "static:package:.:module", form);
    const beforeContainer = (await flowGraph(root, id)).containers[0];
    assert.ok(beforeContainer, form);
    assert.ok(beforeContainer.id.startsWith("static:app:"), form);
    // Both are declared, so both are nodes; the application takes the one that it lists.
    assert.deepEqual(names(beforeContainer.graph), ["a", "b"], form);
    assert.deepEqual(inputNames(beforeContainer.graph), ["a"], form);
    await writeFile(main, `${inputs}${start("a, b")}\n`);
    const after = (await applicationGraph(root, id)).structuredContent;
    assert.ok(!("selectionMissing" in after), form);
    assert.equal("selectedApplicationId" in after && after.selectedApplicationId, id, form);
    const afterContainer = (await flowGraph(root, id)).containers[0];
    assert.equal(afterContainer?.id, beforeContainer.id, form);
    assert.deepEqual(names(afterContainer!.graph), ["a", "b"], form);
    assert.deepEqual(inputNames(afterContainer!.graph), ["a", "b"], form);
    await rm(main);
  }
  const ports = join(root, "ports.ts");
  const member = (name: string, call: string) => `export const ${name} = ${call};\n`;
  const flowHeader = 'import { expose, listener } from "@openknot-ts/flow";\n';
  await writeFile(ports, `${flowHeader}${member("http", "expose({})")}${member("events", "listener({})")}`);
  const flowId = async () => {
    const result = (await applicationGraph(root)).structuredContent;
    return result.applications.find((item) => item.id.startsWith("static:package:"))?.id;
  };
  const id = await flowId();
  // The package is the target, so that a member that is added to a file of it is no other target.
  assert.equal(id, "static:package:.:module");
  await writeFile(
    ports,
    `${flowHeader}${member("early", "listener({})")}${member("http", "expose({})")}${member("events", "listener({})")}`,
  );
  assert.equal(await flowId(), id);
  const refreshed = (await applicationGraph(root, id)).structuredContent;
  assert.ok(!("selectionMissing" in refreshed));
  assert.deepEqual(names((refreshed as { descriptionGraph: Graph }).descriptionGraph), ["early", "events", "http"]);
});

test("the loose members of a package keep one target ID beside the explicit compositions of another kind", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "studio-package-module-ids-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const scope = join(root, "node_modules/@openknot-ts");
  await mkdir(scope, { recursive: true });
  for (const name of ["wire", "flow", "behavior"]) {
    await symlink(new URL(`../../openknot-${name}`, import.meta.url).pathname, join(scope, name));
  }
  await writeFile(join(root, "package.json"), packageManifest({ type: "module" }));
  await writeFile(
    join(root, "tsconfig.json"),
    packageManifest({
      compilerOptions: { module: "nodenext", moduleResolution: "nodenext", allowImportingTsExtensions: true },
      include: ["*.ts"],
    }),
  );
  const flowHeader =
    'import { expose, listener } from "@openknot-ts/flow";\nimport { provideFlow } from "@openknot-ts/flow/wire";\n';
  const behaviorHeader = 'import { operation, standalone } from "@openknot-ts/behavior";\n';
  const cases = [
    {
      // A `provideFlow` is the Flow of the package: the loose members are nodes of it, and there is no other target of the kind.
      kind: "flow",
      source: (extra: string) =>
        `${flowHeader}export const http = expose({});\nexport const module = provideFlow([http]);\n${extra}export const events = listener({});\n`,
      extra: "export const early = listener({});\n",
      names: ["early", "events"],
      expected: ["static:flow:index.ts:module:1"],
    },
    {
      // A `standalone` is no `provideBehavior`: the package is a Behavior of its own, beside it.
      kind: "behavior",
      source: (extra: string) =>
        `${behaviorHeader}const op = operation({});\nexport const use = standalone(op);\n${extra}export const create = operation({});\n`,
      extra: "export const archive = operation({});\n",
      names: ["archive", "create"],
      expected: ["static:behavior:index.ts:use:1", "static:package:package.json:module"],
    },
  ] as const;
  for (const { kind, source, extra, names, expected } of cases) {
    await writeFile(join(root, "index.ts"), source(""));
    const ids = async () => (await applicationGraph(root)).structuredContent.applications.map((item) => item.id).sort();
    assert.deepEqual(await ids(), expected, kind);
    // A member that is added to a file of the package leaves every target as it was.
    await writeFile(join(root, "index.ts"), source(extra));
    assert.deepEqual(await ids(), expected, kind);
    for (const id of expected) {
      const result = (await applicationGraph(root, id)).structuredContent;
      assert.ok(!("selectionMissing" in result), id);
      const graph = (result as { descriptionGraph: Graph }).descriptionGraph;
      for (const name of names) {
        assert.ok(
          graph.definitions.some((node) => node.names.includes(name)),
          `${id}: ${name}`,
        );
      }
    }
    await rm(join(root, "index.ts"), { force: true });
  }
});

test("a package is a target while it has no composition of its kind, and keeps its ID and label as one comes and goes", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "studio-package-label-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const scope = join(root, "node_modules/@openknot-ts");
  await mkdir(scope, { recursive: true });
  for (const name of ["wire", "flow"]) {
    await symlink(new URL(`../../openknot-${name}`, import.meta.url).pathname, join(scope, name));
  }
  // Whatever the package exports, it is one target: the files of it are the package's.
  await writeFile(
    join(root, "package.json"),
    packageManifest({
      name: "entry-pkg",
      type: "module",
      exports: { ".": "./index.ts", "./alias": "./index.ts", "./other": "./other.ts" },
    }),
  );
  await writeFile(
    join(root, "tsconfig.json"),
    JSON.stringify({
      compilerOptions: { module: "nodenext", moduleResolution: "nodenext", allowImportingTsExtensions: true },
      include: ["*.ts"],
    }),
  );
  await writeFile(
    join(root, "other.ts"),
    'import { listener } from "@openknot-ts/flow"; export const jobs = listener({});\n',
  );
  const header =
    'import { expose, listener } from "@openknot-ts/flow";\nimport { provideFlow } from "@openknot-ts/flow/wire";\n';
  const members = (explicit: boolean, early: boolean) =>
    `${header}export const http = expose({});\n${explicit ? "export const flow = provideFlow([http]);\n" : ""}${early ? "export const early = listener({});\n" : ""}export const events = listener({});\n`;
  const flowIds = async () =>
    (await applicationGraph(root)).structuredContent.applications.sort((a, b) => a.id.localeCompare(b.id));
  const label = {
    id: "static:package:package.json:module",
    kind: "flow",
    name: "entry-pkg",
    file: "package.json",
    line: 1,
  };
  for (const barrel of [false, true]) {
    const source = barrel ? "ports.ts" : "index.ts";
    if (barrel) {
      await writeFile(join(root, "index.ts"), 'export * from "./ports.ts";\n');
    }
    await writeFile(join(root, source), members(false, false));
    assert.deepEqual(await flowIds(), [label], `barrel ${barrel}`);
    for (const [explicit, early] of [
      [true, false],
      [true, true],
      [false, true],
      [false, false],
    ] as const) {
      await writeFile(join(root, source), members(explicit, early));
      const listed = await flowIds();
      // A `provideFlow` is the Flow of the package, and the package is the target again when it is gone.
      assert.deepEqual(
        listed.map((item) => item.id),
        explicit ? [`static:flow:${source}:flow:1`] : [label.id],
        `barrel ${barrel} explicit ${explicit}`,
      );
      if (explicit) {
        continue;
      }
      assert.deepEqual(listed, [label], `barrel ${barrel} explicit ${explicit}`);
      const result = (await applicationGraph(root, label.id)).structuredContent;
      assert.ok(!("selectionMissing" in result), `barrel ${barrel} early ${early}`);
      assert.equal("selectedApplicationId" in result && result.selectedApplicationId, label.id);
      const { descriptionGraph } = result as { descriptionGraph: Graph };
      // The loose members of every file of the package are what the package is of, and each is a root of it.
      const roots = descriptionGraph.composition
        ?.find((section) => section.name === "providers")
        ?.entries.map((entry) => entry.name);
      assert.deepEqual(roots?.sort(), ["events", "http", "jobs", ...(early ? ["early"] : [])].sort());
      assert.equal(descriptionGraph.unused, undefined);
    }
    await rm(join(root, "index.ts"));
    await rm(join(root, "ports.ts"), { force: true });
  }
});

test("an umbrella that re-exports a package never takes its members, whatever the directory order", async (t) => {
  const outcomes: string[][] = [];
  for (const umbrella of ["api", "web"]) {
    const root = await temporaryWorkspace(t, `studio-umbrella-${umbrella}-`);
    await mkdir(join(root, "packages/flow/src"), { recursive: true });
    await mkdir(join(root, `packages/${umbrella}/src`), { recursive: true });
    await mkdir(join(root, "node_modules/@acme"), { recursive: true });
    await symlink(join(root, "packages/flow"), join(root, "node_modules/@acme/flow"));
    await writeFile(
      join(root, "packages/flow/package.json"),
      packageManifest({
        name: "@acme/flow",
        type: "module",
        exports: { ".": "./src/index.ts" },
        dependencies: { "@openknot-ts/flow": "*" },
      }),
    );
    await writeFile(
      join(root, "packages/flow/src/index.ts"),
      'import { expose } from "@openknot-ts/flow";\nexport const createOrder = expose({});\n',
    );
    await writeFile(
      join(root, `packages/${umbrella}/package.json`),
      packageManifest({
        name: `@acme/${umbrella}`,
        type: "module",
        exports: { ".": "./src/index.ts" },
        dependencies: { "@openknot-ts/flow": "*", "@acme/flow": "*" },
      }),
    );
    await writeFile(
      join(root, `packages/${umbrella}/src/index.ts`),
      'import { listener } from "@openknot-ts/flow";\nexport * from "@acme/flow";\nexport const audit = listener({});\n',
    );
    const targets = await staticTargets(root);
    const described = targets.map(
      (target) =>
        `${target.application.id.replace(umbrella, "<umbrella>")} ${target.application.name.replace(umbrella, "<umbrella>")}: ${target.graph.definitions
          .flatMap((node) => node.names)
          .filter((name) => name !== "defaultUnitOfWork")
          .join(",")}`,
    );
    outcomes.push(described);
    // Each package is a target of its own: the umbrella loads the other, and does not take the root that it declares.
    assert.deepEqual([...described].sort(), [
      "static:package:packages/<umbrella>/package.json:module <umbrella>: audit,createOrder",
      "static:package:packages/flow/package.json:module flow: createOrder",
    ]);
  }
  assert.deepEqual([...outcomes[0]!].sort(), [...outcomes[1]!].sort());
});

test("the files passed in any order give the same targets", async (t) => {
  const root = await temporaryWorkspace(t, "studio-file-order-");
  await mkdir(join(root, "packages/a"), { recursive: true });
  await mkdir(join(root, "packages/b"), { recursive: true });
  await writeFile(
    join(root, "packages/a/package.json"),
    packageManifest({
      name: "a",
      type: "module",
      exports: { ".": "./index.ts" },
      dependencies: { "@openknot-ts/flow": "*" },
    }),
  );
  await writeFile(
    join(root, "packages/a/index.ts"),
    'import { expose } from "@openknot-ts/flow";\nexport const http = expose({});\n',
  );
  await writeFile(
    join(root, "packages/b/package.json"),
    packageManifest({
      name: "b",
      type: "module",
      exports: { ".": "./index.ts" },
      dependencies: { "@openknot-ts/flow": "*", a: "*" },
    }),
  );
  await writeFile(
    join(root, "packages/b/index.ts"),
    'import { listener } from "@openknot-ts/flow";\nexport * from "../a/index.ts";\nexport const jobs = listener({});\n',
  );
  const files = await sourceFiles(root);
  const describe = async (order: string[]) =>
    (await staticTargets(root, order)).map(
      (target) =>
        `${target.application.id} ${target.application.name}: ${target.graph.definitions
          .flatMap((node) => node.names)
          .filter((name) => name !== "defaultUnitOfWork")
          .join(",")}`,
    );
  const forward = await describe(files);
  assert.deepEqual(forward, [
    "static:package:packages/a/package.json:module a: http",
    "static:package:packages/b/package.json:module b: jobs,http",
  ]);
  assert.deepEqual(await describe([...files].reverse()), forward);
});

test("a CommonJS package is one target, as an ESM package is", async (t) => {
  const root = await temporaryWorkspace(t, "studio-cjs-package-");
  const flow = `require(${JSON.stringify(fileURLToPath(new URL("../../openknot-flow/dist/index.js", import.meta.url)))})`;
  await writeFile(
    join(root, "tsconfig.json"),
    JSON.stringify({ compilerOptions: { types: [], incremental: false }, include: ["**/*.cts"] }),
  );
  await writeFile(join(root, "package.json"), packageManifest({ name: "cjs-pkg", exports: { ".": "./index.cts" } }));
  await writeFile(join(root, "other.cts"), `const { expose } = ${flow};\nexports.other = expose({});\n`);
  await writeFile(
    join(root, "index.cts"),
    `const { expose } = ${flow};\nexports.http = expose({});\nexports.other = require("./other.cts").other;\n`,
  );
  const targets = await staticTargets(root);
  assert.deepEqual(
    targets.map((target) => target.application),
    [{ id: "static:package:package.json:module", kind: "flow", name: "cjs-pkg", file: "package.json", line: 1 }],
  );
  assert.deepEqual(
    targets[0]!.graph.definitions
      .filter((node) => node.kind === "expose")
      .map((node) => node.names.join(","))
      .sort(),
    ["http", "other"],
  );
});

test("a CommonJS explicit composition has one ordinal however it is exported", async (t) => {
  const root = await temporaryWorkspace(t, "studio-cjs-ordinal-");
  await writeFile(
    join(root, "tsconfig.json"),
    JSON.stringify({ compilerOptions: { types: [], incremental: false }, include: ["**/*.cts"] }),
  );
  const flow = `require(${JSON.stringify(fileURLToPath(new URL("../../openknot-flow/dist/index.js", import.meta.url)))})`;
  const wire = `require(${JSON.stringify(fileURLToPath(new URL("../../openknot-flow/dist/wire.js", import.meta.url)))})`;
  for (const body of [
    "exports.main = provideFlow([http]);",
    "const main = provideFlow([http]); exports.main = main;",
    "const main = provideFlow([http]); module.exports = { main, http };",
  ]) {
    await writeFile(
      join(root, "main.cts"),
      `const { expose } = ${flow}; const { provideFlow } = ${wire};\nconst http = expose({});\n${body}\n`,
    );
    const ids = (await staticTargets(root)).map((target) => target.application.id);
    assert.deepEqual(ids, ["static:flow:main.cts:main:1"], body);
  }
});

const factoryHeader = `import { defineApplication, runApplication } from "@openknot-ts/wire";
import { command, expose } from "@openknot-ts/flow";
function make() { const handler = command()({ run() { return 1; } }); return handler; }
`;
const withFactory = (comment: string, launches: string) => `${factoryHeader}${comment}${launches}\n`;
const viaFactory = "runApplication(defineApplication({ inputs: [expose({ handler: make() })] }));";

for (const [scenario, launches] of [
  ["an if block", `if (process.env.START !== "0") { ${viaFactory} }`],
  [
    "functions that run the same launch",
    `function users() { ${viaFactory} }\nfunction admins() { ${viaFactory} }\nusers();\nadmins();`,
  ],
  ["declarations that run the same launch", `export const users = ${viaFactory}\nexport const admins = ${viaFactory}`],
] as const) {
  test(`a factory called from ${scenario} keeps its instance across a refresh`, async (t) => {
    const root = await temporaryWorkspace(t, "studio-instance-");
    const file = join(root, "main.ts");
    await writeFile(file, withFactory("", launches));
    const apps = (await staticTargets(root)).filter(({ application }) => application.id.startsWith("static:app:"));
    assert.ok(apps.length > 0);
    const handlerOf = async (id: string) => {
      const target = (await staticTargets(root, undefined, id)).find(({ application }) => application.id === id)!;
      return { graph: target.graph, node: target.graph.definitions.find(({ names }) => names.includes("handler"))! };
    };
    const before = await Promise.all(apps.map(({ application }) => handlerOf(application.id)));
    for (const { node } of before) {
      assert.equal(typeof node.instance, "string");
    }
    assert.equal(new Set(before.map(({ node }) => node.instance)).size, apps.length);
    await writeFile(file, withFactory("// only a comment\n", launches));
    for (const [index, { application }] of apps.entries()) {
      const after = await handlerOf(application.id);
      assert.equal(after.node.instance, before[index]!.node.instance);
      assert.ok(sameNode(before[index]!.node, before[index]!.graph, after.graph), application.id);
    }
  });
}

const launches = `import { defineApplication, runApplication } from "@openknot-ts/wire";
import { command, expose, guard } from "@openknot-ts/flow";
const usersCmd = command()({ run() { return 1; } });
const adminCmd = command()({ run() { return 2; } });
const adminOnly = guard()({ run() { return false; } });
const usersApp = defineApplication({ inputs: [expose({ handler: usersCmd })] });
const adminApp = defineApplication({ inputs: [expose({ handler: adminCmd, guards: { adminOnly } })] });
const auditApp = defineApplication({ inputs: [] });
`;

test("a launch container keeps its ID across processes after another launch is added above it", async (t) => {
  const root = await temporaryWorkspace(t, "studio-launch-refresh-");
  const file = join(root, "main.ts");
  await writeFile(file, `${launches}runApplication(usersApp);\nrunApplication(adminApp);\n`);
  const initialContainers = (await flowGraph(root)).containers;
  const admin = initialContainers.find(({ name }) => name === "adminApp · (module)")!;
  assert.ok(admin?.launch);
  // Top-level App selection is rejected.
  assert.equal((await applicationGraph(root, admin.id)).structuredContent.selectionMissing, true);
  const handlers = (graph: Graph) =>
    graph.definitions
      .filter((node) => connected(graph, node))
      .flatMap((node) => node.names.filter((name) => name === "usersCmd" || name === "adminCmd"));
  await writeFile(file, `${launches}runApplication(auditApp);\nrunApplication(usersApp);\nrunApplication(adminApp);\n`);
  // The ID is what the launch says, so it still names the original launch container.
  const containers = (await flowGraph(root)).containers;
  const matched = containers.find(({ id }) => id === admin.id);
  assert.ok(matched);
  assert.equal(matched.launch.name, admin.launch.name);
  assert.deepEqual(handlers(matched.graph), ["adminCmd"]);
  // Another process, as after a restart or for a second client, resolves the container the same way.
  const { client } = await connectStudioIn(root);
  t.after(() => client.close());
  const { selectedApplicationId } = (await client.callTool({ name: "studio_graph" }, undefined, { timeout: 180_000 }))
    .structuredContent as { selectedApplicationId: string };
  const remoteMatched = (
    await client.callTool(
      { name: "studio_container", arguments: { applicationId: selectedApplicationId, containerId: admin.id } },
      undefined,
      { timeout: 180_000 },
    )
  ).structuredContent as Graph;
  assert.deepEqual(handlers(remoteMatched), ["adminCmd"]);
  // A launch that is gone is named by no ID.
  await writeFile(file, `${launches}runApplication(auditApp);\nrunApplication(usersApp);\n`);
  assert.equal(
    (await flowGraph(root)).containers.some(({ id }) => id === admin.id),
    false,
  );
});

test("a call to a function of any package makes the definition that its type declares", async (t) => {
  const root = await temporaryWorkspace(t, "studio-declared-definition-");
  const widgets = join(root, "node_modules/acme-widgets");
  await mkdir(widgets, { recursive: true });
  await writeFile(
    join(widgets, "package.json"),
    JSON.stringify({ name: "acme-widgets", version: "1.0.0", type: "module", main: "index.js", types: "index.d.ts" }),
  );
  await writeFile(join(widgets, "index.js"), "export const gateway = () => 1;\nexport const audited = () => 1;\n");
  await writeFile(
    join(widgets, "index.d.ts"),
    `import type { Capability } from "@openknot-ts/behavior";
import type { Provider } from "@openknot-ts/wire";
export declare function gateway<const R extends Record<string, never>>(options: { requirements: R }): Provider<unknown, never, "unit", R>;
export declare function audited(): Capability<"audited", { readonly auditedAt: number }>;
`,
  );
  await writeFile(
    join(root, "main.ts"),
    `import { model } from "@openknot-ts/behavior";
import { provideBehavior } from "@openknot-ts/behavior/wire";
import { command, expose } from "@openknot-ts/flow";
import { defineApplication, providePlugs, runApplication } from "@openknot-ts/wire";
import { audited, gateway } from "acme-widgets";
const handler = command()({ run() { return 1; } });
const endpoint = expose({ handler });
const router = gateway({ requirements: { endpoint } });
const Note = model({ capabilities: [audited()] });
runApplication(defineApplication({ inputs: [endpoint], modules: [providePlugs([router]), provideBehavior([Note])] }));
`,
  );
  const graph = (await flowGraph(root)).containers[0]?.graph;
  assert.ok(graph);
  const endpoint = graph.definitions.find((node) => node.kind === "expose");
  const router = graph.definitions.find((node) => node.names.includes("router"));
  assert.ok(endpoint && router);
  // The kind is the one that Wire declares for the result, and the requirements are the ones that the call states.
  assert.equal(router.kind, "unit");
  assert.equal(router.dependencies.find((edge) => edge.name === "endpoint")?.id, endpoint.id);
  const capability = graph.definitions.find((node) => node.kind === "capability");
  assert.deepEqual(capability?.names, ["audited"]);
  const note = graph.definitions.find((node) => node.kind === "model");
  assert.ok(note?.dependencies.some((edge) => edge.name === "capabilities" && edge.id === capability?.id));
});

/** The graph of an App whose `queues` and `accounts` packages have no source: only the types of what their functions make. */
async function packagedGraph(t: TestContext, body: string, modules: string) {
  const root = await temporaryWorkspace(t, "studio-package-types-");
  for (const [name, types] of Object.entries({
    "acme-queues": `import type { ManagedResource, Plug, Provider } from "@openknot-ts/wire";
type Connection = Provider<ManagedResource<{ readonly url: string }>, {}, "resource">;
type Topology<C extends Connection> = Provider<ManagedResource<true>, {}, "resource", { connection: C }>;
export declare function topology<const C extends Connection>(connection: C, options: { readonly exchanges: readonly string[] }): {
  publisher<const P extends object>(port: P, options: { readonly retries: readonly number[] }): Plug<P, { topology: Topology<C> }>;
};
`,
    "acme-accounts": `import type { Provider, UnitBinding, UnitContract } from "@openknot-ts/wire";
export interface Account { readonly id: string }
export declare const accountContract: UnitContract<Account>;
export declare const signedIn: Provider<Account, never, "unit", { account: typeof accountContract }>;
export declare function accountResolver(): UnitBinding<Account, {}, typeof accountContract>;
`,
  })) {
    const directory = join(root, "node_modules", name);
    await mkdir(directory, { recursive: true });
    await writeFile(
      join(directory, "package.json"),
      JSON.stringify({ name, version: "1.0.0", type: "module", main: "index.js", types: "index.d.ts" }),
    );
    await writeFile(join(directory, "index.js"), "export {};\n");
    await writeFile(join(directory, "index.d.ts"), types);
  }
  await writeFile(
    join(root, "main.ts"),
    `import { command, expose, publisher } from "@openknot-ts/flow";
import { defineApplication, providePlugs, resource, runApplication, unit } from "@openknot-ts/wire";
import { accountResolver, signedIn } from "acme-accounts";
import { topology } from "acme-queues";
const events = publisher<string>();
const handler = command()({ requirements: { events }, run() { return 1; } });
const endpoint = expose({ handler });
${body}
runApplication(defineApplication({ inputs: [endpoint], modules: [providePlugs([${modules}])] }));
`,
  );
  const graph = (await flowGraph(root)).containers[0]?.graph;
  assert.ok(graph);
  const node = (name: string) => {
    const found = graph.definitions.find((node) => nodeName(node) === name);
    assert.ok(found, name);
    return found;
  };
  return { graph, node, required: (name: string) => node(name).dependencies.map(({ id }) => id) };
}

test("a plug that an object of a package makes has the port and the connection that the calls were given", async (t) => {
  const { node, required } = await packagedGraph(
    t,
    `const connection = resource({ initialize: async () => ({ value: { url: "" }, release: async () => {} }) });
const queues = topology(connection, { exchanges: [] });
const eventsPlug = queues.publisher(events, { retries: [] });`,
    "eventsPlug",
  );
  assert.equal(node("eventsPlug").kind, "plug");
  assert.deepEqual(node("eventsPlug").references, [node("events").id]);
  assert.deepEqual(required("eventsPlug"), [node("connection").id]);
});

test("what requires a contract through a package requires the one unit that implements it", async (t) => {
  const { node, required } = await packagedGraph(
    t,
    `const accounts = accountResolver();
const router = unit({ requirements: { endpoint, signedIn }, factory: () => 1 });`,
    "router, accounts",
  );
  assert.ok(required("router").includes(node("accounts").id));
});

test("a contract that two units implement ties none of them to what requires it", async (t) => {
  const { node, required } = await packagedGraph(
    t,
    `const accounts = accountResolver();
const guests = accountResolver();
const router = unit({ requirements: { endpoint, signedIn }, factory: () => 1 });`,
    "router, accounts, guests",
  );
  assert.ok(!required("router").includes(node("accounts").id) && !required("router").includes(node("guests").id));
});

/** An App that lists `router`, in the files of a workspace where `gateway` is a function of a package that has no source. */
const aliased = (
  body: string,
  inputs = "target",
  modules = "providePlugs([router])",
) => `import { command, expose } from "@openknot-ts/flow";
import { defineApplication, providePlugs, runApplication } from "@openknot-ts/wire";
import { gateway } from "acme-widgets";
const run = command()({ run() { return 1; } });
const target = expose({ handler: run });
const fake = ((o: any) => ({ kind: "other" })) as unknown as typeof gateway;
${body}
runApplication(defineApplication({ inputs: [${inputs}], modules: [${modules}] }));
`;
/** The same, in a CommonJS file. */
const aliasedCommonJs = (body: string) => `const { command, expose } = ${commonJsApi("flow")};
const { defineApplication, providePlugs, runApplication } = ${commonJsApi("wire")};
const run = command()({ run() { return 1; } });
const target = expose({ handler: run });
const fake = (o: any) => ({ kind: "other" });
${body}
runApplication(defineApplication({ inputs: [target], modules: [providePlugs([router])] }));
`;
const gatewayCall = "make({ requirements: { target } })";

/** What binds the callee of `router`: a binding that is the same wherever it is read makes the definition, any other makes none. */
for (const [scenario, body, stable, extra, main = "main.ts"] of [
  [
    "a Flow alias that is reassigned",
    "let make = expose;\nmake = fake as unknown as typeof expose;\nconst router = make({ handler: run });",
    false,
  ],
  ["a constant alias", `const make = gateway;\nconst router = ${gatewayCall};`, true],
  ["a variable alias that is reassigned", `let make = gateway;\nmake = fake;\nconst router = ${gatewayCall};`, false],
  [
    "an alias of an alias that is reassigned before the second is made",
    `let first = gateway;\nfirst = fake;\nconst make = first;\nconst router = ${gatewayCall};`,
    false,
  ],
  [
    "an alias of an alias that is reassigned after the second is made",
    `let first = gateway;\nconst make = first;\nfirst = fake;\nconst router = ${gatewayCall};`,
    true,
  ],
  [
    "a re-export",
    `import { make } from "./helper";\nconst router = ${gatewayCall};`,
    true,
    { "helper.ts": 'export { gateway as make } from "acme-widgets";\n' },
  ],
  [
    "a re-exported variable that is never reassigned",
    `import { make } from "./helper";\nconst router = ${gatewayCall};`,
    true,
    { "helper.ts": 'import { gateway } from "acme-widgets";\nexport let make = gateway;\n' },
  ],
  [
    "a re-exported variable that is reassigned",
    `import { make } from "./helper";\nconst router = ${gatewayCall};`,
    false,
    {
      "helper.ts":
        'import { gateway } from "acme-widgets";\nexport let make = gateway;\nmake = ((o: any) => 1) as unknown as typeof gateway;\n',
    },
  ],
  [
    "an export assignment",
    `import make = require("./helper");\nconst router = ${gatewayCall};`,
    true,
    { "helper.ts": 'import { gateway } from "acme-widgets";\nexport = gateway;\n' },
  ],
  [
    "an export assignment of a variable that is never reassigned",
    `import make = require("./helper");\nconst router = ${gatewayCall};`,
    true,
    { "helper.ts": 'import { gateway } from "acme-widgets";\nlet make = gateway;\nexport = make;\n' },
  ],
  [
    "an export assignment of a variable that is reassigned",
    `import make = require("./helper");\nconst router = ${gatewayCall};`,
    false,
    {
      "helper.ts":
        'import { gateway } from "acme-widgets";\nlet make = gateway;\nmake = ((o: any) => 1) as unknown as typeof gateway;\nexport = make;\n',
    },
  ],
  [
    "a member of a namespace import",
    'import * as acme from "acme-widgets";\nconst router = acme.gateway({ requirements: { target } });',
    true,
  ],
  [
    "a member of a namespace that is replaced",
    'import * as acme from "acme-widgets";\nlet kit = acme;\nkit = { gateway: fake } as typeof acme;\nconst router = kit.gateway({ requirements: { target } });',
    false,
  ],
  [
    "a member of an object",
    "const kit = { make: gateway };\nconst router = kit.make({ requirements: { target } });",
    true,
  ],
  [
    "a member of an object that is assigned",
    "const kit = { make: gateway };\nkit.make = fake;\nconst router = kit.make({ requirements: { target } });",
    false,
  ],
  [
    "a member of an object that Object.assign replaces",
    "const kit = { make: gateway };\nObject.assign(kit, { make: fake });\nconst router = kit.make({ requirements: { target } });",
    false,
  ],
  ["a destructured member", `const { make } = { make: gateway };\nconst router = ${gatewayCall};`, true],
  [
    "a destructured member with a default",
    `const options: { make?: typeof gateway } = {};\nconst { make = gateway } = options;\nconst router = ${gatewayCall};`,
    false,
  ],
  ["a parameter", `const build = (make: typeof gateway) => ${gatewayCall};\nconst router = build(fake);`, false],
  ["a variable that is declared after the call", `const router = ${gatewayCall};\nvar make = gateway;`, false],
  [
    "a member that its key names",
    'const kit = { make: gateway };\nconst router = kit["make"]({ requirements: { target } });',
    true,
  ],
  [
    "a member that CommonJS requires",
    `import acme = require("acme-widgets");\nconst { gateway: make } = acme;\nconst router = ${gatewayCall};`,
    true,
    undefined,
    "main.cts",
  ],
  [
    "a variable that CommonJS requires and reassigns",
    `import acme = require("acme-widgets");\nlet make = acme.gateway;\nmake = fake;\nconst router = ${gatewayCall};`,
    false,
    undefined,
    "main.cts",
  ],
  [
    "a member of a CommonJS module that is assigned",
    `import acme = require("acme-widgets");\n(acme as any).gateway = fake;\nconst router = acme.gateway({ requirements: { target } });`,
    false,
    undefined,
    "main.cts",
  ],
  [
    "a destructured member by a computed key of a variable type",
    `const kit: Record<string, typeof gateway> = { make: gateway, other: fake };\nconst name = "other" as string;\nconst { [name]: make } = kit;\nconst router = ${gatewayCall};`,
    false,
  ],
  [
    "a destructured member by a computed key of a constant",
    `const kit = { make: gateway };\nconst name = "make";\nconst { [name]: make } = kit;\nconst router = ${gatewayCall};`,
    true,
  ],
  [
    "a destructured member by a computed literal key",
    `const kit = { make: gateway };\nconst { ["make"]: make } = kit;\nconst router = ${gatewayCall};`,
    true,
  ],
  [
    "a member that a variable names",
    'const kit: Record<string, typeof gateway> = { make: gateway, other: fake };\nconst name = "other" as string;\nconst router = kit[name]({ requirements: { target } });',
    false,
  ],
  [
    "a static member of a class",
    "class Kit {\n  static make = gateway;\n}\nconst router = Kit.make({ requirements: { target } });",
    true,
  ],
  [
    "a static member of a class that is assigned",
    "class Kit {\n  static make = gateway;\n}\nKit.make = fake;\nconst router = Kit.make({ requirements: { target } });",
    false,
  ],
  [
    "a static member of a class that is assigned by its key",
    'class Kit {\n  static make = gateway;\n}\nKit["make"] = fake;\nconst router = Kit.make({ requirements: { target } });',
    false,
  ],
  [
    "a static member of a class that Object.defineProperty replaces",
    'class Kit {\n  static make = gateway;\n}\nObject.defineProperty(Kit, "make", { value: fake });\nconst router = Kit.make({ requirements: { target } });',
    false,
  ],
  [
    "a member of a declared constant",
    "declare const kit: { make: typeof gateway };\nconst router = kit.make({ requirements: { target } });",
    true,
  ],
  [
    "a member of a declared constant that is assigned",
    "declare const kit: { make: typeof gateway };\nkit.make = fake;\nconst router = kit.make({ requirements: { target } });",
    false,
  ],
  [
    "a member of a declared constant that is deleted",
    "declare const kit: { make?: typeof gateway };\ndelete kit.make;\nconst router = kit.make!({ requirements: { target } });",
    false,
  ],
  [
    "a member of a namespace",
    "namespace Kit {\n  export let make = gateway;\n}\nconst router = Kit.make({ requirements: { target } });",
    true,
  ],
  [
    "a member of a namespace that is assigned",
    "namespace Kit {\n  export let make = gateway;\n}\nKit.make = fake;\nconst router = Kit.make({ requirements: { target } });",
    false,
  ],
  [
    "a member of a namespace that is assigned within it",
    "namespace Kit {\n  export let make = gateway;\n  make = fake;\n}\nconst router = Kit.make({ requirements: { target } });",
    false,
  ],
  [
    "a member that a computed key names",
    'const kit = { make: gateway };\nconst key = "make" as string;\nconst router = (kit as Record<string, typeof gateway>)[key]({ requirements: { target } });',
    false,
  ],
] as [string, string, boolean, Record<string, string>?, string?][]) {
  test(`${scenario} ${stable ? "makes its definition" : "makes no definition and leaves an unresolved problem"}`, async (t) => {
    const root = await temporaryWorkspace(t, "studio-callee-binding-");
    const widgets = join(root, "node_modules/acme-widgets");
    await mkdir(widgets, { recursive: true });
    await writeFile(
      join(widgets, "package.json"),
      JSON.stringify({
        name: "acme-widgets",
        version: "1.0.0",
        type: "module",
        main: "index.js",
        types: "index.d.ts",
      }),
    );
    await writeFile(join(widgets, "index.js"), "export const gateway = () => 1;\n");
    await writeFile(
      join(widgets, "index.d.ts"),
      `import type { Provider } from "@openknot-ts/wire";
export declare function gateway<const R extends Record<string, never>>(options: { requirements: R }): Provider<unknown, never, "unit", R>;
`,
    );
    for (const [file, text] of Object.entries(extra ?? {})) {
      await writeFile(join(root, file), text);
    }
    const flowAlias = scenario.startsWith("a Flow alias");
    await writeFile(
      join(root, main),
      main.endsWith(".cts")
        ? aliasedCommonJs(body)
        : aliased(body, flowAlias ? "target, router" : "target", flowAlias ? "" : undefined),
    );
    const app = (await staticTargets(root)).find(({ application }) => application.kind === "app");
    assert.ok(app);
    assert.equal(
      app.graph.definitions.some((node) => node.names.includes("router")),
      stable,
    );
    assert.equal(
      app.graph.problems.some(
        ({ message, source }) =>
          /^main\.c?ts$/.test(basename(source!.file)) &&
          /^(Runtime binding cannot be resolved statically |providePlugs does not accept other: router$)/.test(message),
      ),
      !stable,
    );
  });
}

test("a manifest that is not JSON, in the folder of the types of a package that a call needs, is an error that names it", async (t) => {
  const root = await temporaryWorkspace(t, "studio-broken-types-");
  const widgets = join(root, "node_modules/acme-widgets");
  await mkdir(join(widgets, "types"), { recursive: true });
  await writeFile(
    join(widgets, "package.json"),
    JSON.stringify({
      name: "acme-widgets",
      version: "1.0.0",
      type: "module",
      main: "index.js",
      types: "types/index.d.ts",
    }),
  );
  await writeFile(join(widgets, "types/package.json"), '{ "name": ');
  await writeFile(join(widgets, "index.js"), "export const gateway = () => 1;\n");
  await writeFile(
    join(widgets, "types/index.d.ts"),
    `import type { Provider } from "@openknot-ts/wire";
export declare function gateway<const R extends Record<string, never>>(options: { requirements: R }): Provider<unknown, never, "unit", R>;
`,
  );
  await writeFile(join(root, "main.ts"), aliased(`const make = gateway;\nconst router = ${gatewayCall};`));
  await assert.rejects(staticTargets(root), /types\/package\.json is not valid JSON/);
});

/** An application that declares nothing and reaches nothing. */
const emptyApp =
  'import { defineApplication, runApplication } from "@openknot-ts/wire"; runApplication(defineApplication({}));\n';

/** One primitive of each kind, declared and used by nothing: its kind, its name, and the declaration. */
const declaredKinds = [
  ["command", "aCommand", "command()({ run() { return 1; } })"],
  ["query", "aQuery", "query()({ run() { return 1; } })"],
  ["guard", "aGuard", "guard()({ run() { return true; } })"],
  ["hook", "aHook", "hook({ run() {} })"],
  ["expose", "anExposure", "expose({})"],
  ["listener", "aListener", "listener({})"],
  ["scheduler", "aScheduler", "scheduler({})"],
  ["publisher", "aPublisher", "publisher<string>()"],
  ["topic", "aTopic", "topic({})"],
  ["broadcast", "aBroadcast", "broadcast({})"],
  ["unit-of-work", "aWork", "unitOfWork({})"],
  ["writer", "aWriter", "writer()({})"],
  ["operation", "anOperation", "operation()({})"],
  ["reader", "aReader", "reader()({})"],
  ["capability", "aCapability", 'capability()({ name: "stamp", fields: [] })'],
  ["model", "aModel", "model()({})"],
  ["error", "aFailure", 'error("Failed")'],
  ["unit", "aUnit", "unit({ factory: () => 1 })"],
  ["resource", "aResource", "resource({ initialize: () => 1 })"],
  ["config", "aConfig", "config({ LEVEL: (value: unknown) => value })"],
  ["plug", "aPlug", "plug({ port: aPublisher, bind: () => ({}) })"],
  ["decoration", "aDecoration", "decorate(aUnit, { wrap: (inner) => inner })"],
] as const;
const declaredKindsSource = `import { command, query, guard, expose, listener, scheduler, publisher, topic, broadcast, unitOfWork, writer } from "@openknot-ts/flow";
import { operation, reader, capability, model, error } from "@openknot-ts/behavior";
import { unit, resource, hook, config, plug, decorate } from "@openknot-ts/wire";
import { standalone } from "@openknot-ts/behavior";
${declaredKinds.map(([, name, declaration]) => `export const ${name} = ${declaration};`).join("\n")}
// An alias is the same declaration, and a standalone use of an operation is a composition: neither is a node of its own.
export const aliased = aModel;
export const standing = standalone(anOperation);
`;

const applicationOf = async (root: string, file = "app.ts") => {
  const found = (await staticTargets(root)).find(
    (item) => item.application.id.startsWith("static:app:") && item.application.file === file,
  );
  assert.ok(found, file);
  return found.graph;
};
const reached = (graph: Graph) =>
  graph.definitions.map((node) => [node.id, node.names, nodeIdentity(node, graph.root)] as const);

test("a primitive of each kind that nothing uses is a node of the application, with an identity, and is no input and no provider", async (t) => {
  const root = await workspace(t, "studio-declared-kinds-");
  await files(root, { "app.ts": emptyApp, "declared.ts": declaredKindsSource });
  const graph = await applicationOf(root);
  for (const [kind, name] of declaredKinds) {
    const nodes = graph.definitions.filter((node) => node.names.includes(name));
    assert.equal(nodes.length, 1, `${kind} ${name}`);
    assert.equal(nodes[0]!.kind, kind, name);
    assert.ok(nodeIdentity(nodes[0]!, graph.root), name);
    assert.ok(!graph.inputs?.includes(nodes[0]!.id), name);
    assert.ok(!graph.composition?.some(({ entries }) => entries.some(({ id }) => id === nodes[0]!.id)), name);
  }
  assert.equal(graphProblem(graph), undefined);
  assert.equal(graph.definitions.filter((node) => node.kind === "model").length, 1);
  assert.ok(unusedNames(graph).includes("anOperation"));
  assert.ok(!graph.definitions.some((node) => node.names.includes("aliased") || node.names.includes("standing")));
  const standing = (await staticTargets(root)).find((item) =>
    item.application.id.startsWith("static:behavior:declared.ts:"),
  );
  const operations = standing!.graph.definitions.filter((node) => node.kind === "operation");
  assert.equal(operations.length, 1);
  assert.ok(!unusedNames(standing!.graph).includes("anOperation"));
});

test("what a declaration that nothing uses adds comes after the nodes that the application reaches, and changes none of them", async (t) => {
  const root = await workspace(t, "studio-declared-stable-");
  const app = `import { defineApplication, runApplication } from "@openknot-ts/wire";
import { command, expose } from "@openknot-ts/flow";
const handler = command()({ run() { return 1; } });
const endpoint = expose({ handler });
runApplication(defineApplication({ inputs: [endpoint] }));
`;
  await files(root, { "app.ts": app });
  const before = await applicationOf(root);
  await files(root, {
    "unrelated.ts": 'import { model } from "@openknot-ts/behavior"; export const Unrelated = model()({});\n',
  });
  const after = await applicationOf(root);
  assert.ok(after.definitions.some((node) => node.names.includes("Unrelated")));
  assert.deepEqual(reached(after).slice(0, before.definitions.length), reached(before));
  assert.deepEqual(after.inputs, before.inputs);
});

test("a factory that is called is a node for each call, and one that nothing calls is none", async (t) => {
  const root = await workspace(t, "studio-declared-factories-");
  const app = `import { defineApplication, runApplication } from "@openknot-ts/wire";
import { command, expose, query } from "@openknot-ts/flow";
const make = () => command()({ run() { return 1; } });
const makeQuery = () => query()({ run() { return 1; } });
const first = make();
const second = make();
runApplication(defineApplication({ inputs: [expose({ handler: first }), expose({ handler: second })] }));
`;
  await files(root, { "app.ts": app });
  const graph = await applicationOf(root);
  const commands = graph.definitions.filter((node) => node.kind === "command");
  assert.equal(commands.length, 2);
  assert.equal(new Set(commands.map((node) => node.instance)).size, 2);
  assert.ok(!graph.definitions.some((node) => node.kind === "query"));
  // The constants that the same factory makes are nodes too, with the twins that the application reaches left as they are.
  await files(root, {
    "more.ts":
      'import { command } from "@openknot-ts/flow"; const make = () => command()({ run() { return 2; } }); export const third = make();\n',
  });
  const more = await applicationOf(root);
  assert.equal(more.definitions.filter((node) => node.kind === "command").length, 3);
  assert.deepEqual(reached(more).slice(0, graph.definitions.length), reached(graph));
});

test("an application sees the primitives of the packages that it loads and of no other, and none of a test", async (t) => {
  const root = await workspace(t, "studio-declared-packages-");
  const model = (name: string) =>
    `import { model } from "@openknot-ts/behavior"; export const ${name} = model()({});\n`;
  await files(root, {
    "one/package.json": packageManifest({ name: "one" }),
    "one/app.ts": emptyApp,
    "one/model.ts": model("OnlyOne"),
    "two/package.json": packageManifest({ name: "two" }),
    "two/app.ts": emptyApp,
    "two/model.ts": model("OnlyTwo"),
    "two/test/model.ts": model("InATest"),
  });
  const names = async (file: string) =>
    (await applicationOf(root, file)).definitions.flatMap((node) => node.names).sort();
  assert.deepEqual(await names("one/app.ts"), ["OnlyOne"]);
  assert.deepEqual(await names("two/app.ts"), ["OnlyTwo"]);
});

for (const [kind, code] of [
  ["a reader", 'import { reader } from "@openknot-ts/behavior"; export const Lonely = reader()({});\n'],
  ["a unit", 'import { unit } from "@openknot-ts/wire"; export const Lonely = unit({ factory: () => 1 });\n'],
  [
    "an error",
    'import { error } from "@openknot-ts/behavior"; export const Lonely = error("Lonely", () => "lonely");\n',
  ],
] as const) {
  test(`a declaration in a file that nothing imports, which holds only ${kind}, is a node, with a tsconfig and without one`, async (t) => {
    const without = await workspace(t, "studio-declared-lonely-");
    await files(without, { "app.ts": emptyApp, "lonely.ts": code });
    assert.deepEqual(
      (await applicationOf(without)).definitions.flatMap((node) => node.names),
      ["Lonely"],
    );
    const configured = await temporaryWorkspace(t, "studio-declared-lonely-config-");
    await files(configured, { "app.ts": emptyApp, "lonely.ts": code });
    assert.deepEqual(
      (await applicationOf(configured)).definitions.flatMap((node) => node.names),
      ["Lonely"],
    );
  });
}

test("a declaration in a file that nothing imports, which holds only what a function of another package of the OpenKnot scope makes, is a node and is unused, with a tsconfig and without one", async (t) => {
  const code =
    'import { gateway } from "@openknot-ts/acme-gateway"; export const Lonely = gateway({ requirements: {} });\n';
  for (const root of [
    await workspace(t, "studio-declared-scope-"),
    await temporaryWorkspace(t, "studio-declared-scope-config-"),
  ]) {
    const gateway = join(root, "node_modules/@openknot-ts/acme-gateway");
    await mkdir(gateway, { recursive: true });
    await writeFile(
      join(gateway, "package.json"),
      JSON.stringify({
        name: "@openknot-ts/acme-gateway",
        version: "1.0.0",
        type: "module",
        main: "index.js",
        types: "index.d.ts",
      }),
    );
    await writeFile(join(gateway, "index.js"), "export const gateway = () => 1;\n");
    await writeFile(
      join(gateway, "index.d.ts"),
      `import type { Provider } from "@openknot-ts/wire";
export declare function gateway<const R extends Record<string, never>>(options: { requirements: R }): Provider<unknown, never, "unit", R>;
`,
    );
    await files(root, { "app.ts": emptyApp, "lonely.ts": code });
    const graph = await applicationOf(root);
    assert.deepEqual(
      graph.definitions.flatMap((node) => node.names),
      ["Lonely"],
    );
    assert.deepEqual(unusedNames(graph), ["Lonely"]);
  }
});

test("a declaration that cannot be read through is a node, and the graph that is reached is the graph without it", async (t) => {
  const root = await workspace(t, "studio-declared-unresolved-");
  const app = `import { defineApplication, runApplication } from "@openknot-ts/wire";
import { command, expose } from "@openknot-ts/flow";
const handler = command()({ run() { return 1; } });
runApplication(defineApplication({ inputs: [expose({ handler })] }));
`;
  await files(root, { "app.ts": app });
  const before = await applicationOf(root);
  await files(root, {
    "orphan.ts":
      'import { operation } from "@openknot-ts/behavior"; export const Orphan = operation()({ requirements: { missing: nowhere }, run() {} });\n',
  });
  const after = await applicationOf(root);
  assert.ok(after.definitions.some((node) => node.names.includes("Orphan")));
  assert.equal(graphProblem(after), undefined);
  assert.deepEqual(reached(after).slice(0, before.definitions.length), reached(before));
});

test("a primitive is a node by default, by a factory, or in CommonJS, while destructured factory results appear only when reached", async (t) => {
  const root = await workspace(t, "studio-declared-forms-");
  const behavior = fileURLToPath(new URL("../../openknot-behavior/dist/index.js", import.meta.url));
  await files(root, {
    "app.ts": emptyApp,
    "default.ts": 'import { model } from "@openknot-ts/behavior"; export default model()({});\n',
    "made.ts":
      'import { model } from "@openknot-ts/behavior"; const makeModel = () => model()({}); export const Made = makeModel();\n',
    "pair.ts":
      'import { model } from "@openknot-ts/behavior"; const makePair = () => ({ left: model()({}), right: model()({}) }); export const { left, right } = makePair();\n',
    "legacy.cts": `import { model } from ${JSON.stringify(behavior)}; exports.Legacy = model()({});\n`,
  });
  const names = (await applicationOf(root)).definitions.flatMap((node) => node.names).sort();
  assert.deepEqual(names, ["Legacy", "Made", "default"]);
});

const selectionFlows = {
  "package.json": moduleManifest,
  "a/flow.ts": `import { expose } from "@openknot-ts/flow";
import { provideFlow } from "@openknot-ts/flow/wire";
export const ep = expose({});
export const mainFlow = provideFlow([ep]);`,
  "b/flow.ts": `import { command, expose } from "@openknot-ts/flow";
import { provideFlow } from "@openknot-ts/flow/wire";
const dyn = command()({ get requirements() { return JSON.parse("{}"); }, run() {} });
export const oep = expose({ handler: dyn });
export const otherFlow = provideFlow([oep]);`,
  "c/flow.ts": `import { expose } from "@openknot-ts/flow";
import { provideFlow } from "@openknot-ts/flow/wire";
export const tep = expose({});
export const thirdFlow = provideFlow([tep]);`,
};

test("an exclusion that names a Flow is decided: what it excludes is unused, and nothing is unresolved", async (t) => {
  const root = await workspace(t, "studio-exclude-decided-");
  await files(root, {
    ...selectionFlows,
    "launch.ts": `import { defineApplication, runApplication } from "@openknot-ts/wire";
import { mainFlow } from "./a/flow.ts";
import { otherFlow } from "./b/flow.ts";
runApplication(defineApplication({ modules: [mainFlow.exclude([otherFlow])] }));`,
  });
  const { graph } = await pick(root, "static:app:", "launch.ts");
  assert.equal(graph.unresolved, undefined);
  // The nodes of the excluded Flow ("dyn", "oep"), the default Unit of Work that only "dyn" uses, and "tep", which the package
  // declares and no module of the launch lists. "ep" is the selected module's own, and wired.
  assert.deepEqual(unusedNames(graph), ["oep", "dyn", "defaultUnitOfWork", "tep"]);
  assert.deepEqual(graph.problems, [
    {
      message: texts.analysis.runtimeBinding('JSON.parse("{}")'),
      source: { file: join(root, "b/flow.ts"), line: 3, column: 52 },
    },
  ]);
});

test("a selection nested in an exclude list leaves the outer one decided, and a node that takes a freed id is not unresolved", async (t) => {
  const root = await workspace(t, "studio-exclude-nested-");
  await files(root, {
    ...selectionFlows,
    "launch.ts": `import { defineApplication, runApplication } from "@openknot-ts/wire";
import { mainFlow } from "./a/flow.ts";
import { otherFlow } from "./b/flow.ts";
import { thirdFlow } from "./c/flow.ts";
declare const flag: boolean;
runApplication(defineApplication({ modules: [mainFlow.exclude([otherFlow.when(flag)]), thirdFlow] }));`,
  });
  const { graph } = await pick(root, "static:app:", "launch.ts");
  assert.equal(graph.unresolved, undefined);
  assert.ok(!unusedNames(graph).includes("tep"));
  assert.ok(!unusedNames(graph).includes("ep"));
});

test("an includeOnly of no node is decided: the module has no roots, and its nodes are unused and not unresolved", async (t) => {
  const root = await workspace(t, "studio-include-none-");
  await files(root, {
    ...selectionFlows,
    "launch.ts": `import { defineApplication, runApplication } from "@openknot-ts/wire";
import { mainFlow } from "./a/flow.ts";
runApplication(defineApplication({ modules: [mainFlow.includeOnly([])] }));`,
  });
  const { graph } = await pick(root, "static:app:", "launch.ts");
  assert.equal(graph.unresolved, undefined);
  assert.ok(unusedNames(graph).includes("ep"));
});

test("an includeOnly that cannot be decided leaves the inputs and the modules around it as they are", async (t) => {
  const root = await workspace(t, "studio-include-undecided-around-");
  await files(root, {
    ...selectionFlows,
    "own.ts": `import { expose } from "@openknot-ts/flow";
export const own = expose({});`,
    "launch.ts": `import { defineApplication, runApplication } from "@openknot-ts/wire";
import { mainFlow } from "./a/flow.ts";
import { thirdFlow } from "./c/flow.ts";
import { own } from "./own.ts";
declare const list: readonly any[];
runApplication(defineApplication({ inputs: [own], modules: [mainFlow.includeOnly(list), thirdFlow] }));`,
  });
  const { graph } = await pick(root, "static:app:", "launch.ts");
  const names = (ids: number[] = []) => ids.map((id) => graph.definitions.find((node) => node.id === id)!.names[0]);
  // The undecided module is undecided and wired by nothing, and the module after it is what it is.
  assert.deepEqual(names(graph.inputs), ["own", "tep"]);
  assert.deepEqual(names(graph.unresolved), ["ep"]);
  assert.ok(unusedNames(graph).includes("ep"));
  assert.ok(!unusedNames(graph).includes("tep"));
});

const wrapperApps = `import { runApplication, defineApplication } from "@openknot-ts/wire";
import { command } from "@openknot-ts/flow";
const one = command()({}); const two = command()({}); const three = command()({});
const users = defineApplication({ inputs: [one] });
const audit = defineApplication({ inputs: [two] });
const billing = defineApplication({ inputs: [three] });
`;

/** The starts of a workspace by ID, with the first node that each wires. */
async function startsOf(t: TestContext, source: string) {
  const root = await workspace(t, "studio-wrapper-applications-");
  await files(root, { "main.ts": source });
  return new Map(
    (await staticTargets(root))
      .filter(({ application }) => application.id.startsWith("static:app:"))
      .map((target) => [target.application.id, target.graph.definitions[0]?.names[0]] as const),
  );
}

test("a launch that a wrapper makes is named by the application that each call gives it, so a call added above leaves the others as they are", async (t) => {
  const boot = "const boot = (app: unknown) => runApplication(app);\n";
  const before = await startsOf(t, `${wrapperApps}${boot}boot(users);\nboot(audit);\n`);
  assert.deepEqual(
    [...before],
    [
      ["static:app:main.ts:(module):users:1", "one"],
      ["static:app:main.ts:(module):audit:1", "two"],
    ],
  );
  const after = await startsOf(t, `${wrapperApps}${boot}boot(billing);\nboot(users);\nboot(audit);\n`);
  assert.equal(after.get("static:app:main.ts:(module):audit:1"), "two");
  assert.equal(after.get("static:app:main.ts:(module):users:1"), "one");
  assert.equal(after.get("static:app:main.ts:(module):billing:1"), "three");
});

test("the application that a start names is the identifier written at the outermost call: two wrappers deep, whatever a wrapper does with it, and nothing for an expression or a member", async (t) => {
  const header = `${wrapperApps}const boot = (app: unknown) => runApplication(app);\nconst start = (given: unknown) => boot(given);\n`;
  const names = async (code: string) =>
    [...(await startsOf(t, `${header}${code}\n`)).keys()].map((id) => id.split(":").slice(4, 5)[0]);
  assert.deepEqual(await names("start(users);"), ["users"]);
  assert.deepEqual(await names("function change(app: unknown) { app = audit; runApplication(app); } change(users);"), [
    "users",
  ]);
  assert.deepEqual(await names("runApplication(users);"), ["users"]);
  assert.deepEqual(
    await names("declare const flag: boolean; const built = flag ? users : audit; runApplication(built);"),
    ["built"],
  );
  assert.deepEqual(await names("boot({ app: users });"), [""]);
  assert.deepEqual(await names("runApplication(defineApplication({}));"), [""]);
  assert.deepEqual(await names("declare const buildApp: (flag: boolean) => unknown; runApplication(buildApp(true));"), [
    "",
  ]);
  assert.deepEqual(await names("const apps = { users }; runApplication(apps.users);"), [""]);
});

test("a start names the application that it is given as written, whatever a loop or a branch of its wrapper does with it", async (t) => {
  const names = async (code: string) =>
    [...(await startsOf(t, `${wrapperApps}${code}\n`)).keys()].map((id) => id.split(":").slice(4, 5)[0]);
  for (const body of [
    "for (let step = 0; step < 2; step++) { app = audit; }",
    "do { app = audit; } while (flag);",
    "outer: while (flag) { app = audit; break outer; }",
    "if (flag) { app = audit; }",
  ]) {
    assert.deepEqual(
      await names(
        `declare const flag: boolean; function again(app: unknown) { ${body} runApplication(app); } again(users);`,
      ),
      ["users"],
      body,
    );
  }
});

/** What the containers of a file are called and identified by, in source order. */
async function namedContainers(t: TestContext, file: string, code: string) {
  const root = await workspace(t, "studio-unnamed-containers-");
  await files(root, { [file]: `${wrapperApps}${code}` });
  return (await staticTargets(root))
    .filter(({ application }) => application.id.startsWith("static:app:"))
    .map(({ application }) => ({ id: application.id, name: application.name, launch: application.launch?.name }));
}

test("a container is called by its application, or else by the short path of its file, with the declaration that holds its launch", async (t) => {
  const launches = await namedContainers(
    t,
    "apps/services/src/index.ts",
    `const boot = ({ app }: { app: unknown }) => runApplication(app);
runApplication(defineApplication({ inputs: [one] }));
boot({ app: users });
runApplication(users);
export default runApplication(audit);`,
  );
  assert.deepEqual(
    launches.map(({ name, launch }) => [name, launch]),
    [
      ["a/s/src/index.ts · (module)", "a/s/src/index.ts · (module)"],
      ["a/s/src/index.ts · (module) #2", "a/s/src/index.ts · (module) #2"],
      ["users · (module)", "users · (module)"],
      ["audit · default", "audit · default"],
    ],
  );
});

test("unnamed containers that different declarations of a file start have different names", async (t) => {
  const launches = await namedContainers(
    t,
    "apps/services/src/main.ts",
    `export const a = runApplication(defineApplication({ inputs: [one] }));
export const b = runApplication(defineApplication({ inputs: [two] }));`,
  );
  assert.deepEqual(
    launches.map(({ name }) => name),
    ["a/s/src/main.ts · a", "a/s/src/main.ts · b"],
  );
  const started = await namedContainers(
    t,
    "apps/services/src/main.ts",
    `const start = () => runApplication(defineApplication({ inputs: [one] }));
const a = start();
const b = start();`,
  );
  assert.deepEqual(
    started.map(({ name }) => name),
    ["a/s/src/main.ts · a", "a/s/src/main.ts · b"],
  );
});

test("a number is added to the name of the twins of one declaration and one application, by their rank", async (t) => {
  const launches = await namedContainers(
    t,
    "main.ts",
    `runApplication(users);
runApplication(audit);
runApplication(users);`,
  );
  assert.deepEqual(
    launches.map(({ name }) => name),
    ["users · (module)", "audit · (module)", "users · (module) #2"],
  );
});

test("a container is held by the declaration that the launch is in, whatever its name is written as, and by the module when no declaration is", async (t) => {
  const named = async (code: string) => (await namedContainers(t, "main.ts", code)).map(({ name }) => name);
  // A pattern of names is held by the names that it binds, in order, however it is written.
  assert.deepEqual(await named("export const { a } = { a: runApplication(users) };"), ["users · a"]);
  assert.deepEqual(await named("const [first] = [runApplication(users)];"), ["users · first"]);
  assert.deepEqual(await named("const { a, b: { c }, ...d } = { a: 1, b: { c: 2 }, d: runApplication(users) };"), [
    "users · a, c, d",
  ]);
  assert.deepEqual(await named("const { server: server } = { server: runApplication(users) };"), ["users · server"]);
  assert.deepEqual(await named("const {} = runApplication(users);"), ["users · (module)"]);
  assert.deepEqual(await named("const [] = runApplication(users);"), ["users · (module)"]);
  assert.deepEqual(await named("export const outer = (() => { const {} = runApplication(users); })();"), [
    "main.ts · outer",
  ]);
  // The declaration of the call that starts it, at the module level, holds it: a wrapper that is called holds none, and a call of one that a declaration holds is held by that declaration.
  assert.deepEqual(
    await named("function outer() { const inner = () => runApplication(users); return inner(); }\nouter();"),
    ["main.ts · (module)"],
  );
  assert.deepEqual(
    await named("const server = { start: () => runApplication(users) };\nconst started = server.start();"),
    ["main.ts · started"],
  );
  assert.deepEqual(await named("const result = (() => runApplication(users))();"), ["main.ts · result"]);
});

test("launches inside classes are not containers and do not affect module ranks", async (t) => {
  const launches = await namedContainers(
    t,
    "main.ts",
    `
class Host { static app = runApplication(users); start() { return runApplication(users); } }
const Other = class { field = runApplication(users); };
const boot = (app) => runApplication(app);
class Server { start() { return boot(users); } static start() { return boot(users); } static { boot(users); } }
new Server().start();
Server.start();
class K { static boot(app) { return runApplication(app); } boot(app) { return runApplication(app); } }
K.boot(users);
new K().boot(users);
class F { static make() { return (app) => runApplication(app); } }
F.make()(users);
class C { static boot = (app) => runApplication(app); }
C.boot(users);
class R { static run(f) { return f(users); } }
R.run(boot);
runApplication(users);
runApplication(users);`,
  );
  assert.deepEqual(
    launches.map(({ name, id }) => [name, id]),
    [
      ["users · (module)", "static:app:main.ts:(module):users:1"],
      ["users · (module) #2", "static:app:main.ts:(module):users:2"],
    ],
  );
  const object = await namedContainers(
    t,
    "main.ts",
    `const k = { boot(app) { return runApplication(app); } }; k.boot(users);`,
  );
  assert.deepEqual(
    object.map(({ name }) => name),
    ["users · (module)"],
  );
  const argument = await namedContainers(
    t,
    "main.ts",
    `class R { static run(f) { return f(users); } } R.run(runApplication(users));`,
  );
  assert.deepEqual(
    argument.map(({ name }) => name),
    ["users · (module)"],
  );
});

test("a launch that holds a pattern of names keeps its ID and its name when the pattern is written another way", async (t) => {
  const written = (pattern: string) =>
    namedContainers(t, "apps/services/src/main.ts", `const ${pattern} = runApplication(users);`);
  const [compact] = await written("{server}");
  const [spaced] = await written("{ server }");
  const [renamed] = await written("{ server: server }");
  assert.equal(compact!.name, "users · server");
  assert.deepEqual(spaced, compact);
  assert.deepEqual(renamed, compact);
});

test("a launch added above another of the same application in a file leaves the name and the ID of the other as they were", async (t) => {
  const prod = "export const prod = runApplication(users);\n";
  const before = await namedContainers(t, "main.ts", prod);
  const after = await namedContainers(t, "main.ts", `export const staging = runApplication(users);\n${prod}`);
  assert.equal(before.length, 1);
  assert.deepEqual(
    after.find(({ id }) => id === before[0]!.id),
    before[0],
  );
  assert.deepEqual(
    after.map(({ name }) => name),
    ["users · staging", "users · prod"],
  );
});

/** The starts of a workspace, each with what it wires first and the problems that its graph has about a runtime binding. */
async function describedStarts(t: TestContext, source: string) {
  const root = await workspace(t, "studio-captured-applications-");
  await files(root, { "main.ts": source });
  return (await staticTargets(root))
    .filter(({ application }) => application.id.startsWith("static:app:"))
    .map((target) => ({
      first: target.graph.definitions[0]?.names[0],
      problems: target.graph.problems
        .filter(({ message }) => message.includes("Runtime binding"))
        .map(({ message, source }) => `${relative(root, source!.file)}:${source!.line} ${message}`),
    }));
}

test("a spread of an object that was written to holds what a variable held when the object was written", async (t) => {
  const starts = await describedStarts(
    t,
    `${wrapperApps}let app = users;
const base = { app };
app = audit;
base.extra = 1;
const boot = ({ app }: { app: unknown }) => runApplication(app);
boot({ ...base });
`,
  );
  assert.deepEqual(starts, [{ first: "one", problems: [] }]);
});

test("an object that a branch may write to leaves the binding of its start unresolved, and its graph says so", async (t) => {
  const starts = await describedStarts(
    t,
    `${wrapperApps}declare const flag: boolean;
const config = { app: users };
if (flag) config.app = audit;
const boot = ({ app }: { app: unknown }) => runApplication(app);
boot(config);
`,
  );
  assert.deepEqual(starts, [
    { first: "one", problems: ["main.ts:10 Runtime binding cannot be resolved statically (app)"] },
  ]);
});

test("memoized Map factories in closures and modules resolve shared and distinct guards with their tags", async (t) => {
  const root = await workspace(t, "studio-memoized-guards-");
  await files(root, {
    "main.ts": `import { failure, success } from "@openknot-ts/behavior";
import { command, expose, guard, query } from "@openknot-ts/flow";
import { defineApplication, runApplication } from "@openknot-ts/wire";

const Audience = { Coordinator: "coordinator", Volunteer: "volunteer" } as const;

function defineAccess() {
  const findAccess = query<string, boolean>()({ run: async () => success(true) });
  function requiresPermission(permission: string) {
    return guard({
      tag: \`access.requires.\${permission}\`,
      requirements: { findAccess },
      run: async () => success(),
    });
  }
  const guards = new Map<string, ReturnType<typeof requiresPermission>>();
  function requires(permission: string) {
    const known = guards.get(permission) ?? requiresPermission(permission);
    guards.set(permission, known);
    return known;
  }
  return { requires, findAccess };
}

const access = defineAccess();
const streamGuards = new Map<string, ReturnType<typeof guard>>();
function streamGuard(permission: string, only: string | null) {
  const key = \`\${permission}/\${only ?? "any"}\`;
  const known = streamGuards.get(key);
  if (known !== undefined) {
    return known;
  }
  const made = guard({
    tag: \`stream.\${key}\`,
    run: async () => failure(new Error("denied")),
  });
  streamGuards.set(key, made);
  return made;
}

const runCmd = command<void, void>()({ run: async () => success(undefined) });
export const activate = expose({ guards: { access: access.requires("update:dept") }, handler: runCmd });
export const deactivate = expose({ guards: { access: access.requires("update:dept") }, handler: runCmd });
export const create = expose({ guards: { access: access.requires("create:dept") }, handler: runCmd });
export const watchA = expose({ guards: { access: streamGuard("watch:act", Audience.Coordinator) }, handler: runCmd });
export const watchB = expose({ guards: { access: streamGuard("watch:act", Audience.Coordinator) }, handler: runCmd });
export const watchAny = expose({ guards: { access: streamGuard("watch:act", null) }, handler: runCmd });
runApplication(defineApplication({ inputs: [activate, deactivate, create, watchA, watchB, watchAny] }));
`,
  });
  const result = (await applicationGraph(root)).structuredContent;
  assert.ok("descriptionGraph" in result);
  const graph = result.descriptionGraph as Graph;
  assert.deepEqual(graph.problems, []);
  const guards = graph.definitions.filter((d) => d.kind === "guard");
  assert.deepEqual(guards.map((g) => g.names).sort(), [
    ["access.requires.create:dept"],
    ["access.requires.update:dept"],
    ["stream.watch:act/any"],
    ["stream.watch:act/coordinator"],
  ]);
  const guardIdOf = (exposeName: string) =>
    graph.definitions
      .find((d) => d.kind === "expose" && d.names.includes(exposeName))!
      .sections!.find((s) => s.name === "guards")!.entries[0]!.id;
  // Same key shares the same guard node; different keys create distinct guard nodes.
  assert.equal(guardIdOf("activate"), guardIdOf("deactivate"));
  assert.notEqual(guardIdOf("activate"), guardIdOf("create"));
  assert.equal(guardIdOf("watchA"), guardIdOf("watchB"));
  assert.notEqual(guardIdOf("watchA"), guardIdOf("watchAny"));
});

test("what a factory returns is told apart by what its call is bound to, or by the call", async (t) => {
  const root = await workspace(t, "studio-made-");
  await files(root, {
    "main.ts": `import { success } from "@openknot-ts/behavior";
import { command, expose, guard, query, reader } from "@openknot-ts/flow";
import { defineApplication, runApplication } from "@openknot-ts/wire";
declare const strict: { level: number };
const byId = (permission: string, options?: unknown) => query()({ run: async () => success([permission, options]) });
const cache = new Map<string, ReturnType<typeof guard>>();
function requires(permission: string) {
  const known = cache.get(permission);
  if (known !== undefined) return known;
  const made = guard({ run: async () => success() });
  cache.set(permission, made);
  return made;
}
const wrapped = (permission: string) => requires(\`wrapped:\${permission}\`);
const tagged = (tag: string) => guard({ tag, run: async () => success() });
const admin = requires("admin");
const ports = (() => { const inner = query()({ run: async () => success() }); return { inner }; })();
export const a = expose({ guards: { access: requires("read") }, handler: byId("a", strict) });
export const b = expose({ guards: { access: admin }, handler: byId("b", { level: 1 }) });
export const c = expose({ guards: { access: tagged("policy") }, handler: ports.inner });
export const d = expose({ guards: { access: wrapped("read") }, handler: byId("d") });
runApplication(defineApplication({ inputs: [a, b, c, d] }));
`,
  });
  const graph = await applicationOf(root, "main.ts");
  assert.deepEqual(graph.problems, []);
  const shown = (kind: string) =>
    graph.definitions
      .filter((node) => node.kind === kind)
      .map(shownName)
      .sort();
  assert.deepEqual(shown("guard"), ["admin", "policy", 'requires("read")', 'wrapped("read")']);
  // A constant of a factory that is no more than a part of what it returns keeps its name.
  assert.deepEqual(shown("query"), ['byId("a", strict)', 'byId("b", …)', 'byId("d")', "inner"]);
});

for (const [given, shared] of [
  ["first", true],
  ["second", false],
] as const) {
  test(`a memoized guard that two files ask for is ${shared ? "one when both give the same" : "unresolved when they differ in what is not its key"}`, async (t) => {
    const root = await workspace(t, "studio-cache-files-");
    await files(root, {
      "policy.ts": `import { guard } from "@openknot-ts/flow";
const cache = new Map<string, ReturnType<typeof guard>>();
export function policy(key: string, tag: string) {
  const result = cache.get(key) ?? guard({ tag, run: async () => true });
  cache.set(key, result);
  return result;
}`,
      "one.ts": `import { policy } from "./policy.ts";\nexport const one = policy("read", "first");`,
      "two.ts": `import { policy } from "./policy.ts";\nexport const two = policy("read", "${given}");`,
      "main.ts":
        exposureFixture +
        `import { one } from "./one.ts";
import { two } from "./two.ts";
const endpoint = expose({ handler, guards: { one, two } });
runApplication(defineApplication({ inputs: [endpoint] }));`,
    });
    const graph = await applicationOf(root, "main.ts");
    const ids = graph.definitions
      .find(({ kind }) => kind === "expose")!
      .sections!.find(({ name }) => name === "guards")!
      .entries.map(({ id }) => id);
    if (shared) {
      assert.deepEqual(graph.problems, []);
      assert.equal(ids[0], ids[1]);
    } else {
      // Which file runs first is not known, so what one of the calls gets is not either.
      assert.ok(graph.problems.some(({ message }) => message.includes('policy("read"')));
      assert.equal(ids.filter((id) => id === undefined).length, 1);
    }
  });
}

test("memoized Map factory with a non-static key stays unresolved instead of guessing", async (t) => {
  const root = await workspace(t, "studio-memoized-dynamic-");
  await files(root, {
    "main.ts": `import { success } from "@openknot-ts/behavior";
import { command, expose, guard } from "@openknot-ts/flow";
import { defineApplication, runApplication } from "@openknot-ts/wire";
declare const dynamicPerm: string;
const cache = new Map<string, ReturnType<typeof guard>>();
function requires(permission: string) {
  const known = cache.get(permission) ?? guard({ run: async () => success() });
  cache.set(permission, known);
  return known;
}
const runCmd = command<void, void>()({ run: async () => success(undefined) });
export const endpoint = expose({ guards: { access: requires(dynamicPerm) }, handler: runCmd });
runApplication(defineApplication({ inputs: [endpoint] }));
`,
  });
  const result = (await applicationGraph(root)).structuredContent;
  assert.ok("descriptionGraph" in result);
  const graph = result.descriptionGraph as Graph;
  assert.equal(graph.definitions.filter((d) => d.kind === "guard").length, 0);
  assert.ok(graph.problems.some(({ message }) => message.includes("requires(dynamicPerm)")));
});

test("destructured and property-accessed .members on compose() factories resolve their member ports", async (t) => {
  const root = await workspace(t, "studio-compose-members-");
  await files(root, {
    "main.ts": `import { reader, success } from "@openknot-ts/behavior";
import { command, expose, query } from "@openknot-ts/flow";
import { defineApplication, runApplication } from "@openknot-ts/wire";

function createPorts() {
  const findOne = reader<(id: string) => Promise<string>>()();
  const findMany = reader<(ids: string[]) => Promise<string[]>>()();
  return { readers: reader.compose({ findOne, findMany }) };
}

function createFlow() {
  const ports = createPorts();
  const { findOne } = ports.readers.members;
  const load = query<string, string>()({
    requirements: { findOne, findMany: ports.readers.members.findMany },
    run: async (id) => success(id),
  });
  return { load };
}

const flow = createFlow();
const run = command<string, string>()({ requirements: { load: flow.load }, run: async (id) => success(id) });
export const api = expose({ handler: run });
runApplication(defineApplication({ inputs: [api] }));
`,
  });
  const result = (await applicationGraph(root)).structuredContent;
  assert.ok("descriptionGraph" in result);
  const graph = result.descriptionGraph as Graph;
  assert.deepEqual(graph.problems, []);
  const load = graph.definitions.find((d) => d.kind === "query" && d.names.includes("load"))!;
  const reqNames = load
    .sections!.find((s) => s.name === "requirements")!
    .entries.map((e) => [e.name, e.id !== undefined]);
  assert.deepEqual(reqNames, [
    ["findOne", true],
    ["findMany", true],
  ]);
});

test("Flow namespaces expose runtime definitions without reporting exported interfaces or types as missing ports", async (t) => {
  const root = await workspace(t, "studio-flow-types-");
  await files(root, {
    "ports.ts": `import { publisher } from "@openknot-ts/flow";
export interface Message { readonly text: string }
export type Batch = readonly Message[];
export const messages = publisher<Message>();`,
    "main.ts": `import { provideFlow } from "@openknot-ts/flow/wire";
import * as ports from "./ports.ts";
export const flow = provideFlow([ports]);`,
  });
  const { graph } = (await staticTargets(root))[0]!;
  assert.deepEqual(graph.problems, []);
  assert.deepEqual(
    graph.definitions.map(({ kind, names }) => [kind, names]),
    [["publisher", ["messages"]]],
  );
});

test("a guard factory reading and writing different keys cannot establish a shared guard", async (t) => {
  const root = await workspace(t, "studio-unmatched-cache-");
  await files(root, {
    "main.ts":
      exposureFixture +
      `import { guard } from "@openknot-ts/flow";
const cache = new Map<string, ReturnType<typeof guard>>();
function requires(permission: string) {
  const known = cache.get(permission) ?? guard({ tag: permission, run: async () => true });
  cache.set("last", known);
  return known;
}
const endpoint = expose({ guards: { access: requires("read") }, handler });
runApplication(defineApplication({ inputs: [endpoint] }));`,
  });
  const graph = await applicationOf(root, "main.ts");
  assert.ok(graph.problems.some(({ message }) => message.includes('requires("read")')));
  assert.ok(!graph.definitions.some(({ kind }) => kind === "guard"));
});

test("memoized guards follow initialization order and delete only the matching key", async (t) => {
  const root = await workspace(t, "studio-cache-order-");
  await files(root, {
    "main.ts":
      exposureFixture +
      `import { guard } from "@openknot-ts/flow";
const cache = new Map<string, ReturnType<typeof guard>>();
function policy(key: string, tag: string) {
  const result = cache.get(key) ?? guard({ tag, run: async () => true });
  cache.set(key, result);
  return result;
}
const initial = policy;
initial("read", "original");
const other = policy("write", "other");
const second = policy("read", "duplicate");
cache.delete("read");
const third = policy("read", "replacement");
const fourth = policy("write", "wrong");
const endpoint = expose({handler, guards: {fourth, third, second, other}});
runApplication(defineApplication({ inputs: [endpoint] }));`,
  });
  const graph = await applicationOf(root, "main.ts");
  assert.deepEqual(graph.problems, []);
  assert.deepEqual(
    graph.definitions
      .filter((n) => n.kind === "guard")
      .map((n) => n.names[0])
      .sort(),
    ["original", "other", "replacement"],
  );
});

test("an exposure forwarding a reader uses the default query unit of work", async (t) => {
  const root = await workspace(t, "studio-reader-scope-");
  await files(root, {
    "main.ts":
      exposureFixture +
      `import { reader } from "@openknot-ts/behavior";
const load = reader<() => Promise<string>>();
const endpoint = expose({handler:load});
runApplication(defineApplication({inputs:[endpoint]}));`,
  });
  const graph = await applicationOf(root, "main.ts");
  const input = graph.definitions.find((n) => n.kind === "expose")!;
  const unit = graph.definitions.find((n) => n.kind === "unit-of-work");
  assert.ok(unit);
  assert.equal(input.sections?.find((s) => s.name === "unitOfWork")?.entries[0]?.id, unit.id);
});

for (const mutation of [
  "if (flag) cache.clear();",
  "cache.delete(dynamicKey);",
  "const alias = cache; alias.clear();",
  "if (flag) policy('read', 'earlier');",
  "flag && policy('read', 'earlier');",
  "flag ? policy('read', 'earlier') : undefined;",
  "const initial = policy; if (flag) initial('read', 'earlier');",
]) {
  test(`a memoized guard stays unresolved when the cache history is unknown: ${mutation}`, async (t) => {
    const root = await workspace(t, "studio-unknown-cache-");
    await files(root, {
      "main.ts":
        exposureFixture +
        `import { guard } from "@openknot-ts/flow";
declare const flag: boolean, dynamicKey: string;
const cache = new Map<string, ReturnType<typeof guard>>();
function policy(key: string, tag: string) {
  const result = cache.get(key) ?? guard({ tag, run: async () => true });
  cache.set(key, result);
  return result;
}
${mutation}
const endpoint = expose({handler, guards: {access: policy("read","latest")}});
runApplication(defineApplication({inputs:[endpoint]}));`,
    });
    const graph = await applicationOf(root, "main.ts");
    assert.ok(graph.problems.some(({ message }) => message.includes('policy("read","latest")')));
    assert.ok(!graph.definitions.some((n) => n.kind === "guard"));
  });
}
