import { applicationGraph } from "../src/application-graph.ts";
import { compositionGroups, nodeName, refreshedDeclaration } from "../src/graph.ts";
import type { Graph } from "../src/graph.ts";
import { readGeneratedModule } from "../src/source-map.ts";
import { sourceFiles } from "../src/static-graph.ts";
import { targetIndex } from "../src/target-index.ts";
import {
  commonJsApi,
  commonJsExportTypes,
  connectStudioIn,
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
import { join } from "node:path";
import { test } from "node:test";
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
    const graph = structuredContent.descriptionGraph;
    assert.deepEqual(
      graph.inputs?.map((id) => graph.definitions.find((node) => node.id === id)?.kind),
      roots,
    );
    await writeFile(file, exposureFixture + uncertainSource);
    const result = await applicationGraph(root);
    assert.ok("descriptionGraph" in result.structuredContent);
    const uncertain = result.structuredContent.descriptionGraph;
    assert.deepEqual(uncertain.inputs, []);
    assert.ok(uncertain.problems.some((problem) => problem.endsWith(`(${unresolved})`)));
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
  const graph = structuredContent.descriptionGraph;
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
  assert.deepEqual(
    targets.map(({ application }) => application.name),
    ["two", "selected"],
  );
  for (const [target, name] of [
    [targets[0]!, "two"],
    [targets[1]!, "one"],
  ] as const) {
    assert.deepEqual(
      target.graph.definitions.filter((node) => node.kind === "expose").flatMap((node) => node.names),
      [name],
    );
  }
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
  const targets = await staticTargets(root);
  assert.deepEqual(
    targets.map(({ application }) => application.name),
    ["composed", "distinct", "independent"],
  );
  assert.deepEqual(targets[0]!.graph.definitions.filter((node) => node.kind === "expose").map(nodeName), ["a"]);
  await writeFile(
    entry,
    composition.replace("export const composed", "const composed").replace("export const direct", "const direct"),
  );
  const aliasOnly = await staticTargets(root);
  assert.deepEqual(
    aliasOnly.map(({ application }) => application.name),
    ["alias", "distinct", "independent"],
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
  const graph = structuredContent.descriptionGraph;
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
  const exposure = result.descriptionGraph.definitions.find((node) =>
    result.descriptionGraph.inputs?.includes(node.id),
  );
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
  const rejected = (await applicationGraph(root)).structuredContent;
  assert.ok("descriptionGraph" in rejected);
  assert.ok(rejected.descriptionGraph.problems.includes(diagnostic));
  assert.deepEqual(rejected.descriptionGraph.inputs, []);
  assert.ok(rejected.descriptionGraph.definitions.every((node) => node.kind !== "expose"));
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
        assert.equal(
          app.graph.definitions.some((node) => node.names.includes("carrier")),
          false,
        );
        assert.equal(
          app.graph.definitions.some((node) => node.names.includes("dependency")),
          order !== "absent",
        );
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
    assert.equal(
      targets.some(({ application }) => application.file === "ports.cts" && application.id.startsWith("static:flow:")),
      expected,
      "picker",
    );
    assert.equal(
      app.graph.definitions.some((node) => node.names.includes("endpoint")),
      expected,
      "graph",
    );
    assert.equal(
      app.graph.inputs?.some((id) => app.graph.definitions.find((node) => node.id === id)?.names.includes("endpoint")),
      expected,
      "App inputs",
    );
    assert.equal(
      app.graph.problems.some((problem) => problem.endsWith("(ports)")),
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
  const targets = await staticTargets(root);
  assert.deepEqual(
    targets.map(({ application }) => application.name),
    ["publicEndpoint"],
  );
  assert.equal(targets[0]!.application.line, 4);
  const exposure = targets[0]!.graph.definitions.find((node) => node.kind === "expose");
  assert.equal(exposure?.location?.file, file);
  assert.equal(exposure?.location?.line, 2);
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
    structuredContent.descriptionGraph.app?.sections?.[0]?.entries.map((entry) => entry.name),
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
  assert.ok(app.graph.problems.some((problem) => problem.endsWith("(ports[index])")));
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
    assert.ok(!unresolved.graph.definitions.some((node) => node.location?.file === source), data);
    assert.ok(
      unresolved.graph.problems.some((problem) => problem.endsWith("(app)")),
      data,
    );
  }
  await rm(join(root, "dist/factory.d.mts.map"));
  await writeFile(join(root, "dist/factory.d.mts"), "declare const app: unknown; export default app;");
  const missing = (await staticTargets(root)).find((item) => item.application.kind === "app")!;
  assert.ok(missing.graph.problems.some((problem) => problem.endsWith("(app)")));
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
    const source = `import { expose } from "@openknot-ts/flow"; declare const key: string; declare const unknown: any;
const base = { endpoint: expose({}) }; export const { endpoint } = { ...base, ${override} };`;
    await writeFile(file, source);
    assert.ok(!(await staticTargets(root)).some((target) => target.application.name === "endpoint"), override);
    await writeFile(file, source.replace(`${override} };`, `${override}, endpoint: expose({}) };`));
    assert.ok(
      (await staticTargets(root)).some((target) => target.application.name === "endpoint"),
      override,
    );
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
  assert.ok(
    targets.some(
      (target) =>
        target.application.name === "getRole" && target.graph.definitions.some((node) => node.kind === "expose"),
    ),
  );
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
  const flow = targets.find((item) => item.application.id.startsWith("static:flow:"));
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
  const targets = await staticTargets(root);
  assert.ok(targets.some((target) => target.application.name === "job"));
  assert.ok(targets.some((target) => target.application.name === "action"));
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
  assert.ok((await staticTargets(root)).some((target) => target.application.name === "endpoint"));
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
  assert.equal(targets[0]!.application.name, "endpoint");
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
    assert.equal(
      app.graph.definitions.some((node) => node.names.includes("endpoint")),
      expected,
      `graph: ${body}`,
    );
    assert.equal(
      targets.some((item) => item.application.id.startsWith("static:flow:") && item.application.file === "ports.cts"),
      expected,
      `picker: ${body}`,
    );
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
  assert.ok(!unresolved.graph.definitions.some((node) => node.location?.file === source));
  assert.ok(unresolved.graph.problems.some((problem) => problem.includes("make()")));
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
  assert.equal(
    app.graph.definitions.some((node) => node.names.includes("one") || node.names.includes("foreign")),
    false,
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
    assert.ok(!app.graph.definitions.some((node) => node.names.includes("unrelated")));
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
    (item) => item.application.file === "flow.ts" && item.application.name === "flow",
  );
  assert.ok(flow);
  assert.ok(flow.graph.definitions.some((node) => node.names.includes("one")));
  assert.ok(!flow.graph.definitions.some((node) => node.names.includes("two")));
  await writeFile(
    join(root, "flow.ts"),
    `import { expose } from "@openknot-ts/flow"; import { provideFlow } from "@openknot-ts/flow/wire"; export const one = expose({}); export const two = expose({}); export const flow = provideFlow([one, two]).includeOnly([one]);`,
  );
  const selected = (await staticTargets(root)).filter((item) => item.application.file === "flow.ts");
  assert.ok(selected.some((item) => item.application.name === "flow"));
  assert.ok(selected.some((item) => item.application.name === "two"));
  assert.ok(!selected.some((item) => item.application.name === "one"));
  await writeFile(
    join(root, "flow.ts"),
    `import { expose } from "@openknot-ts/flow"; import { provideFlow } from "@openknot-ts/flow/wire"; export const one = expose({}); export const foreign = expose({}); export const flow = provideFlow([one]).includeOnly([foreign]);`,
  );
  const invalid = (await staticTargets(root)).find(
    (item) => item.application.file === "flow.ts" && item.application.name === "flow",
  );
  assert.ok(invalid);
  assert.equal(invalid.graph.definitions.filter((node) => node.kind === "expose").length, 0);
  const independent = (await staticTargets(root)).find(
    (item) => item.application.file === "flow.ts" && item.application.name === "one",
  );
  assert.ok(independent?.graph.definitions.some((node) => node.names.includes("foreign")));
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
    const graph = structuredContent.descriptionGraph;
    assert.deepEqual(
      graph.app?.sections?.find((section) => section.name === "inputs")?.entries.map((entry) => entry.name),
      expectedRoots,
    );
    assert.ok(graph.definitions.every((node) => nodeName(node) !== "b"));
    const work = expectedRoots.length === 1 ? ["shared"] : ["exclusive", "shared"];
    assert.deepEqual(
      graph.definitions
        .filter((node) => node.kind === "unit-of-work")
        .map(nodeName)
        .sort(),
      work,
    );
  }
});

