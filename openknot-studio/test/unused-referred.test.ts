import { files, workspace } from "./fixtures/discovery.ts";
import { moduleManifest, staticTargets, temporaryWorkspace } from "./fixtures/workspace.ts";
import assert from "node:assert/strict";
import { rm } from "node:fs/promises";
import { basename, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const behavior = 'import { error, model } from "@openknot-ts/behavior";\n';
const behaviorDist = fileURLToPath(new URL("../../openknot-behavior/dist/index.js", import.meta.url));

/** The models and the errors of the Flow of a package that nothing wires, by the file that declares each and its name. */
const unusedValues = async (root: string) => {
  const [flow] = await staticTargets(root);
  assert.equal(flow!.application.id, "static:flow:main.ts:flow:1");
  return flow!.graph.definitions
    .filter(({ id, kind }) => flow!.graph.unused?.includes(id) && (kind === "model" || kind === "error"))
    .map(({ kind, names, location }) => `${basename(location!.file)}:${kind}:${names.join(",")}`)
    .sort();
};

test("code refers to a model or an error by the name that it has where it is, whichever the way that it gets there", async (t) => {
  const root = await workspace(t, "studio-referred-");
  await files(root, {
    "main.ts": `import { expose } from "@openknot-ts/flow"; import { provideFlow } from "@openknot-ts/flow/wire";
const endpoint = expose({}); export const flow = provideFlow([endpoint]);`,
    "values.ts": `${behavior}export const Renamed = model({}); export const RenamedError = error("RenamedError", () => "r");
export const Barreled = model({}); export const Grouped = model({});
export const Idle = model({}); export const IdleError = error("IdleError", () => "i");`,
    // By another name than the declaration has: an import that renames it, of a model and of an error.
    "renamed.ts": `import { Renamed as Other, RenamedError as OtherError } from "./values.ts";
export const touch = () => [Other, OtherError];`,
    // By the name that a re-export gives it, in a module that uses nothing of OpenKnot.
    "barrel.ts": `export { Barreled as Exposed } from "./values.ts";`,
    "through.ts": `import { Exposed } from "./barrel.ts"; export const touched = () => Exposed;`,
    // By a property that is written as its name alone.
    "shorthand.ts": `import { Grouped } from "./values.ts"; export const group = { Grouped };`,
  });
  assert.deepEqual(await unusedValues(root), ["values.ts:error:IdleError", "values.ts:model:Idle"]);
});

test("two launches with different inputs agree on which shared model is used", async (t) => {
  const root = await workspace(t, "studio-referred-launches-");
  await files(root, {
    "values.ts": `${behavior}export const Used = model({}); export const Idle = model({});`,
    "read.ts": 'import { Used as Shared } from "./values.ts"; export const read = () => Shared;',
    "main.ts": `import { defineApplication, runApplication } from "@openknot-ts/wire";
import { expose } from "@openknot-ts/flow";
runApplication(defineApplication({ inputs: [expose({})] }));
runApplication(defineApplication({ inputs: [expose({}), expose({})] }));`,
  });
  const launches = (await staticTargets(root)).filter(({ application }) => application.id.startsWith("static:app:"));
  assert.equal(launches.length, 2);
  const usedIds = new Set<number>();
  for (const { graph } of launches) {
    const models = graph.definitions.filter(({ kind }) => kind === "model");
    const used = models.find(({ names }) => names.includes("Used"));
    assert.ok(used);
    usedIds.add(used.id);
    assert.deepEqual(
      models.filter(({ id }) => graph.unused?.includes(id)).flatMap(({ names }) => names),
      ["Idle"],
    );
  }
  assert.equal(usedIds.size, 2);
});

test("only source uses count, and a type counts", async (t) => {
  const root = await temporaryWorkspace(t, "studio-referred-");
  await files(root, {
    "package.json": moduleManifest,
    "tsconfig.json": JSON.stringify({ include: ["main.ts", "values.ts", "source.ts", "test/*.ts"] }),
    "main.ts": `import { expose } from "@openknot-ts/flow"; import { provideFlow } from "@openknot-ts/flow/wire";
const endpoint = expose({}); export const flow = provideFlow([endpoint]);`,
    "values.ts": `${behavior}export const Typed = model({}); export const TestOnly = model({});`,
    "source.ts": `import type { Typed } from "./values.ts"; export type Shape = typeof Typed;`,
    "test/shape.ts": `import type { TestOnly } from "../values.ts"; export type Shape = typeof TestOnly;`,
  });
  assert.deepEqual(await unusedValues(root), ["values.ts:model:TestOnly"]);
});

test("a model of a literal is referred to when the constant that holds it is, however the constant is used", async (t) => {
  const root = await workspace(t, "studio-referred-members-");
  await files(root, {
    "main.ts": `import { expose } from "@openknot-ts/flow"; import { provideFlow } from "@openknot-ts/flow/wire";
const endpoint = expose({}); export const flow = provideFlow([endpoint]);`,
    "values.ts": `${behavior}const make = () => ({ used: model({}), sibling: model({}) });
export const ByMember = make(); export const ByPattern = make(); export const BySpread = make(); export const ByCall = make();
export const ByIndex = [model({}), model({})] as const; export const Idle = { one: model({}) };
export const { ByBinding, ByBindingSibling } = { ByBinding: model({}), ByBindingSibling: model({}) };`,
    "use.ts": `import { ByBinding, ByCall, ByIndex, ByMember, ByPattern, BySpread } from "./values.ts";
declare const pass: (value: unknown) => void;
const { used } = ByPattern;
export const touch = () => [ByMember.used, used, { ...BySpread }, pass(ByCall), ByIndex[0], ByBinding];`,
  });
  assert.deepEqual(await unusedValues(root), ["values.ts:model:one"]);
});

test("a model and an error that code refers to are not unused, and one that nothing refers to is, whichever way it is declared", async (t) => {
  const root = await workspace(t, "studio-referred-");
  await files(root, {
    "main.ts": `import { expose } from "@openknot-ts/flow"; import { provideFlow } from "@openknot-ts/flow/wire";
const endpoint = expose({}); export const flow = provideFlow([endpoint]);`,
    // By default export.
    "default-used.ts": `${behavior}export default model({});`,
    "default-idle.ts": `${behavior}export default model({});`,
    "default-error-used.ts": `${behavior}export default error("DefaultUsed", () => "used");`,
    "default-error-idle.ts": `${behavior}export default error("DefaultIdle", () => "idle");`,
    // By a call of a workspace factory.
    "factory.ts": `${behavior}const makeModel = () => model({}); const makeError = (name: string) => error(name, () => name);
export const Made = makeModel(); export const MadeIdle = makeModel();
export const MadeError = makeError("MadeError"); export const MadeErrorIdle = makeError("MadeErrorIdle");`,
    "use.ts": `import DefaultUsed from "./default-used.ts"; import DefaultErrorUsed from "./default-error-used.ts";
import { Made, MadeError } from "./factory.ts";
export const touch = () => [DefaultUsed, DefaultErrorUsed, Made, MadeError];`,
  });
  assert.deepEqual(await unusedValues(root), [
    "default-error-idle.ts:error:default",
    "default-idle.ts:model:default",
    "factory.ts:error:MadeErrorIdle",
    "factory.ts:model:MadeIdle",
  ]);
});

test("default exports of a constant are referred to when another file reads them, and unused when none does", async (t) => {
  const root = await workspace(t, "studio-referred-exports-");
  await files(root, {
    "main.ts": `import { expose } from "@openknot-ts/flow"; import { provideFlow } from "@openknot-ts/flow/wire";
const endpoint = expose({}); export const flow = provideFlow([endpoint]);`,
    "default-var-used.ts": `${behavior}const M = model({}); export default M;`,
    "default-var-idle.ts": `${behavior}const M = model({}); export default M;`,
    "default-var-imported-only.ts": `${behavior}const M = model({}); export default M;`,
    "default-spec-used.ts": `${behavior}const M = model({}); export { M as default };`,
    "default-spec-idle.ts": `${behavior}const M = model({}); export { M as default };`,
    "use.ts": `import AnyDefault from "./default-var-used.ts";
import UnusedDefault from "./default-var-imported-only.ts";
import AnySpec from "./default-spec-used.ts";
export const touch = () => [AnyDefault, AnySpec];`,
  });
  assert.deepEqual(await unusedValues(root), [
    "default-spec-idle.ts:model:M",
    "default-var-idle.ts:model:M",
    "default-var-imported-only.ts:model:M",
  ]);
});

test("a model that a destructured constant names is referred to, and its sibling that nothing names is not", async (t) => {
  const root = await workspace(t, "studio-referred-constant-");
  await files(root, {
    "main.ts": `import { expose } from "@openknot-ts/flow"; import { provideFlow } from "@openknot-ts/flow/wire";
const endpoint = expose({}); export const flow = provideFlow([endpoint]);`,
    "values.ts": `${behavior}export const Named = model({}); export const Idle = model({});`,
    "use.ts": `import { Named } from "./values.ts";
const { Held } = { Held: Named };
export const touch = () => Held;`,
  });
  assert.deepEqual(await unusedValues(root), ["values.ts:model:Idle"]);
});

const main = `import { expose } from "@openknot-ts/flow"; import { provideFlow } from "@openknot-ts/flow/wire";
const endpoint = expose({}); export const flow = provideFlow([endpoint]);`;
const commonJsValues = `import { error, model } from ${JSON.stringify(behaviorDist)};
exports.Read = model({}); exports.Unread = model({});
exports.Failure = error("Failure", () => "failure");`;

test("production CommonJS reads mark only the consumed model and error as used", async (t) => {
  const root = await workspace(t, "studio-referred-commonjs-");
  await files(root, {
    "main.ts": main,
    "values.cts": commonJsValues,
    "reader.cjs": `const consume = (value) => [value];
consume(require("./values.cts").Read);
const Unread = require("./values.cts").Unread;
const { Failure: Renamed } = require("./values.cts");
consume(Renamed);`,
    "writer.cjs": 'require("./values.cts").Unread = undefined;',
    "__tests__/fixture.cts": 'consume(require("../values.cts").Read, require("../values.cts").Failure);',
    "fixture.spec.cjs": 'consume(require("./values.cts").Unread);',
  });
  assert.deepEqual(await unusedValues(root), ["values.cts:model:Unread"]);
  await rm(join(root, "reader.cjs"));
  assert.deepEqual(await unusedValues(root), [
    "values.cts:error:Failure",
    "values.cts:model:Read",
    "values.cts:model:Unread",
  ]);
});

test("an extensionless require reads the file's model when a directory exports the same member", async (t) => {
  const root = await workspace(t, "studio-referred-require-");
  await files(root, {
    "package.json": moduleManifest,
    "main.ts": main,
    "models.ts": `${behavior}export const Selected = model({});`,
    "models/index.ts": `${behavior}export const Selected = model({});`,
    "reader.cjs": 'const consume = (value) => [value]; consume(require("./models").Selected);',
  });
  assert.deepEqual(await unusedValues(root), ["index.ts:model:Selected"]);
  await rm(join(root, "reader.cjs"));
  assert.deepEqual(await unusedValues(root), ["index.ts:model:Selected", "models.ts:model:Selected"]);
});

test("a CommonJS barrel forwards an ES model until another source consumes it", async (t) => {
  const root = await workspace(t, "studio-referred-forwarding-");
  await files(root, {
    "main.ts": main,
    "models.mts": `${behavior}export const A = model({});`,
    "barrel.cts": 'import { A } from "./models.mts"; exports.A = A; exports.Old = A; exports.Old = undefined;',
    "load.cjs": 'const { A } = require("./barrel.cts"); module.exports = A;',
  });
  assert.deepEqual(await unusedValues(root), ["models.mts:model:A"]);
  await files(root, {
    "reader.cjs": 'const consume = (value) => [value]; module.exports = consume(require("./barrel.cts").A);',
  });
  assert.deepEqual(await unusedValues(root), []);
  await rm(join(root, "reader.cjs"));
  assert.deepEqual(await unusedValues(root), ["models.mts:model:A"]);
});

test("a destructured require of a CommonJS module counts only in production source", async (t) => {
  const root = await workspace(t, "studio-referred-destructured-");
  const destructured = (path: string) => `const consume = (value) => [value];
const { Failure: Renamed } = require(${JSON.stringify(path)});
consume(Renamed);`;
  await files(root, {
    "main.ts": main,
    "values.cts": commonJsValues,
    "__tests__/fixture.cjs": destructured("../values.cts"),
    "fixture.spec.cjs": destructured("./values.cts"),
  });
  assert.deepEqual(await unusedValues(root), allUnused);
  await files(root, { "reader.cjs": destructured("./values.cts") });
  assert.deepEqual(await unusedValues(root), unusedNamed("Read", "Unread"));
  await rm(join(root, "reader.cjs"));
  assert.deepEqual(await unusedValues(root), allUnused);
});

const exportNames = {
  Failure: "values.cts:error:Failure",
  Read: "values.cts:model:Read",
  Unread: "values.cts:model:Unread",
};
const allUnused = Object.values(exportNames).sort();
/** The exports of `values.cts` that stay unused, by name. */
const unusedNamed = (...names: (keyof typeof exportNames)[]) => names.map((name) => exportNames[name]).sort();
const destructuredReaders = [
  [
    "a computed template key",
    "reader.cts",
    'const { [`Read`]: r } = require("./values.cts"); consume(r);',
    ["Failure", "Unread"],
  ],
  [
    "a computed key of a variable that is not written again",
    "reader.cts",
    'let k = "Read"; const { [k]: r } = require("./values.cts"); consume(r);',
    ["Failure", "Unread"],
  ],
  [
    "a default value",
    "reader.cjs",
    'const { Failure: Renamed = undefined } = require("./values.cts"); consume(Renamed);',
    ["Read", "Unread"],
  ],
  [
    "a nested pattern",
    "reader.cjs",
    'const { Read: { name } } = require("./values.cts"); consume(name);',
    ["Failure", "Unread"],
  ],
  [
    "a nested pattern of a variable that can be written",
    "reader.cjs",
    'let { Read: { name } } = require("./values.cts"); consume(name);',
    ["Failure", "Unread"],
  ],
  [
    "an array pattern of a var",
    "reader.cjs",
    'var { Read: [first] } = require("./values.cts"); consume(first);',
    ["Failure", "Unread"],
  ],
  [
    "a variable that is written again",
    "reader.cjs",
    'let { Read } = require("./values.cts"); Read = undefined; consume(Read);',
    ["Failure", "Read", "Unread"],
  ],
  [
    "a binding that a function holds",
    "reader.cjs",
    'function run() { const { Read } = require("./values.cts"); consume(Read); }\nrun();',
    ["Failure", "Unread"],
  ],
  [
    "a require that a function holds",
    "reader.cjs",
    'function run() { const R = require("./values.cts").Read; consume(R); }\nrun();',
    ["Failure", "Unread"],
  ],
  [
    "a binding that a block holds",
    "reader.cjs",
    '{ const { Read } = require("./values.cts"); consume(Read); }',
    ["Failure", "Unread"],
  ],
  [
    "a binding that an arrow function holds",
    "reader.cts",
    'export const run = () => { const { Read } = require("./values.cts"); consume(Read); };',
    ["Failure", "Unread"],
  ],
  [
    "a binding in the head of a loop",
    "reader.cjs",
    'for (const { Read } = require("./values.cts"); ; ) { consume(Read); break; }',
    ["Failure", "Unread"],
  ],
  [
    "a require in the head of a loop",
    "reader.cjs",
    'for (const R = require("./values.cts").Read; ; ) { consume(R); break; }',
    ["Failure", "Unread"],
  ],
  [
    "a require that a sibling declarator reads",
    "reader.cjs",
    'const R = require("./values.cts").Read, used = consume(R);',
    ["Failure", "Unread"],
  ],
  [
    "a binding that a sibling declarator reads",
    "reader.cjs",
    'const { Read } = require("./values.cts"), used = consume(Read);',
    ["Failure", "Unread"],
  ],
  [
    "a default value that reads a binding of the same pattern",
    "reader.cjs",
    'const { Read, X = consume(Read) } = require("./values.cts");',
    ["Failure", "Unread"],
  ],
  [
    "a default value that reads a binding of the same pattern in TypeScript",
    "reader.ts",
    'const { Read, X = consume(Read) } = require("./values.cts");',
    ["Failure", "Unread"],
  ],
  [
    "a nested default value that reads a binding of the same pattern",
    "reader.cjs",
    'const { Read, Failure: { x = consume(Read) } } = require("./values.cts");',
    ["Failure", "Unread"],
  ],
  [
    "an array pattern inside an object pattern",
    "reader.cjs",
    'const { Read: [first] } = require("./values.cts"); consume(first);',
    ["Failure", "Unread"],
  ],
  [
    "a TypeScript reader",
    "reader.ts",
    'const { Read } = require("./values.cts"); consume(Read);',
    ["Failure", "Unread"],
  ],
] as const;

for (const [title, reader, source, unused] of destructuredReaders) {
  test(`a destructured require reads the member of the module: ${title}`, async (t) => {
    const root = await workspace(t, "studio-referred-destructuring-");
    await files(root, {
      "main.ts": main,
      "values.cts": commonJsValues,
      [reader]: `const consume = (v) => [v];\n${source}`,
    });
    assert.deepEqual(await unusedValues(root), unusedNamed(...unused));
    await rm(join(root, reader));
    assert.deepEqual(await unusedValues(root), allUnused);
  });
}

test("a rest element of a destructured require reads no member", async (t) => {
  const root = await workspace(t, "studio-referred-rest-");
  await files(root, {
    "main.ts": main,
    "values.cts": commonJsValues,
    "reader.cjs": 'const consume = (v) => [v]; const { ...rest } = require("./values.cts"); consume(rest);',
  });
  assert.deepEqual(await unusedValues(root), allUnused);
});

test("a destructured require of a CommonJS module that forwards a model reads that model", async (t) => {
  const root = await workspace(t, "studio-referred-commonjs-target-");
  await files(root, {
    "main.ts": main,
    "values.cts": commonJsValues,
    "barrel.cjs": 'exports.Read = require("./values.cts").Read; exports.Unread = require("./values.cts").Unread;',
    "reader.cjs": 'const consume = (v) => [v]; const { Read } = require("./barrel.cjs"); consume(Read);',
  });
  assert.deepEqual(await unusedValues(root), unusedNamed("Failure", "Unread"));
  await rm(join(root, "reader.cjs"));
  assert.deepEqual(await unusedValues(root), allUnused);
});

const barrel = 'const { Read } = require("./values.cts"); export { Read };';
const barrelReaders = [
  ["a require of the member", barrel, "reader.cjs", 'consume(require("./barrel.cts").Read);', ["Failure", "Unread"]],
  [
    "a destructured require of the member",
    barrel,
    "reader.cjs",
    'const { Read } = require("./barrel.cts"); consume(Read);',
    ["Failure", "Unread"],
  ],
  [
    "an import of the member",
    barrel,
    "reader.cts",
    'import { Read } from "./barrel.cts"; consume(Read);',
    ["Failure", "Unread"],
  ],
  [
    "an import of an exported destructuring",
    'export const { Read } = require("./values.cts");',
    "reader.cts",
    'import { Read } from "./barrel.cts"; consume(Read);',
    ["Failure", "Unread"],
  ],
  [
    "a destructured require that is written again",
    barrel,
    "reader.cjs",
    'let { Read } = require("./barrel.cts"); Read = undefined; consume(Read);',
    ["Failure", "Read", "Unread"],
  ],
] as const;

for (const [title, source, reader, read, unused] of barrelReaders) {
  test(`a member that a barrel destructures is read through its readers: ${title}`, async (t) => {
    const root = await workspace(t, "studio-referred-barrel-");
    await files(root, {
      "main.ts": main,
      "values.cts": commonJsValues,
      "barrel.cts": source,
      [reader]: `const consume = (v) => [v];\n${read}`,
    });
    assert.deepEqual(await unusedValues(root), unusedNamed(...unused));
    await rm(join(root, reader));
    assert.deepEqual(await unusedValues(root), allUnused);
  });
}

test("modules that destructure and re-export each other's member are read through their readers", async (t) => {
  const root = await workspace(t, "studio-referred-cycle-");
  await files(root, {
    "main.ts": main,
    "values.cts": commonJsValues,
    "a.cts": 'const { Read } = require("./values.cts"); const { Back } = require("./b.cts"); export { Read, Back };',
    "b.cts": 'const { Back } = require("./a.cts"); export { Back };',
    "cycle.cjs": 'const consume = (v) => [v]; consume(require("./a.cts").Back); consume(require("./b.cts").Back);',
  });
  assert.deepEqual(await unusedValues(root), allUnused);
  await files(root, { "reader.cjs": 'const consume = (v) => [v]; consume(require("./a.cts").Read);' });
  assert.deepEqual(await unusedValues(root), unusedNamed("Failure", "Unread"));
  await rm(join(root, "reader.cjs"));
  assert.deepEqual(await unusedValues(root), allUnused);
});

test("plain variables that require each other's member in a cycle are read through their readers", async (t) => {
  const root = await workspace(t, "studio-referred-variable-cycle-");
  await files(root, {
    "main.ts": main,
    "values.cts": commonJsValues,
    "a.cts": 'const Read = require("./b.cts").Read; export { Read };',
    "b.cts": 'const Read = require("./a.cts").Read; export { Read };',
    "cycle.cjs": 'const consume = (v) => [v]; consume(require("./a.cts").Read);',
  });
  assert.deepEqual(await unusedValues(root), allUnused);
  await files(root, { "reader.cjs": 'const consume = (v) => [v]; consume(require("./values.cts").Read);' });
  assert.deepEqual(await unusedValues(root), unusedNamed("Failure", "Unread"));
  await rm(join(root, "reader.cjs"));
  assert.deepEqual(await unusedValues(root), allUnused);
});

test("a read within the declaration of a model is no use of it, and a read by a sibling declarator is", async (t) => {
  const root = await workspace(t, "studio-referred-own-declaration-");
  await files(root, {
    "main.ts": main,
    "own.ts": `${behavior}const consume = (value: unknown) => [value];
export const Alone = model({}); export type Alone = typeof Alone;
export const Models = { a: model({}), b: model({ own: () => Models.a }) };
export const First = model({}), second = consume(First);`,
  });
  assert.deepEqual(await unusedValues(root), ["own.ts:model:Alone", "own.ts:model:a", "own.ts:model:b"]);
});

test("a member of a literal that a method of the literal reads through this is no use of it", async (t) => {
  const root = await workspace(t, "studio-referred-this-");
  await files(root, {
    "main.ts": main,
    "literal.ts": `${behavior}export const M = { one: model({}), two: model({ f() { return this.one; } }) };`,
  });
  assert.deepEqual(await unusedValues(root), ["literal.ts:model:one", "literal.ts:model:two"]);
});

test("a model that a barrel re-exports is used by a read of it through the barrel, and not by its own type alias", async (t) => {
  const root = await workspace(t, "studio-referred-barrel-alias-");
  await files(root, {
    "main.ts": main,
    "models.ts": `${behavior}export const Wrapped = model({}); export type Wrapped = typeof Wrapped;`,
    "barrel.ts": 'export { Wrapped } from "./models.ts";',
  });
  assert.deepEqual(await unusedValues(root), ["models.ts:model:Wrapped"]);
  await files(root, { "use.ts": 'import { Wrapped } from "./barrel.ts"; export const touch = () => Wrapped;' });
  assert.deepEqual(await unusedValues(root), []);
  await rm(join(root, "use.ts"));
  assert.deepEqual(await unusedValues(root), ["models.ts:model:Wrapped"]);
});
