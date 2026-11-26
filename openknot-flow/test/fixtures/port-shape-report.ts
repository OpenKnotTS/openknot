import {
  broadcast,
  defaultUnitOfWork,
  guard,
  hook,
  isBroadcast,
  isPublisher,
  isPublisherBinding,
  isTopic,
  isUnitOfWork,
  isUnitOfWorkBinding,
  isWriter,
  isWriterBinding,
  isWriterComposition,
  publisher,
  topic,
  unitOfWork,
  writer,
} from "../../src/index.ts";
import type { UowActive, UowCommitted } from "../../src/index.ts";
import { isTransactional } from "../../src/internal/transactional.ts";
import { bindingReference, isOutputPort, normalizeOutputPorts, resolveOutputBinding } from "../../src/output.ts";
import { isSubscription, isSubscriptionBinding } from "../../src/subscription.ts";
import { transactional } from "../../src/wire.ts";
import { isModelWriter } from "../../src/writer.ts";
import {
  capability,
  isCapability,
  isReader,
  isReaderBinding,
  isReaderComposition,
  model,
  reader,
  success,
} from "@openknot-ts/behavior";
import { isImplementationBinding } from "@openknot-ts/behavior/internal/bindable";
import { BindPort, DefinitionIntegrationMarker } from "@openknot-ts/wire/internal/marker";

/**
 * What every port family's definitions, bindings and compositions look like from outside: their own keys in order, their
 * frozen state, their markers, how they bind, what their predicates accept, and what output.ts reads from them. The
 * report is a plain list of lines, so the same function describes any copy of the source.
 */

type Entry = readonly [string, unknown];
const labels = new Map<unknown, string>();
const label = (value: unknown): string => {
  const known = labels.get(value);
  if (known !== undefined) {
    return known;
  }
  if (typeof value === "function") {
    return "function";
  }
  if (value === null || value === undefined || typeof value !== "object") {
    return String(value);
  }
  return `object:${Reflect.ownKeys(value).map(keyName).join("+")}`;
};
const name = <T>(text: string, value: T): T => {
  labels.set(value, text);
  return value;
};
const keyName = (key: string | symbol): string =>
  typeof key === "symbol" ? `[${(Symbol.keyFor(key) ?? String(key)).replace("@openknot-ts/", "")}]` : key;

function summary(value: unknown): string {
  if (typeof value === "string") {
    return `"${value}"`;
  }
  if (typeof value === "boolean" || typeof value === "number") {
    return String(value);
  }
  return label(value);
}

/** Own keys in order, with enumerability, writability, configurability and what the value is. */
function shape(value: object): string {
  return Reflect.ownKeys(value)
    .map((key) => {
      const descriptor = Object.getOwnPropertyDescriptor(value, key)!;
      const flags = `${descriptor.enumerable ? "E" : "-"}${descriptor.writable ? "W" : "-"}${descriptor.configurable ? "C" : "-"}`;
      return `${keyName(key)}:${flags}=${"value" in descriptor ? summary(descriptor.value) : "accessor"}`;
    })
    .join(" ");
}

const frozen = (value: unknown): string =>
  typeof value === "object" && value !== null ? String(Object.isFrozen(value)) : "-";

async function integrationOf(owner: object): Promise<string> {
  const integration = Reflect.get(owner, DefinitionIntegrationMarker) as {
    name: string;
    references: readonly object[];
    load(): Promise<{ name: string }>;
  };
  return [
    `integration {${shape(integration)}} frozen=${frozen(integration)}`,
    `references=[${integration.references.map(label).join(",")}] frozen=${frozen(integration.references)}`,
    `adapter=${(await integration.load()).name}`,
  ].join(" ");
}

function outcome(work: () => unknown): string {
  try {
    const result = work();
    return result !== null && typeof result === "object" ? "ok" : `ok ${summary(result)}`;
  } catch (error) {
    return `${(error as Error).name}: ${(error as Error).message}`;
  }
}