test("module requiredBy keeps the plug that binds an active handler requirement", async (t) => {
  const root = await temporaryWorkspace(t, "studio-required-binding-");
  const source = `import { composeModule, defineApplication, plug } from "@openknot-ts/wire";
import { expose, command, publisher } from "@openknot-ts/flow";
import { provideFlow } from "@openknot-ts/flow/wire";
const store = publisher();
const implementation = plug({ port: store, bind: () => () => {} });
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
  const runtimePort = described.definitions.find((node) => node.kind === "publisher");
  const runtimeHandler = described.definitions.find((node) => node.kind === "command");
  assert.equal(runtimePort?.binding, "implementation");
  assert.ok(runtimeHandler && describedEdges(runtimeHandler).includes(runtimePort.id));
  const adapter = runtimePort.dependencies.find((edge) => edge.name === "outputAdapter")?.id;
  assert.equal(described.definitions.find((node) => node.id === adapter)?.kind, "plug");

  await writeFile(
    join(root, "main.mts"),
    source + '\nimport { runApplication } from "@openknot-ts/wire"; runApplication(app);',
  );
  const { structuredContent } = await applicationGraph(root);
  assert.ok("descriptionGraph" in structuredContent);
  const graph = structuredContent.descriptionGraph;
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
});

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
  const targets = await staticTargets(root);
  assert.deepEqual(
    targets
      .filter((item) => item.application.id.startsWith("static:flow:"))
      .map((item) => item.application.name)
      .sort(),
    ["alone", "endpoint"],
  );
  assert.ok(
    targets
      .find((item) => item.application.name === "endpoint")
      ?.graph.definitions.some((node) => node.names.includes("create")),
  );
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
    targets
      .filter((item) => item.application.id.startsWith("static:flow:"))
      .map((item) => item.application.name)
      .sort(),
    ["alone", "endpoint"],
  );
  assert.ok(
    targets
      .find((item) => item.application.name === "endpoint")
      ?.graph.definitions.some((node) => node.kind === "command"),
  );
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
  assert.ok(apps[0]!.graph.problems.some((problem) => problem.includes("cannot be resolved")));
  const nested = `import { runApplication, defineApplication } from "@openknot-ts/wire";
import { expose } from "@openknot-ts/flow";
const endpoint = expose({}); const base = { inputs: [endpoint] };
const later = { ...base, get inputs() { return unknownInputs; } };
runApplication(defineApplication({ ...base, ...later }));`;
  await writeFile(join(root, "main.ts"), nested);
  const graph = (await staticTargets(root)).find((target) => target.application.id.startsWith("static:app:"))!.graph;
  assert.deepEqual(graph.inputs, []);
  assert.ok(graph.problems.some((problem) => problem.includes("cannot be resolved")));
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
    (await staticTargets(root)).find((target) => target.application.id.startsWith("static:flow:"))!.graph;
  await writeFile(file, source);
  const first = await fetch();
  const selected = first.definitions.find((node) => node.kind === "expose")!;
  assert.ok(selected.location?.declaration);
  await writeFile(file, `\n\n${source}`);
  const moved = await fetch();
  const retained = refreshedDeclaration(selected, moved, first);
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
  assert.ok(graph.problems.some((problem) => problem.includes("options")));
  assert.ok(graph.problems.some((problem) => problem.includes("inputs")));
  assert.ok(graph.problems.some((problem) => problem.includes("escaped")));
  assert.ok(graph.problems.some((problem) => problem.includes("requirements")));
  assert.ok(!graph.definitions.some((node) => node.names.includes("old")));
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
      target.graph.problems.some((problem) => problem.includes("cannot be resolved statically")),
      code,
    );
  }
});

test("wrapper invocations produce separate Apps identified by position under their anchor", async (t) => {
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
  assert.ok(!changedArgument[0]!.graph.definitions.some((node) => node.names.includes("one")));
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
  // Starts under one anchor are identified by position, so reordering keeps the IDs and swaps what they show.
  assert.deepEqual(
    reordered.map((target) => target.application.id),
    first.map((target) => target.application.id),
  );
  assert.deepEqual(
    reordered.map((target) => target.graph.definitions[0]?.names[0]),
    ["two", "one"],
  );
  await writeFile(file, `${header}boot(a);\nboot(a);\n`);
  const ambiguous = await projects();
  assert.equal(ambiguous.length, 2);
  assert.ok(ambiguous.every((target) => target.application.ambiguous));
  assert.equal(new Set(ambiguous.map((target) => target.application.id)).size, 2);
  await writeFile(
    file,
    `${header}\nfunction recursive(app: unknown) { if (Math.random()) recursive(app); return runApplication(app); }\nrecursive(a);`,
  );
  const recursive = await projects();
  assert.equal(recursive.length, 1);
  assert.ok(recursive[0]!.graph.problems.some((problem) => problem.includes("recursion")));
  assert.ok(recursive[0]!.graph.problems.some((problem) => problem.includes("control flow")));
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
    assert.equal(
      app.graph.definitions.some((node) => node.names.includes("action")),
      entry.expected,
      entry.load + ` verbatim=${entry.verbatim}`,
    );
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
      app.graph.definitions.some((node) => node.kind === "expose"),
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
  assert.ok(!app.graph.definitions.some((node) => node.names.includes("endpoint") || node.names.includes("renamed")));
  await writeFile(
    join(root, "main.ts"),
    `import { defineApplication, runApplication } from "@openknot-ts/wire"; import type { endpoint } from "./ports.js"; runApplication(defineApplication({ modules: [endpoint] }));`,
  );
  const direct = (await staticTargets(root)).find((item) => item.application.id.startsWith("static:app:"));
  assert.ok(direct);
  assert.ok(!direct.graph.definitions.some((node) => node.names.includes("endpoint")));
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
  assert.ok((await projects())[0]!.graph.problems.some((problem) => problem.includes("control flow")));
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
  const targets = (await staticTargets(root)).filter((item) => item.application.id.startsWith("static:flow:"));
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
  assert.ok(!(await graph()).definitions.some((node) => node.location?.file === source));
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
  assert.ok(missing.problems.some((problem) => problem.includes("part")));
});

test("refresh retains a unique static declaration moved to another line", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "studio-move-declaration-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, "node_modules/@openknot-ts"), { recursive: true });
  await symlink(new URL("../../openknot-flow", import.meta.url).pathname, join(root, "node_modules/@openknot-ts/flow"));
  const file = join(root, "main.ts");
  const source = 'import { command } from "@openknot-ts/flow";\nconst job = command()({});\n';
  await writeFile(file, source);
  const before = (await staticTargets(root)).find((item) => item.application.id.startsWith("static:flow:"))!.graph;
  await writeFile(file, `\n\n${source}`);
  const after = (await staticTargets(root)).find((item) => item.application.id.startsWith("static:flow:"))!.graph;
  const selected = refreshedDeclaration(before.definitions[0]!, after, before);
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
  assert.equal(refreshedDeclaration(job, moved, before)?.location?.line, job.location!.line + 2);
  await writeFile(file, `${header}${first}${second}runApplication(defineApplication({ inputs: [second()] }));`);
  const otherScope = await graph();
  assert.equal(refreshedDeclaration(job, otherScope, before), undefined);
  await writeFile(file, `${header}${second}runApplication(defineApplication({ inputs: [second()] }));`);
  const replaced = await graph();
  assert.ok(replaced.definitions.find((node) => node.names.includes("job"))?.location?.declaration);
  assert.equal(refreshedDeclaration(job, replaced, before), undefined);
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
  assert.ok(graph.problems.some((problem) => problem.includes("[key]")));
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
  const targets = await staticTargets(root);
  assert.ok(targets.some((item) => item.application.name === "job" && item.application.id.startsWith("static:flow:")));
  assert.equal(targets.length, 1);
  assert.ok(!targets.some((item) => ["action", "task", "policy"].includes(item.application.name)));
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
      .find((item) => item.application.name === "flows")
      ?.graph.definitions.some((node) => node.names.includes("job")),
  );
  assert.ok(
    targets
      .find((item) => item.application.name === "behaviors")
      ?.graph.definitions.some((node) => node.names.includes("action")),
  );
  assert.ok(targets.every((item) => !item.graph.definitions.some((node) => node.names.includes("unrelated"))));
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
  const nodes = (result.descriptionGraph as Graph).definitions;
  const action = nodes.find((node) => node.kind === "command")!;
  const database = nodes.find((node) => node.kind === "unit-of-work")!;
  const audit = nodes.find((node) => node.kind === "hook")!;
  const model = nodes.find((node) => node.kind === "model")!;
  const capability = nodes.find((node) => node.kind === "capability")!;
  assert.equal(action.dependencies.find((edge) => edge.name === "unitOfWork")?.id, database.id);
  assert.equal(database.dependencies.find((edge) => edge.name === "hooks.beforeCommit")?.id, audit.id);
  assert.equal(model.dependencies.find((edge) => edge.name === "capabilities")?.id, capability.id);
  assert.ok([database, audit, model, capability].every((node) => node.location?.file === join(root, "main.ts")));
  assert.ok(!nodes.some((node) => node.names.includes("unused")));
  const uncertainEndpoint = nodes.find((node) => node.names.includes("uncertainEndpoint"));
  const uncertain = nodes.find(
    (node) => node.id === uncertainEndpoint?.dependencies.find((edge) => edge.name === "handler")?.id,
  );
  assert.ok(uncertain);
  assert.ok(!uncertain.dependencies.some((edge) => edge.name === "unitOfWork" && edge.id !== undefined));
  assert.ok((result.descriptionGraph as Graph).problems.some((problem) => problem.includes("runtimeOptions")));
});

test("package exports group aliased declarations across modules and leave standalone modules accessible", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "studio-package-exports-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const pkg = join(root, "pkg");
  await mkdir(join(pkg, "src"), { recursive: true });
  await mkdir(join(root, "node_modules/@openknot-ts"), { recursive: true });
  for (const name of ["flow", "behavior"]) {
    await symlink(
      new URL(`../../openknot-${name}`, import.meta.url).pathname,
      join(root, `node_modules/@openknot-ts/${name}`),
    );
  }
  await writeFile(
    join(pkg, "package.json"),
    packageManifest({
      name: "example",
      type: "module",
      exports: { ".": { types: "./dist/index.d.ts", import: "./dist/index.js" }, "./first": "./dist/first.js" },
    }),
  );
  await writeFile(
    join(pkg, "tsconfig.build.json"),
    JSON.stringify({ compilerOptions: { rootDir: "src", outDir: "dist" } }),
  );
  await writeFile(
    join(pkg, "src/index.ts"),
    `export { first as renamed } from "./first.ts"; export { second } from "./second.ts"; export { internal as publicAction } from "./action.ts";`,
  );
  await writeFile(
    join(pkg, "src/first.ts"),
    `import { command } from "@openknot-ts/flow"; export const first = command()({});`,
  );
  await writeFile(
    join(pkg, "src/second.ts"),
    `import { expose, command } from "@openknot-ts/flow"; const handler = command()({}); export const second = expose({ handler });`,
  );
  await writeFile(
    join(pkg, "src/action.ts"),
    `import { operation } from "@openknot-ts/behavior"; export const internal = operation({});`,
  );
  await writeFile(
    join(root, "independent.ts"),
    `import { operation } from "@openknot-ts/behavior"; export const action = operation({});`,
  );
  const listed = await staticTargets(root, undefined, null);
  assert.equal(listed.filter((item) => item.application.id.startsWith("static:flow:")).length, 1);
  const flow = listed.find((item) => item.application.id.startsWith("static:flow:"))!;
  const behavior = listed.find((item) => item.application.file === "independent.ts")!;
  const publicBehavior = listed.find(
    (item) => item.application.file === "pkg/src/index.ts" && item.application.id.startsWith("static:behavior:"),
  )!;
  assert.equal(flow.application.file, "pkg/src/index.ts");
  assert.equal(behavior.application.file, "independent.ts");
  assert.equal(behavior.graph.definitions.length, 0);
  assert.equal(publicBehavior.graph.definitions.length, 0);
  assert.equal(
    flow.graph.definitions.find((node) => node.names.includes("first"))?.location?.file,
    join(pkg, "src/first.ts"),
  );
  assert.equal(
    flow.graph.definitions.find((node) => node.names.includes("second"))?.location?.file,
    join(pkg, "src/second.ts"),
  );
  const second = flow.graph.definitions.find((node) => node.names.includes("second"))!;
  const handlerId = second.sections?.find((section) => section.name === "handler")?.entries[0]?.id;
  assert.equal(flow.graph.definitions.find((node) => node.id === handlerId)?.kind, "command");
  const selected = await staticTargets(root, undefined, behavior.application.id);
  assert.ok(
    selected
      .find((item) => item.application.id === behavior.application.id)
      ?.graph.definitions.some((node) => node.names.includes("action")),
  );
  assert.equal(selected.find((item) => item.application.id === flow.application.id)?.graph.definitions.length, 0);
  const publicSelected = await staticTargets(root, undefined, publicBehavior.application.id);
  assert.equal(
    publicSelected
      .find((item) => item.application.id === publicBehavior.application.id)
      ?.graph.definitions.find((node) => node.names.includes("internal"))?.location?.file,
    join(pkg, "src/action.ts"),
  );
});

test("wildcard package exports use their concrete source entry", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "studio-wildcard-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, "src"), { recursive: true });
  await mkdir(join(root, "node_modules/@openknot-ts"), { recursive: true });
  await symlink(new URL("../../openknot-flow", import.meta.url).pathname, join(root, "node_modules/@openknot-ts/flow"));
  await writeFile(
    join(root, "package.json"),
    packageManifest({ name: "wild", exports: { "./ports/*": "./src/*.ts" } }),
  );
  await writeFile(
    join(root, "src/ports.ts"),
    `import { command } from "@openknot-ts/flow"; export const task = command()({});`,
  );
  const targets = await staticTargets(root, undefined, null);
  assert.equal(targets.length, 1);
  assert.equal(targets[0]!.application.id, "static:flow:src/ports.ts:module");
  assert.ok(targets[0]!.graph.definitions.some((node) => node.names.includes("task")));
  await writeFile(
    join(root, "package.json"),
    packageManifest({
      name: "wild",
      exports: { "./*": "./src/*.ts", "./blocked": null },
    }),
  );
  await writeFile(
    join(root, "src/blocked.ts"),
    'import { command } from "@openknot-ts/flow"; export const blocked = command()({ run() {} });',
  );
  execFileSync(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      'import assert from "node:assert/strict"; assert.throws(() => import.meta.resolve("wild/blocked"), { code: "ERR_PACKAGE_PATH_NOT_EXPORTED" });',
    ],
    { cwd: root },
  );
  const blocked = await staticTargets(root, undefined, null);
  const named = (file: string) => blocked.find(({ application }) => application.file === file)?.application;
  assert.deepEqual(named("src/ports.ts"), {
    id: "static:flow:src/ports.ts:module",
    kind: "flow",
    name: "wild",
    file: "src/ports.ts",
    line: 1,
  });
  assert.notEqual(named("src/blocked.ts")?.name, "wild");
});

test("the active ESM export groups both exposures in one public Flow", async (t) => {
  const root = await temporaryWorkspace(t, "studio-conditional-entry-");
  const manifest = (exports: Record<string, string>) =>
    writeFile(join(root, "package.json"), packageManifest({ name: "conditional-flow", type: "module", exports }));
  await manifest({ import: "./index.ts", default: "./zzz.ts" });
  for (const name of ["first", "second"]) {
    await writeFile(
      join(root, `${name}.ts`),
      `import { expose } from "@openknot-ts/flow"; export const ${name} = expose({});`,
    );
  }
  await writeFile(join(root, "index.ts"), 'export { first } from "./first.ts"; export { second } from "./second.ts";');
  await writeFile(join(root, "zzz.ts"), 'export { first } from "./first.ts";');
  const nodeEntry = () =>
    execFileSync(
      process.execPath,
      ["--input-type=module", "-e", 'console.log(import.meta.resolve("conditional-flow"));'],
      { cwd: root, encoding: "utf8" },
    ).trim();
  assert.equal(nodeEntry(), new URL("index.ts", `file://${root}/`).href);
  const targets = await staticTargets(root);
  assert.deepEqual(
    targets.map((target) => target.application.id),
    ["static:flow:index.ts:module"],
  );
  assert.deepEqual(
    targets[0]!.graph.definitions
      .filter((node) => node.kind === "expose")
      .flatMap((node) => node.names)
      .sort(),
    ["first", "second"],
  );
  await manifest({ default: "./zzz.ts", import: "./index.ts" });
  assert.equal(nodeEntry(), new URL("zzz.ts", `file://${root}/`).href);
  const reversed = await staticTargets(root);
  assert.deepEqual(
    reversed.map((target) => target.application.id),
    ["static:flow:second.ts:module", "static:flow:zzz.ts:module"],
  );
});

