import { broadcast, publisher, topic, unitOfWork, writer } from "../src/index.ts";
import { report } from "./fixtures/port-shape-report.ts";
import { model, reader, success } from "@openknot-ts/behavior";
import { BindPort } from "@openknot-ts/wire/internal/marker";
import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { test } from "node:test";

// Set OPENKNOT_UPDATE_PORT_SHAPES=1 to regenerate the observed fixture intentionally.
const fixture = new URL("./fixtures/port-shapes.txt", import.meta.url);

function ownShape(value: object) {
  return Reflect.ownKeys(value).map((key) => [
    typeof key === "symbol" ? Symbol.keyFor(key) : key,
    Object.getOwnPropertyDescriptor(value, key)?.enumerable,
  ]);
}

test("reader and function writer definitions and bindings have their current frozen keys and validation messages", () => {
  const read = reader<() => number>();
  const write = writer<() => number>();
  for (const [port, kind, marker, bindingKey, bindingMarker] of [
    [read, "reader", "@openknot-ts/behavior/reader", "reader", "@openknot-ts/behavior/reader-binding"],
    [write, "writer", "@openknot-ts/flow/writer", "writer", "@openknot-ts/flow/writer-binding"],
  ] as const) {
    assert.equal(port.kind, kind);
    assert.equal(Object.isFrozen(port), true);
    assert.deepEqual(ownShape(port), [
      ["kind", true],
      [marker, true],
      ["@openknot-ts/wire/definition-integration", true],
      ["@openknot-ts/wire/bind-port", true],
    ]);
    const implementation = () => 1;
    const bound = Reflect.apply(port[BindPort], port, [implementation]);
    assert.equal(Object.isFrozen(bound), true);
    assert.deepEqual(ownShape(bound), [
      [bindingKey, true],
      ["implementation", true],
      ["@openknot-ts/behavior/implementation-binding", true],
      [bindingMarker, true],
      ["@openknot-ts/wire/definition-integration", true],
    ]);
    assert.equal(Reflect.get(bound, bindingKey), port);
    assert.equal(Reflect.get(bound, "implementation"), implementation);
    for (const invalid of [undefined, null, 1, {}]) {
      assert.throws(() => Reflect.apply(port[BindPort], port, [invalid]), {
        name: "TypeError",
        message: `A ${kind}'s implementation must be a function.`,
      });
    }
  }
});

const methods = { upsert: () => 1, upsertAll: () => 1, delete: () => 1, deleteAll: () => 1 };
const frozenSymbols = [
  ["@openknot-ts/wire/definition-integration", true],
  ["@openknot-ts/wire/bind-port", true],
] as const;

