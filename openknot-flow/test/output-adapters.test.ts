import {
  broadcast,
  command,
  defaultUnitOfWork,
  expose,
  guard,
  hook,
  publisher,
  topic,
  unitOfWork,
  upserted,
  writer,
} from "../src/index.ts";
import type { UowActive, UowCommitted } from "../src/index.ts";
import { createUnitOfWorkExecutor } from "../src/internal/uow-runtime.ts";
import { createFlowAdapter } from "../src/internal/wire/adapter.ts";
import { bindingReference } from "../src/output.ts";
import { capability, model, operation, reader, success } from "@openknot-ts/behavior";
import { plug, unit } from "@openknot-ts/wire";
import { BindPort } from "@openknot-ts/wire/internal/marker";
import assert from "node:assert/strict";
import { test } from "node:test";

/**
 * What Flow's adapter says about each output port and about the plugs that bind them, as Wire reads it: which
 * definitions it adds to the graph and how, and what it refuses. Names stand for definitions, in the order they appear.
 */

type Adapted = {
  readonly pure?: true;
  readonly opensScope?: true;
  readonly source?: true;
  readonly references?: readonly object[];
  readonly reference: object;
  readonly provider: {
    readonly kind: string;
    readonly lifetime: string;
    readonly required?: true;
    readonly requirements: Readonly<Record<string, object>>;
    readonly factory: (values: never) => unknown;
  };
  readonly provides?: readonly Adapted[];
};

const context = Object.freeze({
  status: "ready" as const,
  stopping: new AbortController().signal,
  intakeOpen: true,
  withScope: () => Promise.reject(new Error("not run")),
});
const adapter = createFlowAdapter();
const adapt = (definition: object, given: unknown = context) =>
  (adapter.adapt as (definition: object, context?: unknown) => Adapted | undefined)(definition, given);

const names = new Map<object, string>();
const named = <T extends object>(name: string, value: T): T => (names.set(value, name), value);
const label = (value: object): string => names.get(value) ?? "?";

const stamp = named("stamp", capability<{ revision: number }>()({ name: "stamp", fields: ["revision"] }));
const audit = named("audit", capability<{ trail: string }>()({ name: "audit", fields: ["trail"] }));
const twin = named("twin", capability<{ revision: number }>()({ name: "stamp", fields: ["revision"] }));
const intruder = named("intruder", capability<{ x: number }>()({ name: "__carrier", fields: ["x"] }));
const Plain = model<{ entity: "item"; id: string }>()({ invariants: () => success() });
const Stamped = model<{ entity: "item"; id: string }>()({ invariants: () => success(), capabilities: [stamp] });
const Both = model<{ entity: "item"; id: string }>()({ invariants: () => success(), capabilities: [stamp, audit] });
const Twin = model<{ entity: "item"; id: string }>()({ invariants: () => success(), capabilities: [twin] });
const Intruder = model<{ entity: "item"; id: string }>()({ invariants: () => success(), capabilities: [intruder] });
const access = named("access", guard<void>()({ run: () => success() }));
const before = named("before", hook<UowActive>()({ run: () => success() }));
const after = named("after", hook<UowCommitted>()({ run: () => success() }));
const dep = named("dep", unit({ lifetime: "scoped", factory: () => ({ id: "dep" }) }));

const ports = {
  reader: named("reader", reader<() => number>()),
  writer: named("writer", writer<() => number>()),
  model: named("model", writer(Plain)),
  stamped: named("stamped", writer(Stamped)),
  both: named("both", writer(Both)),
  twin: named("twin-model", writer(Twin)),
  intruder: named("intruder-model", writer(Intruder)),
  publisher: named("publisher", publisher<string>()),
  topic: named("topic", topic<string, string>()({})),
  guarded: named("guarded", topic<string, string>()({ guards: { access } })),
  broadcast: named("broadcast", broadcast<string>()({})),
  uow: named("uow", unitOfWork()),
  hooked: named("hooked", unitOfWork({ hooks: { beforeCommit: [before], afterCommit: [after, after] } })),
};
named("default", defaultUnitOfWork);
const compositions = {
  functions: named(
    "functions",
    writer.compose({ first: ports.writer, second: named("writer2", writer<() => string>()) }),
  ),
  mixed: named("mixed", writer.compose({ plain: ports.writer, one: ports.stamped, two: ports.both })),
  conflicting: named("conflicting", writer.compose({ one: ports.stamped, other: ports.twin })),
  sharing: named("sharing", writer.compose({ one: ports.stamped, two: ports.both })),
  readers: named("readers", reader.compose({ first: ports.reader, second: named("reader2", reader<() => number>()) })),
};