test("compiled package entries use fresh declaration maps without inferred build directories", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "studio-mapped-entry-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, "src"), { recursive: true });
  await mkdir(join(root, "output"), { recursive: true });
  await mkdir(join(root, "node_modules/@openknot-ts"), { recursive: true });
  await symlink(new URL("../../openknot-flow", import.meta.url).pathname, join(root, "node_modules/@openknot-ts/flow"));
  await writeFile(
    join(root, "package.json"),
    packageManifest({ name: "mapped", exports: { ".": { types: "./output/api.d.ts" } } }),
  );
  const source = 'export const job = command()({});\nimport { command } from "@openknot-ts/flow";\n';
  await writeFile(join(root, "src/actual.ts"), source);
  await writeFile(
    join(root, "output/api.d.ts"),
    "export declare const job: unknown;\n//# sourceMappingURL=api.d.ts.map",
  );
  await writeFile(
    join(root, "output/api.d.ts.map"),
    JSON.stringify({
      version: 3,
      sources: ["../src/actual.ts"],
      names: [],
      mappings: "qBAAa",
      sourcesContent: [source],
    }),
  );
  const targets = await staticTargets(root, undefined, null);
  assert.equal(targets.length, 1);
  assert.equal(targets[0]!.application.name, "mapped");
  assert.equal(targets[0]!.application.file, "src/actual.ts");
  assert.equal(targets[0]!.graph.definitions[0]?.location?.file, join(root, "src/actual.ts"));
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
    const target = (await staticTargets(pkg, undefined, null)).find(
      (item) => item.application.name === `mapped-${ext}`,
    );
    assert.ok(target, ext);
    assert.equal(target.application.file, `src/index.${ext}`);
    assert.equal(target.graph.definitions.find((node) => node.names.includes("job"))?.location?.file, source);
    assert.equal(target.graph.definitions.find((node) => node.names.includes("job"))?.location?.line, 3);
  }
});

