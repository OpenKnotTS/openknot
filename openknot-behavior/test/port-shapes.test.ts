import { capability, isCapability, isReader, isReaderBinding, isReaderComposition, reader } from "../src/index.ts";
import { isImplementationBinding } from "../src/internal/bindable.ts";
import { integration } from "../src/internal/integration.ts";
import { BindPort, DefinitionIntegrationMarker } from "@openknot-ts/wire/internal/marker";
import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { test } from "node:test";

// Set OPENKNOT_UPDATE_PORT_SHAPES=1 to regenerate the observed fixture intentionally.
const fixture = new URL("./fixtures/port-shapes.txt", import.meta.url);

const keyName = (key: string | symbol): string =>
  typeof key === "symbol" ? `[${(Symbol.keyFor(key) ?? String(key)).replace("@openknot-ts/", "")}]` : key;

/** Own keys in order, with enumerability, writability, configurability and what the value is. */
function shape(value: object): string {
  return Reflect.ownKeys(value)
    .map((key) => {
      const descriptor = Object.getOwnPropertyDescriptor(value, key)!;
      const flags = `${descriptor.enumerable ? "E" : "-"}${descriptor.writable ? "W" : "-"}${descriptor.configurable ? "C" : "-"}`;
      const held = "value" in descriptor ? descriptor.value : undefined;
      const text = typeof held === "string" ? `"${held}"` : typeof held === "boolean" ? String(held) : typeof held;
      return `${keyName(key)}:${flags}=${"value" in descriptor ? text : "accessor"}`;
    })
    .join(" ");
}

const frozen = (value: unknown): string =>
  typeof value === "object" && value !== null ? String(Object.isFrozen(value)) : "-";

function outcome(work: () => unknown): string {
  try {
    const result = work();
    return result !== null && typeof result === "object" ? "ok" : `ok ${String(result)}`;
  } catch (error) {
    return `${(error as Error).name}: ${(error as Error).message}`;
  }
}

async function integrationOf(owner: object, known: Map<unknown, string>): Promise<string> {
  const integration = Reflect.get(owner, DefinitionIntegrationMarker) as {
    name: string;
    references: readonly object[];
    load(): Promise<{ name: string }>;
  };
  return [
    `integration {${shape(integration)}} frozen=${frozen(integration)}`,
    `references=[${integration.references.map((reference) => known.get(reference) ?? "?").join(",")}]`,
    `frozen=${frozen(integration.references)}`,
    `adapter=${(await integration.load()).name}`,
  ].join(" ");
}

/** A proxy that records the keys read, asked after and described, in order, and otherwise lets the target answer. */
function watched<T extends object>(target: T, path: string, log: string[]): T {
  return new Proxy(target, {
    get(self, key) {
      log.push(`${path}get ${keyName(key)}`);
      return Reflect.get(self, key);
    },
    has(self, key) {
      log.push(`${path}has ${keyName(key)}`);
      return Reflect.has(self, key);
    },
    getOwnPropertyDescriptor(self, key) {
      log.push(`${path}describe ${keyName(key)}`);
      return Reflect.getOwnPropertyDescriptor(self, key);
    },
  });
}

class Methods {
  call() {
    return this;
  }
}

