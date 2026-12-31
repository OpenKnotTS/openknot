import { sameNode } from "./fixtures/graph.ts";
import { connectStudioIn, temporaryWorkspace } from "./fixtures/workspace.ts";
import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";

type Client = Awaited<ReturnType<typeof connectStudioIn>>["client"];

/** What a tool of Studio answers, which is never an error here. */
const called = async (client: Client, name: string, args: Record<string, unknown> = {}) => {
  const result = await client.callTool({ name, arguments: args }, undefined, { timeout: 180_000 });
  assert.equal(result.isError, undefined, JSON.stringify(result.content));
  return result.structuredContent as any;
};

/** The graph of the one container of the workspace: its launch wires a node of the Flow that its package has. */
const containerGraphOf = async (client: Client): Promise<{ definitions: any[] }> => {
  const { selectedApplicationId: applicationId } = await called(client, "studio_graph");
  const { containers } = await called(client, "studio_containers", { applicationId });
  return called(client, "studio_container", { applicationId, containerId: containers[0].id });
};

test("graph locates identities through reexports and refreshes moved declarations", async (t) => {
  const dir = await temporaryWorkspace(t, "studio-fixture-");
  const one = join(dir, "one.ts");
  const head =
    'import { unit } from "@openknot-ts/wire"; const globalThis = 2; void globalThis; function before(): void {} /}/.test("}"); void before;\n';
  const declaration = "export const value = unit({ factory: () => 1 });";
  await writeFile(one, `${head}${declaration}\n`);
  const two =
    '#!/usr/bin/env node\nimport { unit } from "@openknot-ts/wire";\nexport const storage = ({ "readers": { [`value`]: unit({ factory: () => 2 }), [`other`]: unit({ factory: () => 3 }) } } satisfies Record<string, unknown>);\n';
  await writeFile(join(dir, "two.ts"), two);
  await writeFile(
    join(dir, "exports.ts"),
    'export { value as left } from "./one.ts";\nexport { storage } from "./two.ts";\n',
  );
  await writeFile(
    join(dir, "application.ts"),
    'import { runApplication, defineApplication, composeModule, unit } from "@openknot-ts/wire"; import { expose } from "@openknot-ts/flow"; const entry = expose({});\nimport { left, storage } from "./exports.ts";\nconst consumer = unit({ requirements: { left: (left as typeof left), right: (storage.readers["value"] as typeof left), other: storage.readers.other }, factory: () => 1 });\nexport const application = defineApplication({ inputs: [entry], modules: [composeModule({ providers: { consumer } })] }); runApplication(application);\n',
  );
  const { client } = await connectStudioIn(dir);
  t.after(() => client.close());
  const fetch = async () => {
    return (await containerGraphOf(client)).definitions;
  };
  const first = await fetch();
  const consumer = first.find((node) => node.dependencies.some((edge: any) => edge.name === "left"));
  assert.ok(consumer);
  const location = (nodes: any[], key: string) => {
    const id = consumer.dependencies.find((edge: any) => edge.name === key).id;
    const found = nodes.find((node) => node.id === id)?.location;
    if (!found) {
      return undefined;
    }
    const { body, ...rest } = found;
    assert.ok(body);
    return rest;
  };
  assert.deepEqual(location(first, "left"), {
    file: one,
    line: 2,
    declaration: JSON.stringify(["[]", "value"]),
    name: "value",
    uri: `${pathToFileURL(one)}#L2`,
    source: "value = unit({ factory: () => 1 })",
    // The declaration is its statement: from `export` to the `;`.
    endLine: 2,
    offset: head.length,
    endOffset: head.length + declaration.length,
    // The call that defines the node is what the knots may be wired into.
    definition: { offset: head.length + declaration.indexOf("unit("), endOffset: head.length + declaration.length - 1 },
  });
  assert.deepEqual(location(first, "right"), {
    file: join(dir, "two.ts"),
    line: 3,
    declaration: JSON.stringify(["[]", "storage", "readers", "value"]),
    name: "value",
    uri: `${pathToFileURL(join(dir, "two.ts"))}#L3`,
    source: "[`value`]: unit({ factory: () => 2 })",
    // An entry of an object is only itself: from its key to the end of its call.
    endLine: 3,
    offset: two.indexOf("[`value`]"),
    endOffset: two.indexOf("unit({ factory: () => 2 })") + "unit({ factory: () => 2 })".length,
    definition: {
      offset: two.indexOf("unit({ factory: () => 2 })"),
      endOffset: two.indexOf("unit({ factory: () => 2 })") + "unit({ factory: () => 2 })".length,
    },
  });
  assert.equal(location(first, "other")?.declaration, JSON.stringify(["[]", "storage", "readers", "other"]));
  assert.notEqual(location(first, "right")?.declaration, location(first, "other")?.declaration);
  await writeFile(one, `\n\n${head}${declaration}\n`);
  const updated = await fetch();
  assert.deepEqual(location(updated, "left"), {
    file: one,
    line: 4,
    declaration: JSON.stringify(["[]", "value"]),
    name: "value",
    uri: `${pathToFileURL(one)}#L4`,
    source: "value = unit({ factory: () => 1 })",
    endLine: 4,
    offset: head.length + 2,
    endOffset: head.length + 2 + declaration.length,
    definition: {
      offset: head.length + 2 + declaration.indexOf("unit("),
      endOffset: head.length + 2 + declaration.length - 1,
    },
  });
  const old = first.find((node) => node.location?.file === one);
  assert.ok(old);
  const selected = sameNode(old, {}, { definitions: updated, problems: [] });
  assert.equal(selected?.location?.uri, `${pathToFileURL(one)}#L4`);
});