test("two startups retain distinct overrides and reject the old definition ID", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "studio-started-definition-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, "node_modules/@openknot-ts"), { recursive: true });
  await symlink(new URL("../../openknot-wire", import.meta.url).pathname, join(root, "node_modules/@openknot-ts/wire"));
  await writeFile(
    join(root, "definition.ts"),
    `import { defineApplication, unit } from "@openknot-ts/wire";
export const dependency = unit({ factory: () => 1 });
export const app = defineApplication({ modules: [dependency] });`,
  );
  await writeFile(
    join(root, "main.ts"),
    `import { runApplication, override } from "@openknot-ts/wire";
import { app as base, dependency } from "./definition.ts";
const boot = (value: unknown, replacement: unknown) => runApplication(value, { overrides: [override(dependency, replacement)] });
boot(base, 1); boot(base, 2); runApplication(base, { overrides: [{ target: dependency, value: 3 }] });`,
  );
  const result = (await applicationGraph(root)).structuredContent;
  const startups = result.applications.filter((item) => item.id.startsWith("static:app:"));
  assert.equal(startups.length, 3);
  const values: string[] = [];
  for (const startup of startups) {
    const selected = (await applicationGraph(root, startup.id)).structuredContent;
    assert.ok("descriptionGraph" in selected && selected.descriptionGraph);
    const dependency = selected.descriptionGraph.definitions.find((node) => node.names.includes("dependency"));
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
  await writeFile(
    join(root, "main.ts"),
    `import { runApplication, defineApplication, unit } from "@openknot-ts/wire";
const used = unit({ factory: () => 1 });
runApplication(defineApplication({ inputs: [used] }));`,
  );
  const before = (await applicationGraph(root)).structuredContent;
  await writeFile(
    join(root, "unrelated.ts"),
    `import { unit } from "@openknot-ts/wire";\n${Array.from({ length: 1000 }, (_, i) => `const item${i} = unit({ factory: () => ${i} });`).join("\n")}`,
  );
  const after = (await applicationGraph(root)).structuredContent;
  assert.deepEqual(after.applications, before.applications);
  assert.ok("descriptionGraph" in before && "descriptionGraph" in after);
  assert.deepEqual(after.descriptionGraph, before.descriptionGraph);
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
  assert.ok(!target.graph.problems.some((problem) => problem.includes("alias()")));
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
  const project = apps.find((item) => item.id.startsWith("static:app:"));
  const flow = apps.find((item) => item.id.startsWith("static:flow:"));
  const behavior = apps.find((item) => item.id.startsWith("static:behavior:"));
  assert.ok(project && flow && behavior);
  const selected = (await applicationGraph(root, project.id)).structuredContent;
  assert.equal("error" in selected, false);
  const graph = (selected as { descriptionGraph: Graph }).descriptionGraph;
  assert.ok(graph.definitions.some((node) => node.kind === "command" && node.binding === "override"));
  assert.ok(graph.definitions.some((node) => node.kind === "operation"));
  assert.ok(graph.definitions.some((node) => node.dependencies.some((edge) => edge.name === "action" && edge.id)));
  assert.ok(
    graph.definitions.some((node) =>
      node.dependencies.some((edge) => edge.name === "maybe" && edge.optional && edge.id),
    ),
  );
  assert.ok(graph.problems.some((problem) => problem.includes("runtimeModules")));
  const flowResult = (await applicationGraph(root, flow.id)).structuredContent;
  assert.equal("kind" in flowResult && flowResult.kind, "flow");
  const flowGraph = (flowResult as { descriptionGraph: Graph }).descriptionGraph;
  const command = flowGraph.definitions.find((node) => node.kind === "command");
  assert.ok(command);
  assert.ok(command.location?.file.endsWith("main.ts"));
  assert.ok(command.dependencies.some((edge) => edge.name === "action" && edge.id));
  const exposureNode = flowGraph.definitions.find((node) => node.kind === "expose");
  assert.ok(exposureNode);
  assert.ok(exposureNode.dependencies.some((edge) => edge.name === "handler" && edge.id));
  assert.equal(exposureNode.references.length, 1);
  const behaviorResult = (await applicationGraph(root, behavior.id)).structuredContent;
  assert.equal("kind" in behaviorResult && behaviorResult.kind, "behavior");
  assert.ok(
    (behaviorResult as { descriptionGraph: Graph }).descriptionGraph.definitions.some(
      (node) => node.kind === "operation" && node.location,
    ),
  );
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
  assert.equal(
    "selectedApplicationId" in result && result.selectedApplicationId,
    staticApps.find((item) => item.id.startsWith("static:app:"))?.id,
  );
  assert.ok(staticApps.some((item) => item.name === "shape" && item.id.startsWith("static:behavior:")));
  assert.ok(!staticApps.some((item) => item.name === "unfinished" || item.name === "makeCommand"));
  assert.equal(staticApps.filter((item) => item.id.startsWith("static:app:")).length, 2);
  const graph = (result as { descriptionGraph: Graph }).descriptionGraph;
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
  assert.ok(graph.problems.some((item) => item.includes("dynamic")));
  assert.ok(!graph.definitions.some((item) => item.names.includes("outside") || item.binding === "override"));
  await writeFile(file, `// unrelated comment\n\n${source}`);
  const refreshed = (await applicationGraph(root)).structuredContent;
  assert.deepEqual(
    refreshed.applications.filter((item) => item.id.startsWith("static:")).map((item) => item.id),
    staticApps.map((item) => item.id),
  );
  // A changed composition is the same Project: its ID resolves to the updated content.
  const projectId = staticApps.find((item) => item.id.startsWith("static:app:"))!.id;
  await writeFile(file, source.replace("inputs: [first, second, uses, connections]", "inputs: [first]"));
  const edited = (await applicationGraph(root, projectId)).structuredContent;
  assert.ok(!("selectionMissing" in edited));
  const editedGraph = (edited as { descriptionGraph: Graph }).descriptionGraph;
  assert.ok(!editedGraph.definitions.some((item) => item.names.includes("connections")));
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
  const inputs = `import { runApplication, defineApplication } from "@openknot-ts/wire";
import { command } from "@openknot-ts/flow";
const a = command()({}); const b = command()({});\n`;
  for (const [form, start] of [
    ["declared", (list: string) => `const app = await runApplication(defineApplication({ inputs: [${list}] }));`],
    ["anonymous", (list: string) => `await runApplication(defineApplication({ inputs: [${list}] }));`],
  ] as const) {
    const main = join(root, "main.ts");
    await writeFile(main, `${inputs}${start("a")}\n`);
    const before = (await applicationGraph(root)).structuredContent;
    const id = "selectedApplicationId" in before ? before.selectedApplicationId : undefined;
    assert.ok(id?.startsWith("static:app:"), form);
    assert.deepEqual(names((before as { descriptionGraph: Graph }).descriptionGraph), ["a"], form);
    await writeFile(main, `${inputs}${start("a, b")}\n`);
    const after = (await applicationGraph(root, id)).structuredContent;
    assert.ok(!("selectionMissing" in after), form);
    assert.equal("selectedApplicationId" in after && after.selectedApplicationId, id, form);
    assert.deepEqual(names((after as { descriptionGraph: Graph }).descriptionGraph), ["a", "b"], form);
    await rm(main);
  }
  const ports = join(root, "ports.ts");
  const member = (name: string, call: string) => `export const ${name} = ${call};\n`;
  const flowHeader = 'import { expose, listener } from "@openknot-ts/flow";\n';
  await writeFile(ports, `${flowHeader}${member("http", "expose({})")}${member("events", "listener({})")}`);
  const flowId = async () => {
    const result = (await applicationGraph(root)).structuredContent;
    return result.applications.find((item) => item.id.startsWith("static:flow:ports.ts"))?.id;
  };
  const id = await flowId();
  assert.ok(id);
  await writeFile(
    ports,
    `${flowHeader}${member("early", "listener({})")}${member("http", "expose({})")}${member("events", "listener({})")}`,
  );
  assert.equal(await flowId(), id);
  const refreshed = (await applicationGraph(root, id)).structuredContent;
  assert.ok(!("selectionMissing" in refreshed));
  assert.deepEqual(names((refreshed as { descriptionGraph: Graph }).descriptionGraph), ["early", "events", "http"]);
});