async function report(): Promise<string[]> {
  const lines: string[] = [];
  const known = new Map<unknown, string>();
  const read = reader<() => number>();
  const other = reader<() => number>();
  const stamp = capability<{ revision: number }>()({ name: "stamp", fields: ["revision"] });
  const group = reader.compose({ a: read, b: other });
  known.set(read, "reader").set(other, "reader2").set(stamp, "capability").set(group, "readerComposition");
  const implementation = () => 1;
  const binding = Reflect.apply(read[BindPort], read, [implementation]) as object;
  known.set(binding, "readerBinding");

  for (const [title, value] of [
    ["reader", read],
    ["capability", stamp],
    ["readerComposition", group],
    ["readerBinding", binding],
  ] as const) {
    lines.push(`${title} frozen=${frozen(value)} {${shape(value)}}`);
    lines.push(`${title} ${await integrationOf(value, known)}`);
  }
  lines.push(`capability fields frozen=${frozen(stamp.fields)} {${shape(stamp.fields)}}`);
  lines.push(`readerComposition members frozen=${frozen(group.members)} {${shape(group.members)}}`);
  lines.push(`readerBinding implementation same=${Reflect.get(binding, "implementation") === implementation}`);
  lines.push(`bindPort own=${Object.hasOwn(read, BindPort)} length=${read[BindPort].length}`);

  const bind = read[BindPort];
  for (const [title, input] of [
    ["undefined", undefined],
    ["null", null],
    ["number", 1],
    ["string", "text"],
    ["function", implementation],
    ["object", {}],
    ["array", []],
    ["methods", { call: implementation }],
    ["prototype methods", new Methods()],
  ] as const) {
    lines.push(`reader bind(${title}) -> ${outcome(() => Reflect.apply(bind, read, [input]))}`);
  }
  lines.push(`reader detached -> ${outcome(() => bind(implementation))}`);
  lines.push(
    `reader other receiver -> ${outcome(() => Reflect.apply(bind, {}, [implementation]))} | ${outcome(() => Reflect.apply(bind, null, [implementation]))}`,
  );
  for (const message of [
    outcome(() => capability<{ a: number }>()({ name: "", fields: ["a"] })),
    outcome(() => capability<{ a: number }>()({ name: "x", fields: ["a", "a"] })),
    outcome(() => reader.compose({} as never)),
    outcome(() => reader.compose({ a: read, b: read })),
  ]) {
    lines.push(`declare -> ${message}`);
  }

  // Values of a second copy of each module share the registered markers of the first.
  const copy = async (path: string) =>
    (await import(new URL(`../src/${path}?copy=${Math.random()}`, import.meta.url).href)) as Record<string, any>;
  const readerCopy = await copy("reader.ts");
  const capabilityCopy = await copy("capability.ts");
  const copyReader = readerCopy.reader();
  const copyBinding = Reflect.apply(copyReader[BindPort], copyReader, [implementation]);
  const forged = (change: (own: Record<string | symbol, unknown>) => void) => {
    const own = { ...(binding as Record<string | symbol, unknown>) };
    change(own);
    return own;
  };
  const implementationKey = Symbol.for("@openknot-ts/behavior/implementation-binding");
  const bindingKey = Symbol.for("@openknot-ts/behavior/reader-binding");
  const values: [string, unknown][] = [
    ["reader", read],
    ["readerBinding", binding],
    ["readerComposition", group],
    ["capability", stamp],
    ["undefined", undefined],
    ["null", null],
    ["number", 1],
    ["function", implementation],
    ["{}", {}],
    ["proxy reader", new Proxy(read, {})],
    ["proxy readerBinding", new Proxy(binding, {})],
    ["proxy readerComposition", new Proxy(group, {})],
    ["proxy capability", new Proxy(stamp, {})],
    ["greedy proxy", new Proxy({}, { get: () => true, has: () => true })],
    ["copy reader", copyReader],
    ["copy readerBinding", copyBinding],
    ["copy readerComposition", readerCopy.reader.compose({ a: read })],
    ["copy capability", capabilityCopy.capability()({ name: "copy", fields: [] })],
    ["without binding marker", forged((own) => delete own[bindingKey])],
    ["without implementation marker", forged((own) => delete own[implementationKey])],
    ["without implementation", forged((own) => delete own.implementation)],
    ["implementation object", forged((own) => (own.implementation = {}))],
    ["reference 1", forged((own) => (own.reader = 1))],
    ["reference group", forged((own) => (own.reader = group))],
    ["reference capability", forged((own) => (own.reader = stamp))],
    ["without reference", forged((own) => delete own.reader)],
    ["implementation methods", forged((own) => (own.implementation = { call: implementation }))],
    ["implementation null", forged((own) => (own.implementation = null))],
    ["proxy hiding reader", new Proxy(binding, { has: (target, key) => key !== "reader" && Reflect.has(target, key) })],
    [
      "proxy hiding implementation",
      new Proxy(binding, { has: (target, key) => key !== "implementation" && Reflect.has(target, key) }),
    ],
  ];
  const verdict = (predicate: (value: unknown) => unknown, value: unknown): string => {
    try {
      return String(predicate(value) === true ? 1 : 0);
    } catch (error) {
      return `!${(error as Error).name}`;
    }
  };
  const predicates: [string, (value: unknown) => unknown][] = [
    ["isReader", isReader],
    ["isReaderBinding", isReaderBinding],
    ["isReaderComposition", isReaderComposition],
    ["isCapability", isCapability],
    ["isImplementationBinding", isImplementationBinding],
    ["copy isReader", readerCopy.isReader],
    ["copy isReaderBinding", readerCopy.isReaderBinding],
    ["copy isReaderComposition", readerCopy.isReaderComposition],
    ["copy isCapability", capabilityCopy.isCapability],
  ];
  lines.push(`predicates ${predicates.map(([title]) => title).join(" ")}`);
  for (const [title, value] of values) {
    lines.push(`${title.padEnd(32)} ${predicates.map(([, predicate]) => verdict(predicate, value)).join(" ")}`);
  }

  lines.push("operations of the reader predicates on a binding that logs what is asked of it and of its parts");
  for (const [predicateName, predicate] of [
    ["isReaderBinding", isReaderBinding],
    ["isImplementationBinding", isImplementationBinding],
    ["isReader", isReader],
    ["isReaderComposition", isReaderComposition],
    ["isCapability", isCapability],
  ] as const) {
    const log: string[] = [];
    const logged = {
      ...(binding as Record<string | symbol, unknown>),
      implementation: watched(implementation, "implementation.", log),
      reader: watched(read, "reader.", log),
    };
    lines.push(
      `readerBinding ${predicateName} => ${verdict(predicate, watched(logged, "", log))}: ${log.join(", ") || "nothing"}`,
    );
    const definitionLog: string[] = [];
    lines.push(
      `reader ${predicateName} => ${verdict(predicate, watched(read, "", definitionLog))}: ${definitionLog.join(", ") || "nothing"}`,
    );
  }
  lines.push("operations of the reader [BindPort] on an implementation that logs what is asked of it");
  for (const [title, input] of [
    ["function", implementation],
    ["methods", { call: implementation }],
    ["prototype methods", new Methods()],
    ["empty", {}],
  ] as const) {
    const log: string[] = [];
    const given = watched(input as object, "", log);
    let bound: unknown;
    const result = outcome(() => (bound = Reflect.apply(bind, read, [given])));
    const kept =
      result === "ok" ? ` kept=${Reflect.get(bound as object, "implementation") === given ? "given" : "new"}` : "";
    lines.push(`reader bind(${title}) => ${result}${kept}: ${log.join(", ") || "nothing"}`);
  }
  return lines;
}