const fn = () => 1;
class Methods {
  subscribe() {
    return this;
  }
  publish() {
    return this;
  }
  transaction() {
    return this;
  }
  upsert() {
    return this;
  }
  upsertAll() {
    return this;
  }
  delete() {
    return this;
  }
  deleteAll() {
    return this;
  }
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

/** Own methods that answer the receiver they are called with. */
const ownMethods = Object.fromEntries(
  ["upsert", "upsertAll", "delete", "deleteAll"].map((key) => [
    key,
    function (this: unknown) {
      return this;
    },
  ]),
);
const methods = (names: readonly string[], value: unknown = fn): Record<string, unknown> =>
  Object.fromEntries(names.map((key) => [key, value]));

export async function report(): Promise<string[]> {
  const lines: string[] = [];
  const add = (...parts: string[]): number => lines.push(parts.join(" "));

  // --- the ports, one of every kind
  const stamp = capability<{ revision: number }>()({ name: "stamp", fields: ["revision"] });
  const Item = model<{ entity: "item"; id: string }>()({ invariants: () => success(), capabilities: [stamp] });
  const access = guard<string>()({ run: () => success() });
  const before = hook<UowActive>()({ run: () => success() });
  const after = hook<UowCommitted>()({ run: () => success() });
  const readA = name("reader", reader<() => number>());
  const readB = name("reader2", reader<() => number>());
  const writeA = name("writer", writer<() => number>());
  const itemWriter = name("modelWriter", writer(Item));
  const plainModelWriter = name(
    "modelWriter2",
    writer(model<{ entity: "other"; id: string }>()({ invariants: () => success() })),
  );
  const events = name("publisher", publisher<string>());
  const updates = name("topic", topic<string, string>()({}));
  const guarded = name("guardedTopic", topic<string, string>()({ guards: { access } }));
  const chat = name("broadcast", broadcast<string>()({}));
  const guardedChat = name("guardedBroadcast", broadcast<string>()({ guards: { access } }));
  const uow = name("unitOfWork", unitOfWork());
  const hooked = name(
    "hookedUnitOfWork",
    unitOfWork({ hooks: { beforeCommit: [before], afterCommit: [after, after] } }),
  );
  const readers = name("readerComposition", reader.compose({ a: readA, b: readB }));
  const writers = name("writerComposition", writer.compose({ a: writeA, m: itemWriter }));
  name("defaultUnitOfWork", defaultUnitOfWork);
  name("stamp", stamp);
  name("access", access);
  name("before", before);
  name("after", after);
  name("Item", Item);

  const definitions: Entry[] = [
    ["reader", readA],
    ["writer", writeA],
    ["modelWriter", itemWriter],
    ["publisher", events],
    ["topic", updates],
    ["guardedTopic", guarded],
    ["broadcast", chat],
    ["guardedBroadcast", guardedChat],
    ["unitOfWork", uow],
    ["hookedUnitOfWork", hooked],
    ["defaultUnitOfWork", defaultUnitOfWork],
    ["capability", stamp],
  ];

  add("## definitions");
  for (const [title, definition] of definitions) {
    const value = definition as Record<string | symbol, unknown>;
    add(title, `frozen=${frozen(value)}`, `{${shape(value)}}`);
    add(title, await integrationOf(value));
    add(
      title,
      "references copy the source array:",
      String(
        title !== "modelWriter" ||
          (Reflect.get(value, DefinitionIntegrationMarker) as { references: unknown }).references !== Item.capabilities,
      ),
    );
    for (const nested of ["requirements", "hooks", "guards", "fields", "model"] as const) {
      if (nested in value) {
        add(title, `nested ${nested} frozen=${frozen(value[nested])} {${shape(value[nested] as object)}}`);
      }
    }
    if ("hooks" in value) {
      for (const [phase, list] of Object.entries(value.hooks as object)) {
        add(title, `hooks.${phase} frozen=${frozen(list)}`);
      }
    }
    if ("guards" in value) {
      for (const [guardName, item] of Object.entries(value.guards as object)) {
        add(title, `guards.${guardName}=${label(item)}`);
      }
    }
    if (BindPort in value) {
      const bind = value[BindPort] as (implementation: unknown) => unknown;
      add(
        title,
        `bindPort own=${Object.hasOwn(value, BindPort)} length=${bind.length} proto=${Object.getPrototypeOf(bind) === Function.prototype}`,
      );
    }
  }

  add("## compositions");
  for (const [title, composition] of [
    ["readerComposition", readers],
    ["writerComposition", writers],
  ] as const) {
    add(
      title,
      `frozen=${frozen(composition)}`,
      `{${shape(composition)}}`,
      `members frozen=${frozen(composition.members)} {${shape(composition.members)}}`,
    );
    add(title, await integrationOf(composition));
  }

  // --- binding
  const bindings = new Map<string, unknown>();
  const inputs: Entry[] = [
    ["undefined", undefined],
    ["null", null],
    ["number", 1],
    ["string", "text"],
    ["function", fn],
    ["object", {}],
    ["array", []],
    ["subscribe only", methods(["subscribe"])],
    ["publish only", methods(["publish"])],
    ["subscribe+publish", methods(["subscribe", "publish"])],
    ["subscribe+publish non-function", { subscribe: fn, publish: 1 }],
    ["transaction", methods(["transaction"])],
    ["transaction non-function", { transaction: 1 }],
    ["four methods", methods(["upsert", "upsertAll", "delete", "deleteAll"])],
    ["four methods one missing", methods(["upsert", "upsertAll", "delete"])],
    ["four methods one non-function", { ...methods(["upsert", "upsertAll", "delete"]), deleteAll: 1 }],
    ["prototype methods", new Methods()],
  ];
  add("## binding");
  for (const [title, definition] of definitions.filter(([key]) => key !== "capability")) {
    const bind = (definition as Record<symbol, (implementation: unknown) => unknown>)[BindPort]!;
    for (const [inputName, input] of inputs) {
      add(
        title,
        `bind(${inputName}) ->`,
        outcome(() => Reflect.apply(bind, definition, [input])),
      );
    }
    // A detached call, and one with another receiver, bind as well as a call on the definition.
    add(
      title,
      "detached ->",
      outcome(() => bind(fn)),
      "|",
      outcome(() => bind(new Methods())),
    );
    add(
      title,
      "other receiver ->",
      outcome(() => Reflect.apply(bind, {}, [new Methods()])),
      "|",
      outcome(() => Reflect.apply(bind, null, [fn])),
    );
  }

  add("## bindings");
  for (const [title, definition] of definitions.filter(([key]) => key !== "capability")) {
    const bind = (definition as Record<symbol, (implementation: unknown) => unknown>)[BindPort]!;
    const implementation =
      title === "reader" || title === "writer" || title === "publisher"
        ? fn
        : title === "modelWriter"
          ? ownMethods
          : new Methods();
    const binding = Reflect.apply(bind, definition, [implementation]) as Record<string | symbol, unknown>;
    bindings.set(title, binding);
    name(`${title}Binding`, binding);
    const bound = binding.implementation as Record<string, unknown> | undefined;
    add(title, `frozen=${frozen(binding)}`, `{${shape(binding)}}`);
    add(title, await integrationOf(binding));
    add(
      title,
      `implementation ${bound === implementation ? "same" : "new"} frozen=${frozen(bound)}`,
      typeof bound === "object" && bound !== null ? `{${shape(bound)}}` : "",
    );
    if (typeof bound === "object" && bound !== null) {
      for (const method of Reflect.ownKeys(bound).filter((key) => typeof bound[key as string] === "function")) {
        const called = (bound[method as string] as () => unknown).call(undefined);
        add(
          title,
          `method ${String(method)} same=${bound[method as string] === (implementation as Record<string, unknown>)[method as string]} this=${called === implementation ? "implementation" : called === undefined ? "undefined" : "other"}`,
        );
      }
    }
    // A binding is a snapshot: what the definition's later bindings do never changes it.
    add(
      title,
      `reference ${Object.entries(binding)
        .map(([key, value]) => (value === definition ? key : ""))
        .filter(Boolean)
        .join(",")}`,
    );
  }
  // A prototype's methods are read once, when the binding is made.
  const late = new Methods() as unknown as Record<string, unknown>;
  const lateBinding = Reflect.apply(updates[BindPort], updates, [late]) as {
    implementation: Record<string, () => unknown>;
  };
  late.subscribe = () => "replaced";
  add(
    "topic late replacement ->",
    String((lateBinding.implementation.subscribe as () => unknown)() === late ? "kept" : "followed"),
  );

  // --- predicates
  const forged: Entry[] = [];
  for (const [title, binding] of bindings) {
    const own = binding as Record<string | symbol, unknown>;
    const withoutKey = (match: (key: string | symbol) => boolean) =>
      Object.fromEntries(
        Reflect.ownKeys(own)
          .filter((key) => !match(key))
          .map((key) => [key, own[key]]),
      );
    const symbolNamed = (key: string | symbol, part: string) =>
      typeof key === "symbol" && (Symbol.keyFor(key) ?? "").endsWith(part);
    const referenceKey = Object.keys(own).find((key) => key !== "implementation")!;
    const others = definitions.filter(([key]) => key !== title && key !== "capability");
    forged.push([
      `${title} without binding marker`,
      withoutKey((key) => symbolNamed(key, "-binding") && !symbolNamed(key, "implementation-binding")),
    ]);
    forged.push([
      `${title} without implementation marker`,
      withoutKey((key) => symbolNamed(key, "implementation-binding")),
    ]);
    forged.push([`${title} without integration`, withoutKey((key) => key === DefinitionIntegrationMarker)]);
    forged.push([`${title} without implementation`, withoutKey((key) => key === "implementation")]);
    forged.push([`${title} without reference`, withoutKey((key) => key === referenceKey)]);
    forged.push([`${title} implementation 1`, { ...own, implementation: 1 }]);
    forged.push([`${title} implementation null`, { ...own, implementation: null }]);
    forged.push([`${title} implementation {}`, { ...own, implementation: {} }]);
    forged.push([`${title} implementation function`, { ...own, implementation: fn }]);
    forged.push([
      `${title} implementation methods`,
      {
        ...own,
        implementation: methods(["subscribe", "publish", "transaction", "upsert", "upsertAll", "delete", "deleteAll"]),
      },
    ]);
    forged.push([`${title} reference 1`, { ...own, [referenceKey]: 1 }]);
    forged.push([`${title} reference {}`, { ...own, [referenceKey]: {} }]);
    for (const [otherName, other] of others) {
      forged.push([`${title} reference ${otherName}`, { ...own, [referenceKey]: other }]);
    }
    for (const [variant, implementation] of [
      ["subscribe only", methods(["subscribe"])],
      ["publish only", methods(["publish"])],
      ["subscribe+publish non-function", { subscribe: fn, publish: 1 }],
      ["transaction only", methods(["transaction"])],
      ["transaction non-function", { transaction: 1 }],
      ["three methods", methods(["upsert", "upsertAll", "delete"])],
      ["four methods", methods(["upsert", "upsertAll", "delete", "deleteAll"])],
      ["four methods one non-function", { ...methods(["upsert", "upsertAll", "delete"]), deleteAll: 1 }],
    ] as const) {
      forged.push([`${title} implementation ${variant}`, { ...own, implementation }]);
    }
    // A binding that hides one of its keys from `in`, as a proxy may.
    for (const hidden of [referenceKey, "implementation"]) {
      forged.push([
        `${title} proxy hiding ${hidden}`,
        new Proxy(own, { has: (target, key) => key !== hidden && Reflect.has(target, key) }),
      ]);
    }
  }
  const proxied = (value: object) => new Proxy(value, {});
  const greedy = new Proxy(
    {},
    {
      get: () => true,
      has: () => true,
      getOwnPropertyDescriptor: () => ({ value: true, enumerable: true, configurable: true }),
    },
  );
  const revoked = Proxy.revocable({}, {});
  revoked.revoke();

  // A second copy of every module: other instances of the same source, whose markers are the same registered symbols.
  const copy = async (path: string) =>
    (await import(new URL(`../../src/${path}?copy=${Math.random()}`, import.meta.url).href)) as Record<string, any>;
  const copies = {
    writer: await copy("writer.ts"),
    publisher: await copy("publisher.ts"),
    subscription: await copy("subscription.ts"),
    topic: await copy("topic.ts"),
    broadcast: await copy("broadcast.ts"),
    unitOfWork: await copy("unit-of-work.ts"),
  };
  const copyValues: Entry[] = [];
  copyValues.push(["copy writer", copies.writer.writer()], ["copy modelWriter", copies.writer.writer(Item)]);
  copyValues.push(["copy publisher", copies.publisher.publisher()], ["copy topic", copies.topic.topic()({})]);
  copyValues.push(
    ["copy broadcast", copies.broadcast.broadcast()({})],
    ["copy unitOfWork", copies.unitOfWork.unitOfWork()],
  );
  for (const [title, value] of copyValues.slice()) {
    const bind = (value as Record<symbol, (implementation: unknown) => unknown>)[BindPort]!;
    const implementation = ["copy writer", "copy publisher"].includes(title) ? fn : new Methods();
    copyValues.push([`${title} binding`, Reflect.apply(bind, value, [implementation])]);
  }
  copyValues.push(["copy writerComposition", copies.writer.writer.compose({ a: writeA })]);

  const values: Entry[] = [
    ...definitions,
    ...[...bindings].map(([title, binding]): Entry => [`${title} binding`, binding]),
    ["readerComposition", readers],
    ["writerComposition", writers],
    ["undefined", undefined],
    ["null", null],
    ["number", 1],
    ["string", "text"],
    ["function", fn],
    ["{}", {}],
    ["[]", []],
    ["true marker only", { [Symbol.for("@openknot-ts/behavior/reader")]: true }],
    ["greedy proxy", greedy],
    ["revoked proxy", revoked.proxy],
    ...definitions.map(([title, value]): Entry => [`proxy ${title}`, proxied(value as object)]),
    ...[...bindings].map(([title, binding]): Entry => [`proxy ${title} binding`, proxied(binding as object)]),
    ...copyValues,
    ...forged,
  ];

  const predicates: [string, (value: unknown) => unknown][] = [
    ["isReader", isReader],
    ["isReaderBinding", isReaderBinding],
    ["isReaderComposition", isReaderComposition],
    ["isWriter", isWriter],
    ["isModelWriter", isModelWriter],
    ["isWriterBinding", isWriterBinding],
    ["isWriterComposition", isWriterComposition],
    ["isPublisher", isPublisher],
    ["isPublisherBinding", isPublisherBinding],
    ["isSubscription", isSubscription],
    ["isSubscriptionBinding", isSubscriptionBinding],
    ["isTopic", isTopic],
    ["isBroadcast", isBroadcast],
    ["isUnitOfWork", isUnitOfWork],
    ["isUnitOfWorkBinding", isUnitOfWorkBinding],
    ["isCapability", isCapability],
    ["isImplementationBinding", isImplementationBinding],
    ["isOutputPort", isOutputPort],
  ];
  add("## predicates", predicates.map(([title]) => title).join(" "));
  const verdict = (predicate: (value: unknown) => unknown, value: unknown): string => {
    try {
      const verdict = predicate(value);
      return verdict === true ? "1" : verdict === false ? "0" : String(verdict);
    } catch (error) {
      return `!${(error as Error).name}`;
    }
  };
  for (const [title, value] of values) {
    add(title.padEnd(48), predicates.map(([, predicate]) => verdict(predicate, value)).join(" "));
  }

  // The same predicates from another copy of each module, on the originals.
  add("## predicates of a second copy");
  const copied: [string, (value: unknown) => unknown][] = [
    ["isWriter", copies.writer.isWriter],
    ["isModelWriter", copies.writer.isModelWriter],
    ["isWriterBinding", copies.writer.isWriterBinding],
    ["isWriterComposition", copies.writer.isWriterComposition],
    ["isPublisher", copies.publisher.isPublisher],
    ["isPublisherBinding", copies.publisher.isPublisherBinding],
    ["isSubscription", copies.subscription.isSubscription],
    ["isSubscriptionBinding", copies.subscription.isSubscriptionBinding],
    ["isTopic", copies.topic.isTopic],
    ["isBroadcast", copies.broadcast.isBroadcast],
    ["isUnitOfWork", copies.unitOfWork.isUnitOfWork],
    ["isUnitOfWorkBinding", copies.unitOfWork.isUnitOfWorkBinding],
  ];
  add("##", copied.map(([title]) => title).join(" "));
  for (const [title, value] of values.filter(
    ([key]) =>
      !key.startsWith("proxy") &&
      !key.includes("proxy") &&
      !key.includes(" reference ") &&
      !key.includes(" implementation ") &&
      !key.includes(" without "),
  )) {
    add(title.padEnd(48), copied.map(([, predicate]) => verdict(predicate, value)).join(" "));
  }

  // --- what output.ts reads from a binding
  add("## output");
  for (const [title, binding] of bindings) {
    const reference = bindingReference(binding as never);
    const found = definitions.find(([, definition]) => definition === reference)?.[0];
    const resolved = ["reader", "writer", "publisher"].includes(title)
      ? resolveOutputBinding(binding as never)
      : undefined;
    add(
      title,
      `reference=${found ?? "none"}`,
      resolved === undefined
        ? ""
        : `resolved ${resolved === (binding as { implementation: unknown }).implementation ? "implementation" : `new frozen=${frozen(resolved)} {${shape(resolved as object)}}`}`,
    );
  }
  const stored = Reflect.apply(events[BindPort], events, [transactional(async () => undefined)]) as never;
  const resolvedStored = resolveOutputBinding(stored) as object;
  add(
    "transactional publisher",
    `resolved transactional=${isTransactional(resolvedStored)} frozen=${frozen(resolvedStored)}`,
  );
  const plainPublisherBinding = bindings.get("publisher") as never;
  add(
    "plain publisher",
    `resolved transactional=${isTransactional(resolveOutputBinding(plainPublisherBinding) as object)}`,
  );
  for (const [title, port] of [
    ...definitions,
    ["readerComposition", readers],
    ["writerComposition", writers],
    ["plainModelWriter", plainModelWriter],
  ] as Entry[]) {
    add(
      title,
      `normalizeOutputPorts=[${
        isOutputPort(port)
          ? normalizeOutputPorts(port as never)
              .map(label)
              .join(",")
          : "not an output port"
      }]`,
    );
  }

  // --- the sequence of operations
  const predicatesOfBindings: [string, (value: unknown) => unknown][] = [
    ["isReaderBinding", isReaderBinding],
    ["isWriterBinding", isWriterBinding],
    ["isPublisherBinding", isPublisherBinding],
    ["isSubscriptionBinding", isSubscriptionBinding],
    ["isUnitOfWorkBinding", isUnitOfWorkBinding],
  ];
  add("## operations of the binding predicates on a binding that logs what is asked of it and of its parts");
  for (const [title, binding] of bindings) {
    const own = binding as Record<string | symbol, unknown>;
    const referenceKey = Object.keys(own).find((key) => key !== "implementation")!;
    for (const [predicateName, predicate] of predicatesOfBindings) {
      const log: string[] = [];
      const logged = {
        ...own,
        implementation: watched(own.implementation as object, "implementation.", log),
        [referenceKey]: watched(own[referenceKey] as object, `${referenceKey}.`, log),
      };
      const result = verdict(predicate, watched(logged, "", log));
      add(title, predicateName, `=> ${result}:`, log.join(", ") || "nothing");
    }
  }
  add("## operations of [BindPort] on an implementation that logs what is asked of it");
  const implementations: Entry[] = [
    ["function", fn],
    ["methods of its own", ownMethods],
    ["methods of its prototype", new Methods()],
    ["subscribe only", methods(["subscribe"])],
    ["publish only", methods(["publish"])],
    ["subscribe+publish non-function", { subscribe: fn, publish: 1 }],
    ["transaction non-function", { transaction: 1 }],
    ["three methods", methods(["upsert", "upsertAll", "delete"])],
    ["a method that is not one", { ...methods(["upsert", "upsertAll", "deleteAll"]), delete: 1 }],
    ["empty", {}],
  ];
  for (const [title, definition] of definitions.filter(([key]) => key !== "capability")) {
    const bind = (definition as Record<symbol, (implementation: unknown) => unknown>)[BindPort]!;
    for (const [implementationName, implementation] of implementations) {
      const log: string[] = [];
      const given = watched(implementation as object, "", log);
      let bound: unknown;
      const result = outcome(() => (bound = Reflect.apply(bind, definition, [given])));
      const kept =
        result === "ok"
          ? ` kept=${(bound as { implementation: unknown }).implementation === given ? "given" : "new"}`
          : "";
      add(title, `bind(${implementationName}) => ${result}${kept}:`, log.join(", ") || "nothing");
    }
  }
  return lines;
}