test("only records provable properties, follows aliases and distinguishes dotted keys", async (t) => {
  const dir = await temporaryWorkspace(t, "studio-fixture-");
  const file = join(dir, "application.ts");
  await writeFile(
    file,
    `import { runApplication, defineApplication, composeModule, unit } from "@openknot-ts/wire"; import { expose } from "@openknot-ts/flow"; const entry = expose({});
const original = unit({ factory: () => 1 });
const first = (original as typeof original);
const second = (first satisfies typeof original);
function replacement() { return { value: unit({ factory: () => 2 }) }; }
const hidden = { value: unit({ factory: () => 3 }), ...replacement() };
const hiddenAlias = hidden.value;
const visible = { ...replacement(), value: unit({ factory: () => 4 }) };
function key(): string { return process.env.KEY ?? "value"; }
const dynamic = { value: unit({ factory: () => 7 }), [key()]: unit({ factory: () => 8 }) };
const storage = { ["a.b"]: unit({ factory: () => 5 }), a: { b: unit({ factory: () => 6 }) }, ...{ 123: unit({ factory: () => 9 }) } };
const dynamicAlias = dynamic[key()];
const consumer = unit({ requirements: { alias: second, hidden: hidden.value, hiddenAlias, visible: visible.value, dynamic: dynamic.value, dynamicAlias, numeric: storage[123], dotted: storage["a.b"], nested: storage.a.b }, factory: () => 1 });
export const application = defineApplication({ inputs: [entry], modules: [composeModule({ providers: { consumer } })] }); runApplication(application);
`,
  );
  const { client } = await connectStudioIn(dir);
  t.after(() => client.close());
  const graph = await containerGraphOf(client);
  const consumer = graph.definitions.find((node) => node.dependencies.some((edge: any) => edge.name === "alias"));
  assert.ok(consumer);
  const location = (name: string) =>
    graph.definitions.find((node) => node.id === consumer.dependencies.find((edge: any) => edge.name === name)?.id)
      ?.location;
  assert.equal(location("alias")?.declaration, JSON.stringify(["[]", "original"]));
  assert.equal(location("alias")?.line, 2);
  // The spread of a local function's result replaces the earlier key, and the value is created inside that function.
  for (const name of ["hidden", "hiddenAlias"]) {
    assert.equal(location(name)?.line, 5, name);
    assert.equal(location(name)?.declaration, undefined, name);
  }
  assert.equal(location("dynamic"), undefined);
  assert.equal(location("dynamicAlias"), undefined);
  assert.equal(location("numeric")?.declaration, JSON.stringify(["[]", "storage", "123"]));
  assert.equal(location("visible")?.declaration, JSON.stringify(["[]", "visible", "value"]));
  assert.equal(location("dotted")?.declaration, JSON.stringify(["[]", "storage", "a.b"]));
  assert.equal(location("nested")?.declaration, JSON.stringify(["[]", "storage", "a", "b"]));
});