// The units every Flow definition shares are found through what refers to them.
const aboutCommand = adapt(command({ requirements: {}, run: () => success() }))!;
const environment = named("environment", aboutCommand.provider.requirements.__environment!);
named("carrier", (environment as { requirements: Record<string, object> }).requirements.carrier!);
const aboutExposure = adapt(expose({ requirements: {}, run: () => success() }))!;
named("report", aboutExposure.provider.requirements.report!);

const summary = (adapted: Adapted | undefined): unknown =>
  adapted === undefined
    ? undefined
    : {
        keys: Object.keys(adapted),
        reference: label(adapted.reference),
        ...(adapted.references === undefined ? {} : { references: adapted.references.map(label) }),
        ...(adapted.pure === undefined ? {} : { pure: true }),
        ...(adapted.opensScope === undefined ? {} : { opensScope: true }),
        provider: `${adapted.provider.kind}/${adapted.provider.lifetime}${adapted.provider.required ? "/required" : ""}`,
        requirements: Object.entries(adapted.provider.requirements).map(([key, value]) => `${key}=${label(value)}`),
        ...(adapted.provides === undefined ? {} : { provides: adapted.provides.map(summary) }),
      };

const planned = (port: object, requirements: Record<string, object> = {}) => {
  const definition = plug({ port, requirements, bind: () => () => 1 } as never) as object;
  names.set(definition, "plug");
  return definition;
};

test("a bare port is a contract its plugs implement, except a Unit of Work, which also knows how to be the default", () => {
  assert.deepEqual(summary(adapt(ports.publisher)), {
    keys: ["reference", "provider"],
    reference: "publisher",
    provider: "unit/scoped/required",
    requirements: [],
  });
  for (const [port, name] of [
    [ports.writer, "writer"],
    [ports.stamped, "stamped"],
  ] as const) {
    assert.deepEqual(summary(adapt(port)), {
      keys: ["reference", "provider"],
      reference: name,
      provider: "unit/scoped/required",
      requirements: [],
    });
  }
  // A subscription admits and publishes in scopes of its own: its guards and the environment are its references.
  assert.deepEqual(summary(adapt(ports.guarded)), {
    keys: ["reference", "references", "opensScope", "provider"],
    reference: "guarded",
    references: ["access", "environment"],
    opensScope: true,
    provider: "unit/singleton/required",
    requirements: [],
  });
  assert.deepEqual((summary(adapt(ports.broadcast)) as { references: string[] }).references, ["environment"]);
  assert.deepEqual(summary(adapt(ports.hooked)), {
    keys: ["reference", "pure", "provider"],
    reference: "hooked",
    pure: true,
    provider: "unit/scoped/required",
    requirements: [],
  });
  assert.deepEqual(summary(adapt(defaultUnitOfWork)), {
    keys: ["reference", "pure", "provider"],
    reference: "default",
    pure: true,
    provider: "unit/scoped",
    requirements: [],
  });
  for (const other of [
    ports.reader,
    compositions.functions,
    compositions.readers,
    operation({ run: () => success({ output: { changeType: "updated" as const, next: 1 } }) }),
    {},
  ]) {
    assert.equal(adapt(other), undefined);
  }
});