test("loose members of a package entry keep one module ID beside explicit compositions", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "studio-package-module-ids-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const scope = join(root, "node_modules/@openknot-ts");
  await mkdir(scope, { recursive: true });
  for (const name of ["wire", "flow", "behavior"]) {
    await symlink(new URL(`../../openknot-${name}`, import.meta.url).pathname, join(scope, name));
  }
  await writeFile(join(root, "package.json"), packageManifest({ type: "module", exports: "./index.ts" }));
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
      kind: "flow",
      source: (extra: string) =>
        `${flowHeader}export const http = expose({});\nexport const module = provideFlow([http]);\n${extra}export const events = listener({});\n`,
      extra: "export const early = listener({});\n",
      names: ["early", "events"],
      barrel: false,
    },
    {
      kind: "behavior",
      source: (extra: string) =>
        `${behaviorHeader}const op = operation({});\nexport const use = standalone(op);\n${extra}export const create = operation({});\n`,
      extra: "export const archive = operation({});\n",
      names: ["archive", "create"],
      barrel: false,
    },
    {
      kind: "flow",
      source: (extra: string) =>
        `${flowHeader}export const http = expose({});\nexport const module = provideFlow([http]);\n${extra}export const events = listener({});\n`,
      extra: "export const early = listener({});\n",
      names: ["early", "events"],
      barrel: true,
    },
  ] as const;
  for (const { kind, source, extra, names, barrel } of cases) {
    const entry = barrel ? "ports.ts" : "index.ts";
    if (barrel) {
      await writeFile(join(root, "index.ts"), 'export * from "./ports.ts";\n');
    }
    await writeFile(join(root, entry), source(""));
    const ids = async () =>
      (await applicationGraph(root)).structuredContent.applications
        .filter((item) => item.id.startsWith(`static:${kind}:`))
        .map((item) => item.id);
    const before = await ids();
    const loose = `static:${kind}:index.ts:module`;
    assert.ok(before.includes(loose), `${kind} ${barrel}: ${before.join(", ")}`);
    // An explicit composition, even one named "module", keeps its own name-based ID beside the module's.
    if (kind === "flow") {
      assert.ok(before.includes(`static:flow:${entry}:module:1`), before.join(", "));
    }
    assert.ok(
      before.every((id) => id === loose || /:[^:]+:\d+$/.test(id)),
      before.join(", "),
    );
    await writeFile(join(root, entry), source(extra));
    assert.deepEqual((await ids()).sort(), before.sort(), `${kind} ${barrel}`);
    const result = (await applicationGraph(root, loose)).structuredContent;
    assert.ok(!("selectionMissing" in result), `${kind} ${barrel}`);
    const graph = (result as { descriptionGraph: Graph }).descriptionGraph;
    for (const name of names) {
      assert.ok(
        graph.definitions.some((node) => node.names.includes(name)),
        `${kind} ${barrel}: ${name}`,
      );
    }
    await rm(join(root, "index.ts"), { force: true });
    await rm(join(root, "ports.ts"), { force: true });
  }
});