test("only const bindings are followed, so reassigned bindings resolve to no location", async (t) => {
  const dir = await temporaryWorkspace(t, "studio-fixture-");
  const file = join(dir, "application.ts");
  await writeFile(
    file,
    `import { runApplication, defineApplication, composeModule, unit } from "@openknot-ts/wire"; import { expose } from "@openknot-ts/flow"; const entry = expose({});
const original = unit({ factory: () => 1 });
let reassigned = unit({ factory: () => 7 });
reassigned = unit({ factory: () => 8 });
const alias = reassigned;
const box = { value: reassigned };
const shorthand = { reassigned };
let mutableBox = { value: unit({ factory: () => 9 }) };
mutableBox = { value: unit({ factory: () => 10 }) };
const first = original;
const second = first;
const chain = { value: second };
const consumer = unit({ requirements: { direct: reassigned, alias, boxed: box.value, shorthand: shorthand.reassigned, mutable: mutableBox.value, chained: second, nested: chain.value }, factory: () => 1 });
export const application = defineApplication({ inputs: [entry], modules: [composeModule({ providers: { consumer } })] }); runApplication(application);
`,
  );
  const { client } = await connectStudioIn(dir);
  t.after(() => client.close());
  const graph = await containerGraphOf(client);
  const consumer = graph.definitions.find((node) => node.dependencies.some((edge: any) => edge.name === "direct"));
  assert.ok(consumer);
  const location = (name: string) =>
    graph.definitions.find((node) => node.id === consumer.dependencies.find((edge: any) => edge.name === name)?.id)
      ?.location;
  assert.equal(location("direct"), undefined);
  assert.equal(location("alias"), undefined);
  assert.equal(location("boxed"), undefined);
  assert.equal(location("shorthand"), undefined);
  assert.equal(location("mutable"), undefined);
  assert.equal(location("chained")?.declaration, JSON.stringify(["[]", "original"]));
  assert.equal(location("chained")?.line, 2);
  assert.equal(location("nested")?.declaration, JSON.stringify(["[]", "original"]));
  assert.equal(location("nested")?.line, 2);
});

test("a reassignable binding keeps its own declaration but is never followed as an alias target", async (t) => {
  const dir = await temporaryWorkspace(t, "studio-fixture-");
  const file = join(dir, "application.ts");
  await writeFile(
    file,
    `import { runApplication, defineApplication, composeModule, unit } from "@openknot-ts/wire"; import { expose } from "@openknot-ts/flow"; const entry = expose({});
let box = { value: unit({ factory: () => 1 }) };
let reassigned = unit({ factory: () => 2 });
reassigned = unit({ factory: () => 3 });
const followed = reassigned;
const shared = unit({ factory: () => 4 });
const make = () => shared;
const first = make();
const second = make();
const picked = reassigned ?? shared;
const consumer = unit({ requirements: { boxed: box.value, followed, direct: reassigned, first, second, picked }, factory: () => 1 });
export const application = defineApplication({ inputs: [entry], modules: [composeModule({ providers: { consumer } })] }); runApplication(application);
`,
  );
  const { client } = await connectStudioIn(dir);
  t.after(() => client.close());
  const graph = await containerGraphOf(client);
  const consumer = graph.definitions.find((node) => node.dependencies.some((edge: any) => edge.name === "boxed"));
  assert.ok(consumer);
  const location = (name: string) =>
    graph.definitions.find((node) => node.id === consumer.dependencies.find((edge: any) => edge.name === name)?.id)
      ?.location;
  assert.equal(location("boxed")?.declaration, JSON.stringify(["[]", "box", "value"]));
  assert.equal(location("boxed")?.line, 2);
  assert.equal(location("followed"), undefined);
  assert.equal(location("direct"), undefined);
  // Two calls that return the same declared value refer to one definition, located where its call creates it.
  const edge = (name: string) => consumer.dependencies.find((item: any) => item.name === name);
  assert.equal(edge("first")?.id, edge("second")?.id);
  assert.equal(location("first")?.declaration, JSON.stringify(["[]", "shared"]));
  assert.equal(location("first")?.line, 6);
  assert.equal(location("second")?.declaration, JSON.stringify(["[]", "shared"]));
  // Operators only pick among their operands, so they never create the value.
  assert.equal(location("picked"), undefined);
});