test("a plug is a pure scoped unit of its declared requirements and what its ports add, and provides each member", () => {
  const dependencies = { dep };
  assert.deepEqual(summary(adapt(planned(ports.writer, dependencies))), {
    keys: ["reference", "references", "pure", "provider", "provides"],
    reference: "plug",
    references: [],
    pure: true,
    provider: "unit/scoped",
    requirements: ["dep=dep", "__carrier=carrier"],
    provides: [
      {
        keys: ["reference", "pure", "provider"],
        reference: "writer",
        pure: true,
        provider: "unit/scoped",
        requirements: ["outputAdapter=plug"],
      },
    ],
  });
  // A model writer's plug requires the capabilities of its model, between what it declares and the carrier.
  assert.deepEqual(summary(adapt(planned(ports.both, dependencies))), {
    keys: ["reference", "references", "pure", "provider", "provides"],
    reference: "plug",
    references: ["stamp", "audit"],
    pure: true,
    provider: "unit/scoped",
    requirements: ["dep=dep", "stamp=stamp", "audit=audit", "__carrier=carrier"],
    provides: [
      {
        keys: ["reference", "pure", "provider"],
        reference: "both",
        pure: true,
        provider: "unit/scoped",
        requirements: ["outputAdapter=plug"],
      },
    ],
  });
  // Each member of a composition is provided, in its order, and a capability two members share is required once.
  const mixed = summary(adapt(planned(compositions.mixed))) as {
    references: string[];
    requirements: string[];
    provides: { reference: string }[];
  };
  assert.deepEqual(mixed.references, ["stamp", "audit"]);
  assert.deepEqual(mixed.requirements, ["stamp=stamp", "audit=audit", "__carrier=carrier"]);
  assert.deepEqual(
    mixed.provides.map(({ reference }) => reference),
    ["writer", "stamped", "both"],
  );
  assert.deepEqual((summary(adapt(planned(compositions.sharing))) as { references: string[] }).references, [
    "stamp",
    "audit",
  ]);

  assert.deepEqual(summary(adapt(planned(ports.publisher, dependencies))), {
    keys: ["reference", "references", "pure", "provider", "provides"],
    reference: "plug",
    references: [],
    pure: true,
    provider: "unit/scoped",
    requirements: ["dep=dep"],
    provides: [
      {
        keys: ["reference", "pure", "provider"],
        reference: "publisher",
        pure: true,
        provider: "unit/scoped",
        requirements: ["outputAdapter=plug", "__environment=environment"],
      },
    ],
  });
  // A Unit of Work's hooks are references of its plug and requirements of what the plug provides.
  assert.deepEqual(summary(adapt(planned(ports.hooked))), {
    keys: ["reference", "references", "pure", "provider", "provides"],
    reference: "plug",
    references: ["before", "after", "after"],
    pure: true,
    provider: "unit/scoped",
    requirements: [],
    provides: [
      {
        keys: ["reference", "pure", "provider"],
        reference: "hooked",
        pure: true,
        provider: "unit/scoped",
        requirements: ["outputAdapter=plug", "__beforeCommit0=before", "__afterCommit0=after", "__afterCommit1=after"],
      },
    ],
  });
  assert.deepEqual((summary(adapt(planned(ports.uow))) as { references: string[] }).references, []);
  // A publication opens a scope for the plug alone, with the environment, and admits through the port's guards.
  assert.deepEqual(summary(adapt(planned(ports.guarded))), {
    keys: ["reference", "references", "pure", "provider", "provides"],
    reference: "plug",
    references: ["environment"],
    pure: true,
    provider: "unit/scoped",
    requirements: [],
    provides: [
      {
        keys: ["reference", "references", "opensScope", "provider"],
        reference: "guarded",
        references: ["plug", "access", "environment"],
        opensScope: true,
        provider: "unit/singleton",
        requirements: ["carrier=carrier", "report=report"],
      },
    ],
  });
  // Reader plugs are Behavior's.
  assert.equal(adapt(planned(ports.reader)), undefined);
  assert.equal(adapt(planned(compositions.readers)), undefined);
});