test("a package entry's loose members keep one ID and label as an explicit composition comes and goes", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "studio-package-label-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const scope = join(root, "node_modules/@openknot-ts");
  await mkdir(scope, { recursive: true });
  for (const name of ["wire", "flow"]) {
    await symlink(new URL(`../../openknot-${name}`, import.meta.url).pathname, join(scope, name));
  }
  // "." and "./alias" are one file and so one target; "./other" is another entry and another target.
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
    (await applicationGraph(root)).structuredContent.applications
      .filter((item) => item.id.startsWith("static:flow:"))
      .sort((a, b) => a.id.localeCompare(b.id));
  for (const barrel of [false, true]) {
    const source = barrel ? "ports.ts" : "index.ts";
    if (barrel) {
      await writeFile(join(root, "index.ts"), 'export * from "./ports.ts";\n');
    }
    await writeFile(join(root, source), members(false, false));
    const initial = await flowIds();
    assert.deepEqual(
      initial.map((item) => item.id),
      ["static:flow:index.ts:module", "static:flow:other.ts:module"],
      `barrel ${barrel}`,
    );
    const label = initial[0]!;
    assert.deepEqual(
      { name: label.name, file: label.file, line: label.line },
      { name: "entry-pkg", file: "index.ts", line: 1 },
    );
    for (const [explicit, early] of [
      [true, false],
      [true, true],
      [false, true],
      [false, false],
    ] as const) {
      await writeFile(join(root, source), members(explicit, early));
      const listed = await flowIds();
      assert.deepEqual(
        listed.filter((item) => item.file !== "other.ts" && item.id !== label.id).map((item) => item.id),
        explicit ? [`static:flow:${source}:flow:1`] : [],
        `barrel ${barrel} explicit ${explicit}`,
      );
      assert.deepEqual(
        listed.find((item) => item.id === label.id),
        label,
        `barrel ${barrel} explicit ${explicit}`,
      );
      const result = (await applicationGraph(root, label.id)).structuredContent;
      assert.ok(!("selectionMissing" in result), `barrel ${barrel} explicit ${explicit}`);
      assert.equal("selectedApplicationId" in result && result.selectedApplicationId, label.id);
      const names = (result as { descriptionGraph: Graph }).descriptionGraph.definitions.flatMap((node) => node.names);
      // The explicit composition takes the members it selects; the loose ones remain under the module.
      assert.ok(names.includes("events"), `barrel ${barrel} ${names.join()}`);
      assert.equal(names.includes("http"), !explicit, `barrel ${barrel} explicit ${explicit}`);
      assert.equal(names.includes("early"), early, `barrel ${barrel} early ${early}`);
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
    assert.deepEqual([...described].sort(), [
      "static:flow:packages/<umbrella>/src/index.ts:module @acme/<umbrella>: createOrder,audit",
      "static:flow:packages/flow/src/index.ts:module @acme/flow: createOrder",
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
      dependencies: { "@openknot-ts/flow": "*" },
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
    "static:flow:packages/a/index.ts:module a: http",
    "static:flow:packages/b/index.ts:module b: http,jobs",
  ]);
  assert.deepEqual(await describe([...files].reverse()), forward);
});

test("a CommonJS package entry lists its exports as an ESM entry does", async (t) => {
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
    [{ id: "static:flow:index.cts:module", kind: "flow", name: "cjs-pkg", file: "index.cts", line: 1 }],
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
  ["a class method", `class Server { start() { ${viaFactory} } }\nnew Server().start();`],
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
    const apps = (await applicationGraph(root)).structuredContent.applications.filter(({ id }) =>
      id.startsWith("static:app:"),
    );
    assert.ok(apps.length > 0);
    const handlerOf = async (id: string) => {
      const data = (await applicationGraph(root, id)).structuredContent;
      assert.ok("descriptionGraph" in data);
      const graph = data.descriptionGraph as Graph;
      return { graph, node: graph.definitions.find(({ names }) => names.includes("handler"))! };
    };
    const before = await Promise.all(apps.map(({ id }) => handlerOf(id)));
    for (const { node } of before) {
      assert.equal(typeof node.instance, "string");
    }
    assert.equal(new Set(before.map(({ node }) => node.instance)).size, apps.length);
    await writeFile(file, withFactory("// only a comment\n", launches));
    for (const [index, { id }] of apps.entries()) {
      const after = await handlerOf(id);
      assert.equal(after.node.instance, before[index]!.node.instance);
      assert.ok(refreshedDeclaration(before[index]!.node, after.graph, before[index]!.graph), id);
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

test("a launch is found by what it is in every process after another launch is added above it", async (t) => {
  const root = await temporaryWorkspace(t, "studio-launch-refresh-");
  const file = join(root, "main.ts");
  await writeFile(file, `${launches}runApplication(usersApp);\nrunApplication(adminApp);\n`);
  const initial = (await applicationGraph(root)).structuredContent;
  const admin = initial.applications.find(({ name }) => name === "adminApp")!;
  assert.ok(admin.launch);
  const handlers = (data: Awaited<ReturnType<typeof applicationGraph>>["structuredContent"]) => {
    assert.ok("descriptionGraph" in data);
    return (data.descriptionGraph as Graph).definitions.flatMap((node) =>
      node.names.filter((name) => name === "usersCmd" || name === "adminCmd"),
    );
  };
  await writeFile(file, `${launches}runApplication(auditApp);\nrunApplication(usersApp);\nrunApplication(adminApp);\n`);
  // The ID now names another launch, so only the launch says which one is meant.
  const sameId = (await applicationGraph(root, admin.id)).structuredContent;
  assert.deepEqual(handlers(sameId), ["usersCmd"]);
  const inProcess = (await applicationGraph(root, admin.id, admin.launch)).structuredContent;
  assert.deepEqual(handlers(inProcess), ["adminCmd"]);
  assert.notEqual("selectedApplicationId" in inProcess && inProcess.selectedApplicationId, admin.id);
  // Another process, as after a restart or for a second client, resolves it the same way.
  const { client } = await connectStudioIn(root);
  t.after(() => client.close());
  const remote = (
    await client.callTool({ name: "graph", arguments: { applicationId: admin.id, launch: admin.launch } })
  ).structuredContent as typeof inProcess;
  assert.deepEqual(handlers(remote), ["adminCmd"]);
  assert.equal(
    "selectedApplicationId" in remote && remote.selectedApplicationId,
    "selectedApplicationId" in inProcess && inProcess.selectedApplicationId,
  );
  // A launch that is gone is not replaced by the one that took its ID.
  await writeFile(file, `${launches}runApplication(auditApp);\nrunApplication(usersApp);\n`);
  assert.equal((await applicationGraph(root, admin.id, admin.launch)).structuredContent.selectionMissing, true);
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
  const { structuredContent } = await applicationGraph(root);
  assert.ok("descriptionGraph" in structuredContent);
  const graph = structuredContent.descriptionGraph as Graph;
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
      app.graph.problems.some((problem) =>
        /^Runtime binding cannot be resolved statically: main\.c?ts:\d+ /.test(problem),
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