test("value-picking operators refer to their operands instead of creating the value", async (t) => {
  const dir = await temporaryWorkspace(t, "studio-fixture-");
  const file = join(dir, "application.ts");
  await writeFile(
    file,
    `import { runApplication, defineApplication, composeModule, unit } from "@openknot-ts/wire"; import { expose } from "@openknot-ts/flow"; const entry = expose({});
const flag = Math.random() > 2;
const shared = unit({ factory: () => 1 });
const other = unit({ factory: () => 2 });
const fromOr = shared || other;
const fromAnd = flag && shared;
const fromTernary = flag ? shared : other;
const fromSequence = (flag, shared);
const holder = { held: flag ? shared : other, nested: { value: shared ?? other } };
const consumer = unit({ requirements: { shared, fromOr, fromTernary, fromSequence, held: holder.held, nested: holder.nested.value }, factory: () => 1 });
export const application = defineApplication({ inputs: [entry], modules: [composeModule({ providers: { consumer } })] }); runApplication(application);
`,
  );
  const { client } = await connectStudioIn(dir);
  t.after(() => client.close());
  const graph = await containerGraphOf(client);
  const consumer = graph.definitions.find((node) => node.dependencies.some((edge: any) => edge.name === "shared"));
  assert.ok(consumer);
  const location = (name: string) =>
    graph.definitions.find((node) => node.id === consumer.dependencies.find((edge: any) => edge.name === name)?.id)
      ?.location;
  assert.equal(location("shared")?.declaration, JSON.stringify(["[]", "shared"]));
  assert.equal(location("shared")?.line, 3);
  assert.equal(location("fromSequence")?.declaration, JSON.stringify(["[]", "shared"]));
});

test("a directly loaded module locates declarations although a string literal looks like a source map comment", async (t) => {
  const dir = await temporaryWorkspace(t, "studio-fixture-");
  const plain = join(dir, "mod.ts");
  const broken = join(dir, "broken.ts");
  await writeFile(
    plain,
    'import { unit } from "@openknot-ts/wire";\nexport const hint = "//# sourceMappingURL=nothing.map";\nexport const fromMod = unit({ factory: () => 1 });\n',
  );
  await writeFile(
    broken,
    'import { unit } from "@openknot-ts/wire";\nexport const hint = "//# sourceMappingURL=nothing.map";\nexport const fromBroken = unit({ factory: () => 2 });\n//# sourceMappingURL=missing.map\n',
  );
  const file = join(dir, "application.ts");
  await writeFile(
    file,
    `import { runApplication, defineApplication, composeModule, unit } from "@openknot-ts/wire"; import { expose } from "@openknot-ts/flow"; const entry = expose({});
import { fromMod } from "./mod.ts";
import { fromBroken } from "./broken.ts";
const consumer = unit({ requirements: { fromMod, fromBroken }, factory: () => 1 });
export const application = defineApplication({ inputs: [entry], modules: [composeModule({ providers: { consumer } })] }); runApplication(application);
`,
  );
  const { client } = await connectStudioIn(dir);
  t.after(() => client.close());
  const graph = await containerGraphOf(client);
  const consumer = graph.definitions.find((node) => node.dependencies.some((edge: any) => edge.name === "fromMod"));
  assert.ok(consumer);
  const location = (name: string) =>
    graph.definitions.find((node) => node.id === consumer.dependencies.find((edge: any) => edge.name === name)?.id)
      ?.location;
  assert.equal(location("fromMod")?.file, plain);
  assert.equal(location("fromMod")?.line, 3);
  assert.equal(location("fromMod")?.declaration, JSON.stringify(["[]", "fromMod"]));
  assert.equal(location("fromBroken")?.file, broken);
  assert.equal(location("fromBroken")?.line, 3);
});