test("a plug is refused for an option, a requirement the adapter uses itself or a capability two models disagree on", () => {
  const refusal = (definition: () => object) => {
    try {
      return adapt(definition()) === undefined ? "not adapted" : "adapted";
    } catch (error) {
      return `${(error as Error).name}: ${(error as Error).message}`;
    }
  };
  const withOptions =
    (port: object, requirements: Record<string, object> = {}, options: object = { extra: 1 }) =>
    () =>
      plug({ port, requirements, bind: () => () => 1, ...options } as never) as object;
  const cases: [string, () => object, string][] = [
    ["an option on a writer", withOptions(ports.writer), "TypeError: Unknown plug option"],
    ["an option on a topic", withOptions(ports.topic), "TypeError: Unknown plug option"],
    ["an option on a Unit of Work", withOptions(ports.uow), "TypeError: Unknown plug option"],
    ["an option on a reader, which is not Flow's", withOptions(ports.reader), "not adapted"],
    [
      "a capability named __carrier",
      withOptions(ports.intruder, {}, {}),
      "TypeError: Reserved requirement name: __carrier",
    ],
    [
      "a requirement named like a capability",
      withOptions(ports.stamped, { stamp: dep }, {}),
      "TypeError: Reserved requirement name: stamp",
    ],
    [
      "a requirement named like a later capability",
      withOptions(ports.both, { audit: dep }, {}),
      "TypeError: Reserved requirement name: audit",
    ],
    [
      "a requirement named capabilities under a model writer",
      withOptions(ports.stamped, { capabilities: dep }, {}),
      "TypeError: Reserved requirement name: capabilities",
    ],
    [
      "a requirement named capabilities under a composition with a model",
      withOptions(compositions.mixed, { capabilities: dep }, {}),
      "TypeError: Reserved requirement name: capabilities",
    ],
    [
      "a requirement named capabilities under a plain writer",
      withOptions(ports.writer, { capabilities: dep }, {}),
      "adapted",
    ],
    [
      "a requirement named capabilities under a function composition",
      withOptions(compositions.functions, { capabilities: dep }, {}),
      "adapted",
    ],
    ["a requirement named __carrier", withOptions(ports.writer, { __carrier: dep }, {}), "adapted"],
    [
      "two capabilities of one name",
      withOptions(compositions.conflicting, {}, {}),
      "TypeError: Conflicting capability name: stamp",
    ],
    ["one capability two models share", withOptions(compositions.sharing, {}, {}), "adapted"],
    [
      "a requirement that is no definition",
      () => plug({ port: ports.writer, requirements: { dep: 1 }, bind: () => () => 1 } as never) as object,
      "TypeError: Invalid dependency reference: dep",
    ],
    // The checks run in this order: capabilities, then options.
    [
      "an option and a reserved name",
      withOptions(ports.stamped, { stamp: dep }),
      "TypeError: Reserved requirement name: stamp",
    ],
    [
      "an option and conflicting capabilities",
      withOptions(compositions.conflicting),
      "TypeError: Conflicting capability name: stamp",
    ],
  ];
  for (const [title, definition, expected] of cases) {
    assert.equal(refusal(definition), expected, title);
  }
  const forged = { ...planned(ports.writer), requirements: { dep: 1 } };
  assert.equal(
    refusal(() => forged),
    "TypeError: Invalid dependency reference: dep",
  );
  // Its requirements are checked before its options.
  assert.equal(
    refusal(() => ({ ...forged, options: { extra: 1 } })),
    "TypeError: Invalid dependency reference: dep",
  );
  // A topic's plug needs the context of the application that runs it.
  assert.throws(() => (adapter.adapt as (definition: object) => unknown)(planned(ports.topic)), {
    message: "Flow integration requires a wire runtime context",
  });
});