test("model writer, publisher, topic, broadcast and unit of work keep their own keys, freezing and messages", () => {
  const nothing = model<{ readonly entity: "item"; readonly id: string }>()({ invariants: () => success() });
  const cases = [
    {
      port: writer(nothing),
      kind: "writer",
      marker: "@openknot-ts/flow/writer",
      extra: [
        ["model", true],
        ["requirements", true],
      ],
      implementation: methods,
      same: true,
      bindingMarker: "@openknot-ts/flow/writer-binding",
      key: "writer",
      message: "A model writer requires upsert, upsertAll, delete and deleteAll functions.",
    },
    {
      port: publisher<string>(),
      kind: "publisher",
      marker: "@openknot-ts/flow/publisher",
      extra: [],
      implementation: () => undefined,
      same: true,
      bindingMarker: "@openknot-ts/flow/publisher-binding",
      key: "publisher",
      message: "A publisher's implementation must be a function, or a broker with send() and its connection.",
    },
  ] as const;
  for (const { port, kind, marker, extra, implementation, same, bindingMarker, key, message } of cases) {
    assert.equal(port.kind, kind);
    assert.equal(Object.isFrozen(port), true);
    assert.deepEqual(ownShape(port), [["kind", true], ...extra, [marker, true], ...frozenSymbols]);
    const bound = Reflect.apply(port[BindPort], port, [implementation]) as object;
    assert.equal(Object.isFrozen(bound), true);
    assert.deepEqual(ownShape(bound), [
      [key, true],
      ["implementation", true],
      ["@openknot-ts/behavior/implementation-binding", true],
      [bindingMarker, true],
      ["@openknot-ts/wire/definition-integration", true],
    ]);
    assert.equal(Reflect.get(bound, "implementation") === implementation, same);
    assert.throws(() => Reflect.apply(port[BindPort], port, [undefined]), { name: "TypeError", message });
  }

  const subscriptions = [
    ["topic", topic<string, string>()({}), "A topic's implementation requires subscribe and publish functions"],
    ["broadcast", broadcast<string>()({}), "A broadcast's implementation requires subscribe and publish functions"],
  ] as const;
  for (const [kind, port, message] of subscriptions) {
    assert.equal(port.kind, kind);
    assert.equal(Object.isFrozen(port), true);
    assert.equal(Object.isFrozen(port.guards) && Object.isFrozen(port.requirements), true);
    assert.deepEqual(ownShape(port), [
      ["kind", true],
      ["guards", true],
      ["requirements", true],
      ["@openknot-ts/flow/subscription", true],
      ["@openknot-ts/wire/input", true],
      ...frozenSymbols,
    ]);
    const own = {
      subscribe() {
        return this;
      },
      publish() {
        return this;
      },
    };
    const bound = Reflect.apply(port[BindPort], port, [own]) as unknown as { implementation: typeof own };
    assert.deepEqual(ownShape(bound), [
      ["port", true],
      ["implementation", true],
      ["@openknot-ts/flow/subscription-binding", true],
      ["@openknot-ts/wire/definition-integration", true],
    ]);
    assert.equal(Object.isFrozen(bound) && Object.isFrozen(bound.implementation), true);
    assert.notEqual(bound.implementation, own);
    assert.equal(Reflect.apply(bound.implementation.subscribe, undefined, []), own, "subscribe keeps its receiver");
    assert.equal(Reflect.apply(bound.implementation.publish, undefined, []), own, "publish keeps its receiver");
    assert.throws(() => Reflect.apply(port[BindPort], port, [{ subscribe() {} }]), { name: "TypeError", message });
  }

  const transaction = unitOfWork({ hooks: {} });
  assert.equal(Object.isFrozen(transaction) && Object.isFrozen(transaction.hooks), true);
  assert.deepEqual(ownShape(transaction), [
    ["kind", true],
    ["hooks", true],
    ["@openknot-ts/flow/unit-of-work", true],
    ...frozenSymbols,
  ]);
  const driver = {
    transaction() {
      return this;
    },
  };
  const bound = transaction[BindPort](driver as never) as unknown as { implementation: typeof driver };
  assert.deepEqual(ownShape(bound), [
    ["unitOfWork", true],
    ["implementation", true],
    ["@openknot-ts/flow/unit-of-work-binding", true],
    ["@openknot-ts/wire/definition-integration", true],
  ]);
  assert.equal(Object.isFrozen(bound) && Object.isFrozen(bound.implementation), true);
  assert.equal(
    Reflect.apply(bound.implementation.transaction, undefined, []),
    driver,
    "transaction keeps its receiver",
  );
  assert.throws(() => transaction[BindPort]({} as never), {
    name: "TypeError",
    message: "A unit of work's implementation requires transaction()",
  });
});

test("every port family's shapes, binding outcomes, predicates and output readings match the recorded observation", async () => {
  const observed = (await report()).join("\n") + "\n";
  if (process.env.OPENKNOT_UPDATE_PORT_SHAPES === "1") {
    await writeFile(fixture, observed);
  }
  assert.equal(observed, await readFile(fixture, "utf8"));
});