test("allowJs ignores a source map marker inside a string", async (t) => {
  const dir = await temporaryWorkspace(t, "studio-allowjs-");
  await writeFile(
    join(dir, "tsconfig.json"),
    JSON.stringify({
      compilerOptions: { allowJs: true, module: "nodenext", moduleResolution: "nodenext" },
      include: ["*.ts", "*.js"],
    }),
  );
  const js = join(dir, "value.js");
  await writeFile(
    js,
    'import { unit } from "@openknot-ts/wire";\nconst hint = "//# sourceMappingURL=missing.map";\nexport const value = unit({ factory: () => 1 });\n',
  );
  await writeFile(
    join(dir, "main.ts"),
    'import { runApplication, defineApplication, composeModule } from "@openknot-ts/wire"; import { expose } from "@openknot-ts/flow"; const entry = expose({});\nimport { value } from "./value.js";\nrunApplication(defineApplication({ inputs: [entry], modules: [composeModule({ providers: { value } })] }));\n',
  );
  const { client } = await connectStudioIn(dir);
  t.after(() => client.close());
  const graph = await containerGraphOf(client);
  const value = graph.definitions.find((node) => node.names.includes("value"));
  assert.equal(value?.location?.file, js);
  assert.equal(value?.location?.line, 3);
});

test("an alias target is judged by the same rule as a declaration: only a call creates the value", async (t) => {
  const dir = await temporaryWorkspace(t, "studio-fixture-");
  const dependency = join(dir, "node_modules/studio-dependency");
  await mkdir(dependency, { recursive: true });
  await writeFile(
    join(dependency, "package.json"),
    '{"name":"studio-dependency","type":"module","exports":{".":{"types":"./index.d.ts","default":"./index.js"}}}',
  );
  await writeFile(
    join(dependency, "index.js"),
    'import { unit } from "@openknot-ts/wire";\nconst flag = Math.random() > 2;\nexport const shared = unit({ factory: () => 1 });\nexport const other = unit({ factory: () => 2 });\nexport const store = flag ? other : shared;\n',
  );
  await writeFile(
    join(dependency, "index.d.ts"),
    'export declare const shared: import("@openknot-ts/wire").Definition;\nexport declare const other: typeof shared;\nexport declare const store: typeof shared;\n',
  );
  const file = join(dir, "application.ts");
  await writeFile(
    file,
    `import { runApplication, defineApplication, composeModule, unit } from "@openknot-ts/wire"; import { expose } from "@openknot-ts/flow"; const entry = expose({});
import { store } from "studio-dependency";
const flag = Math.random() > 2;
const storage = { value: unit({ factory: () => 1 }) };
let r1 = unit({ factory: () => 2 });
r1 = unit({ factory: () => 3 });
let r2 = unit({ factory: () => 4 });
r2 = unit({ factory: () => 5 });
let r3 = unit({ factory: () => 6 });
r3 = unit({ factory: () => 7 });
const shared = unit({ factory: () => 8 });
const other = unit({ factory: () => 9 });
const picked = r1 ?? storage.value;
const seq = (flag, r2);
const tern = flag ? storage.value : r3;
const fromOr = shared || other;
const holder = { direct: r1, picked, seq, tern, store, fromOr };
const consumer = unit({ requirements: { direct: holder.direct, picked: holder.picked, seq: holder.seq, tern: holder.tern, store: holder.store, fromOr: holder.fromOr, shared }, factory: () => 1 });
export const application = defineApplication({ inputs: [entry], modules: [composeModule({ providers: { consumer } })] }); runApplication(application);
`,
  );
  const { client } = await connectStudioIn(dir);
  t.after(() => client.close());
  const graph = await containerGraphOf(client);
  const consumer = graph.definitions.find((node) => node.dependencies.some((edge: any) => edge.name === "direct"));
  assert.ok(consumer);
  const location = (name: string) =>
    graph.definitions.find((node) => node.id === consumer.dependencies.find((edge: any) => edge.name === name)?.id)
      ?.location;
  for (const name of ["direct", "picked", "seq", "tern", "store"]) {
    assert.equal(location(name), undefined, name);
  }
  assert.equal(location("shared")?.declaration, JSON.stringify(["[]", "shared"]));
  assert.equal(location("fromOr")?.declaration, JSON.stringify(["[]", "shared"]));
});