test("a plug's bind() is given its declared requirements and, for model writers, the bindings of their capabilities", () => {
  const carrier = createUnitOfWorkExecutor();
  const seen: Record<string, unknown>[] = [];
  const methods = () => ({
    upsert: async (state: unknown) => upserted(state),
    upsertAll: async (states: unknown[]) => states.map(upserted),
    delete: async (state: unknown) => state,
    deleteAll: async (states: unknown[]) => states,
  });
  const build = (port: object, bind: () => unknown, requirements: Record<string, object> = {}) => {
    const definition = plug({
      port,
      requirements,
      bind: (given: Record<string, unknown>) => (seen.push(given), bind()),
    } as never) as object;
    const adapted = adapt(definition)!;
    const values = Object.fromEntries(
      Object.keys(adapted.provider.requirements).map((key) => [key, key === "__carrier" ? carrier : { is: key }]),
    );
    return adapted.provider.factory(values as never) as Record<string, unknown>;
  };

  build(ports.writer, () => () => 1, { dep });
  assert.deepEqual(Object.keys(seen.at(-1)!), ["dep"]);
  build(ports.stamped, methods);
  assert.deepEqual(Object.keys(seen.at(-1)!), ["capabilities"]);
  const given = seen.at(-1)!.capabilities as { capability: object; implementation: unknown }[];
  assert.deepEqual(
    given.map((item) => [label(item.capability), item.implementation]),
    [["stamp", { is: "stamp" }]],
  );
  assert.ok(Object.isFrozen(given) && Object.isFrozen(given[0]));
  build(ports.both, methods, { dep });
  assert.deepEqual(Object.keys(seen.at(-1)!), ["dep", "capabilities"]);
  assert.deepEqual(
    (seen.at(-1)!.capabilities as { capability: object }[]).map((item) => label(item.capability)),
    ["stamp", "audit"],
  );
  // A composition's capabilities are by member name, and only for the members that have a model.
  const bound = build(compositions.mixed, () => ({ plain: () => 1, one: methods(), two: methods() }));
  assert.deepEqual(Object.keys(seen.at(-1)!), ["capabilities"]);
  const byName = seen.at(-1)!.capabilities as Record<string, { capability: object }[]>;
  assert.deepEqual(Object.keys(byName), ["one", "two"]);
  assert.deepEqual(
    Object.values(byName).map((items) => items.map((item) => label(item.capability))),
    [["stamp"], ["stamp", "audit"]],
  );
  assert.deepEqual(Object.keys(bound), ["plain", "one", "two"]);
  assert.ok(Object.isFrozen(bound));
  build(compositions.functions, () => ({ first: () => 1, second: () => "x" }));
  assert.deepEqual(Object.keys(seen.at(-1)!), []);
  // Each writer a plug binds records at the plug, so the binding it builds is not the one its port made.
  const recorded = build(ports.writer, () => () => 1) as { implementation: unknown; writer: unknown };
  assert.equal(recorded.writer, ports.writer);
  assert.equal(typeof recorded.implementation, "function");
  // What a kind adds under a name is the kind's: a plug that declares a requirement of that name is given none.
  for (const port of [ports.writer, ports.stamped]) {
    build(port, port === ports.writer ? () => () => 1 : methods, { __carrier: dep });
    const given = seen.at(-1)!;
    assert.ok(Object.hasOwn(given, "__carrier"));
    assert.equal(given.__carrier, undefined);
  }
  // The carrier is the adapter's own, whatever a plug declares under that name.
  const declared = adapt(planned(ports.writer, { __carrier: dep }))!;
  assert.equal(label(declared.provider.requirements.__carrier!), "carrier");
  assert.throws(() => build(ports.writer, () => undefined), {
    message: "A writer's implementation must be a function.",
  });
  assert.throws(() => build(ports.writer, () => Promise.resolve(() => 1)), {
    message: "Output plug bind() must be synchronous; use resources for asynchronous initialization.",
  });
  assert.throws(() => build(compositions.functions, () => ({ first: () => 1 })), {
    message: "Composed output plug is missing an implementation for a declared member.",
  });
  assert.throws(() => build(compositions.functions, () => ({ first: () => 1, second: () => "x", third: () => 1 })), {
    message: "Composed output plug returned an implementation for an undeclared member.",
  });
});

test("a binding that no kind of output port would build is unrelated to its plug, even when it refers to the port", () => {
  const forged: object = Object.freeze({
    ...ports.writer,
    [BindPort]: () => ({ publisher: forged, implementation: () => 1 }),
  });
  const adapted = adapt(planned(forged))!;
  assert.throws(() => adapted.provider.factory({} as never), {
    message: "An output port returned an unrelated binding.",
  });
});

test("a binding refers to the definition of the first kind that owns it, and one no kind owns is read as a publisher's", () => {
  const owned = (port: object, implementation: unknown) =>
    (port as Record<symbol, (value: unknown) => object>)[BindPort]!(implementation);
  const driver = { transaction: (work: () => unknown) => work(), subscribe: () => 1, publish: () => 1 };
  const uowBinding = owned(ports.uow, driver);
  const topicBinding = owned(ports.topic, driver);
  assert.equal(bindingReference(uowBinding as never), ports.uow);
  assert.equal(bindingReference(topicBinding as never), ports.topic);
  assert.equal(bindingReference(owned(ports.writer, () => 1) as never), ports.writer);
  assert.equal(
    bindingReference(owned(ports.model, { upsert() {}, upsertAll() {}, delete() {}, deleteAll() {} }) as never),
    ports.model,
  );
  assert.equal(bindingReference(owned(ports.reader, () => 1) as never), ports.reader);
  assert.equal(bindingReference(owned(ports.publisher, () => 1) as never), ports.publisher);
  // Marked as both, it is a Unit of Work's before a subscription's.
  const both = { ...topicBinding, ...uowBinding, port: ports.topic, implementation: driver };
  assert.equal(bindingReference(both as never), ports.uow);
  const target = {};
  assert.equal(bindingReference({ publisher: target } as never), target);
});