test("reader, capability and reader composition keep their own keys, freezing, markers, binding and predicates", async () => {
  const read = reader<() => number>();
  assert.equal(read.kind, "reader");
  assert.equal(Object.isFrozen(read), true);
  assert.deepEqual(Reflect.ownKeys(read).map(keyName), [
    "kind",
    "[behavior/reader]",
    "[wire/definition-integration]",
    "[wire/bind-port]",
  ]);
  const stamp = capability<{ revision: number }>()({ name: "stamp", fields: ["revision"] });
  assert.equal(Object.isFrozen(stamp) && Object.isFrozen(stamp.fields), true);
  assert.deepEqual(Reflect.ownKeys(stamp).map(keyName), [
    "kind",
    "name",
    "fields",
    "[behavior/capability]",
    "[wire/definition-integration]",
  ]);
  const bound = read[BindPort](() => 1) as object;
  assert.deepEqual(Reflect.ownKeys(bound).map(keyName), [
    "reader",
    "implementation",
    "[behavior/implementation-binding]",
    "[behavior/reader-binding]",
    "[wire/definition-integration]",
  ]);
  assert.throws(() => read[BindPort](undefined as never), {
    name: "TypeError",
    message: "A reader's implementation must be a function.",
  });
});

test("the observed shapes of the reader family match the recorded observation", async () => {
  const observed = (await report()).join("\n") + "\n";
  if (process.env.OPENKNOT_UPDATE_PORT_SHAPES === "1") {
    await writeFile(fixture, observed);
  }
  assert.equal(observed, await readFile(fixture, "utf8"));
});

test("a definition's integration is a frozen copy of its references, named for the layer, with a loader of the adapter", async () => {
  const references = Object.freeze([reader<() => number>()]);
  const own = integration(references);
  assert.deepEqual(Reflect.ownKeys(own), ["name", "references", "load"]);
  assert.equal(Object.isFrozen(own), true);
  assert.equal(own.name, "@openknot-ts/behavior");
  assert.deepEqual(own.references, references);
  assert.notEqual(own.references, references);
  assert.equal(Object.isFrozen(own.references), true);
  const loose = [reader<() => number>()];
  const copied = integration(loose);
  loose.push(reader<() => number>());
  assert.equal(copied.references.length, 1);
  assert.equal(Object.isFrozen(loose), false);
  assert.deepEqual(integration().references, []);
  assert.equal((await own.load()).name, "@openknot-ts/behavior");
});
