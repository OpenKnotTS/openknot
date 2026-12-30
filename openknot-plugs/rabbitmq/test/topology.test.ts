import { rabbitTopology } from "../src/index.ts";
import { success } from "@openknot-ts/behavior";
import { listener, publisher } from "@openknot-ts/flow";
import { provideFlow } from "@openknot-ts/flow/wire";
import { health, healthProbes } from "@openknot-ts/health";
import { config, defineApplication, providePlugs, resource, runApplication } from "@openknot-ts/wire";
import type { Plug } from "@openknot-ts/wire";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mock, test } from "node:test";
import type { Connection } from "rabbitmq-client";
import { z } from "zod";

/** Stands for the broker: records what is declared on it. */
function recordingConnection(refuse?: Error) {
  const declared: unknown[] = [];
  const state = { acquired: 0 };
  const channel = {
    exchangeDeclare: async (options: unknown) => declared.push(options),
    queueDeclare: async (options: unknown) => {
      if (refuse !== undefined) {
        throw refuse;
      }
      declared.push(options);
    },
    exchangeBind: async (options: unknown) => declared.push(options),
    queueBind: async (options: unknown) => declared.push(options),
    close: async () => undefined,
  };
  const native = Object.assign(new EventEmitter(), { ready: true, acquire: async () => channel });
  const connection = resource({
    async initialize() {
      state.acquired += 1;
      return { value: native as unknown as Connection, release: () => undefined };
    },
  });
  return { connection: { consuming: connection, publishing: connection }, declared, native, state };
}

const settings = config({ ROLES_QUEUE: z.string().min(1), AUDIT_QUEUE: z.string().optional() });

const start = (plug: Plug, env: Readonly<Record<string, string>>) =>
  runApplication(defineApplication({ modules: [provideFlow([]), providePlugs([plug])] }), { env, stopOn: [] });

test("topology rejects unknown references and duplicate names from dynamically loaded declarations", () => {
  const invalid: Parameters<typeof rabbitTopology>[0][] = [
    { exchanges: [{ exchange: "roles" }], queues: [], routes: [{ exchange: "unknown", routingKey: "created" }] },
    { exchanges: [], queues: [{ queue: "roles" }], routes: [{ exchange: "", routingKey: "unknown" }] },
    {
      exchanges: [{ exchange: "roles" }],
      queues: [],
      routes: [],
      queueBindings: [{ exchange: "roles", queue: "missing" }],
    },
    {
      exchanges: [{ exchange: "roles" }],
      queues: [],
      routes: [],
      exchangeBindings: [{ source: "roles", destination: "missing" }],
    },
    { exchanges: [{ exchange: "roles" }, { exchange: "roles" }], queues: [], routes: [] },
    { exchanges: [], queues: [{ queue: "roles" }, { queue: "roles" }], routes: [] },
    { exchanges: [{ exchange: "" }], queues: [], routes: [] },
    { exchanges: [], queues: [{ queue: "" }], routes: [] },
  ];
  for (const options of invalid) {
    assert.throws(() => rabbitTopology(options), TypeError);
  }
});

test("bindings require an explicit selection when several queues or publish routes exist", () => {
  const topology = rabbitTopology({
    exchanges: [{ exchange: "roles" }, { exchange: "logs" }],
    queues: [{ queue: "roles.audit" }, { queue: "logs.audit" }],
    routes: [
      { exchange: "roles", routingKey: "created" },
      { exchange: "logs", routingKey: "logged" },
    ],
  });
  const received = listener({ run: () => success() });
  const events = publisher<number>();
  assert.throws(() => topology.rabbitListener(received), /Select a declared Rabbit queue/);
  assert.throws(() => topology.rabbitPublisher(events), /Select a declared Rabbit publish route/);
});

test("a listener's queue declares its dead-letter exchange unless the listener accepts losing messages", async () => {
  const received = listener({ run: () => success() });
  const refusal = /"roles" would lose the messages .* declare its "x-dead-letter-exchange"/;
  const declared = (arguments_?: Record<string, unknown>) => ({
    exchanges: [],
    queues: [{ queue: "roles", ...(arguments_ === undefined ? {} : { arguments: arguments_ }) }],
    routes: [],
  });
  const none = rabbitTopology(declared());
  assert.throws(() => none.rabbitListener(received), refusal);
  assert.throws(() => none.rabbitListener({ queue: "roles" }, received), refusal);
  assert.ok(none.rabbitListener({ queue: "roles", deadLetter: false }, received));
  // The default exchange has an empty name.
  assert.ok(rabbitTopology(declared({ "x-dead-letter-exchange": "" })).rabbitListener(received));

  const configured = rabbitTopology({
    connection: recordingConnection().connection,
    requirements: { settings },
    declare: () => declared(),
  });
  await assert.rejects(start(configured.rabbitListener(received), { ROLES_QUEUE: "roles" }), refusal);
});

test("retry delays that a timer cannot wait for fail startup", async () => {
  const { rabbitListener } = rabbitTopology({
    connection: recordingConnection().connection,
    exchanges: [],
    queues: [{ queue: "roles" }],
    routes: [],
  });
  const received = listener({ run: () => success() });
  for (const delay of [-1, 1.5, Number.NaN, 2_147_483_648]) {
    await assert.rejects(
      start(rabbitListener({ queue: "roles", deadLetter: false, retryDelaysMs: [delay] }, received), {}),
      /retry delays/,
    );
  }
});

test("a topology declared from config takes its names, arguments and optional queues from the environment", async () => {
  const { connection, declared } = recordingConnection();
  const { rabbitConnection } = rabbitTopology({
    connection,
    requirements: { settings },
    declare: ({ settings }) => ({
      exchanges: [{ exchange: settings.ROLES_QUEUE }],
      queues: [
        { queue: settings.ROLES_QUEUE, arguments: { "x-message-ttl": 5_000 } },
        ...(settings.AUDIT_QUEUE === undefined ? [] : [{ queue: settings.AUDIT_QUEUE }]),
      ],
      routes: [],
      queueBindings: [{ exchange: settings.ROLES_QUEUE, queue: settings.ROLES_QUEUE, routingKey: "role.*" }],
    }),
  });
  const application = defineApplication({ modules: [providePlugs([rabbitConnection.consuming])] });
  const roles = [
    { durable: true, exchange: "roles" },
    { durable: true, queue: "roles", arguments: { "x-message-ttl": 5_000 } },
  ];
  const bound = { exchange: "roles", queue: "roles", routingKey: "role.*" };

  const one = await runApplication(application, { env: { ROLES_QUEUE: "roles" }, stopOn: [] });
  await one.stop();
  assert.deepEqual(declared.splice(0), [...roles, bound]);

  const two = await runApplication(application, { env: { ROLES_QUEUE: "roles", AUDIT_QUEUE: "audit" }, stopOn: [] });
  await two.stop();
  assert.deepEqual(declared, [...roles, { durable: true, queue: "audit" }, bound]);
});

test("a topology declared from config names a missing variable before it connects", async () => {
  const { connection, state } = recordingConnection();
  const { rabbitListener } = rabbitTopology({
    connection,
    requirements: { settings },
    declare: ({ settings }) => ({ exchanges: [], queues: [{ queue: settings.ROLES_QUEUE }], routes: [] }),
  });
  await assert.rejects(start(rabbitListener(listener({ run: () => success() })), {}), /ROLES_QUEUE/);
  assert.equal(state.acquired, 0);
});

test("a topology declared from config refuses at startup what a literal one refuses at definition", async () => {
  const { connection, declared } = recordingConnection();
  const env = { ROLES_QUEUE: "roles", AUDIT_QUEUE: "audit" };
  const received = listener({ run: () => success() });
  const events = publisher<number>();
  const topology = rabbitTopology({
    connection,
    requirements: { settings },
    declare: ({ settings }) => ({
      exchanges: [],
      queues: [{ queue: settings.ROLES_QUEUE }, { queue: settings.AUDIT_QUEUE ?? "" }],
      routes: [
        { exchange: "", routingKey: settings.ROLES_QUEUE },
        { exchange: "", routingKey: settings.AUDIT_QUEUE ?? "" },
      ],
    }),
  });

  await assert.rejects(start(topology.rabbitListener(received), { ...env, AUDIT_QUEUE: "roles" }), /distinct nonempty/);
  assert.deepEqual(declared, []);
  await assert.rejects(start(topology.rabbitListener(received), env), /Select a declared Rabbit queue/);
  await assert.rejects(
    start(
      topology.rabbitListener(() => ({ queue: "missing" }), received),
      env,
    ),
    /Select a declared Rabbit queue/,
  );
  await assert.rejects(start(topology.rabbitPublisher(events), env), /Select a declared Rabbit publish route/);
  await assert.rejects(
    start(
      topology.rabbitPublisher(({ settings }) => ({ exchange: "missing", routingKey: settings.ROLES_QUEUE }), events),
      env,
    ),
    /Select a declared Rabbit publish route/,
  );
});

test("an exclusive queue is declared only where it is consumed, and each role opens only when it is used", async () => {
  const consuming = recordingConnection();
  const publishing = recordingConnection();
  const topology = rabbitTopology({
    connection: { consuming: consuming.connection.consuming, publishing: publishing.connection.publishing },
    exchanges: [{ exchange: "events" }],
    queues: [{ queue: "shared" }, { queue: "own", exclusive: true }],
    routes: [{ exchange: "events", routingKey: "event" }],
    queueBindings: [
      { exchange: "events", queue: "shared", routingKey: "event" },
      { exchange: "events", queue: "own", routingKey: "event" },
    ],
  });
  const run = async (watched: (typeof topology.rabbitConnection)["consuming"]) => {
    const app = await runApplication(defineApplication({ modules: [providePlugs([watched])] }), {
      env: {},
      stopOn: [],
    });
    await app.stop();
  };
  await run(topology.rabbitConnection.publishing);
  assert.deepEqual([consuming.state.acquired, publishing.state.acquired], [0, 1]);
  assert.deepEqual(publishing.declared, [
    { durable: true, exchange: "events" },
    { durable: true, queue: "shared" },
    { exchange: "events", queue: "shared", routingKey: "event" },
  ]);
  await run(topology.rabbitConnection.consuming);
  assert.deepEqual([consuming.state.acquired, publishing.state.acquired], [1, 1]);
  assert.equal(consuming.declared.length, 5);
});

test("a declaration the broker refuses fails startup before the publisher exists", async () => {
  const { connection, native } = recordingConnection(new Error("PRECONDITION_FAILED"));
  const createPublisher = mock.fn();
  Object.assign(native, { createPublisher });
  const events = publisher<number>();
  const { rabbitPublisher } = rabbitTopology({
    connection,
    exchanges: [],
    queues: [{ queue: "roles" }],
    routes: [{ exchange: "", routingKey: "roles" }],
  });
  await assert.rejects(start(rabbitPublisher(events), {}), /PRECONDITION_FAILED/);
  assert.equal(createPublisher.mock.callCount(), 0);
});

test("the health check follows the connections in use and opens none", async () => {
  const consuming = recordingConnection();
  const publishing = recordingConnection();
  const { rabbitConnection, rabbitHealthCheck } = rabbitTopology({
    connection: { consuming: consuming.connection.consuming, publishing: publishing.connection.publishing },
    exchanges: [],
    queues: [{ queue: "roles" }],
    routes: [],
  });
  const app = await runApplication(
    defineApplication({ modules: [health, providePlugs([rabbitConnection.publishing, rabbitHealthCheck()])] }),
    { env: {}, stopOn: [] },
  );
  const { signal } = new AbortController();
  const checked = async () => (await app.resolve(healthProbes).health({ signal })).checks.rabbitmq;
  assert.deepEqual([consuming.state.acquired, publishing.state.acquired], [0, 1]);
  assert.equal(await checked(), "up");
  publishing.native.ready = false;
  assert.equal(await checked(), "down");
  publishing.native.ready = true;
  assert.equal(await checked(), "up");
  await app.stop();
});

test("the default prefetch fills the listener's concurrency", async () => {
  for (const { config, expected } of [
    { config: {}, expected: 8 },
    { config: { concurrency: 2 }, expected: 8 },
    { config: { concurrency: 20 }, expected: 20 },
    { config: { concurrency: 20, qos: { prefetchCount: 5 } }, expected: 5 },
  ]) {
    const { connection, native } = recordingConnection();
    const prefetched: unknown[] = [];
    Object.assign(native, {
      createConsumer: ({ qos }: { readonly qos: { readonly prefetchCount: number } }) => {
        prefetched.push(qos.prefetchCount);
        const consumer = new EventEmitter();
        return Object.assign(consumer, {
          start: () => queueMicrotask(() => consumer.emit("ready")),
          close: async () => undefined,
        });
      },
    });
    const received = listener({ run: () => success() });
    const { rabbitListener } = rabbitTopology({ connection, exchanges: [], queues: [{ queue: "roles" }], routes: [] });
    const app = await runApplication(
      defineApplication({
        modules: [
          provideFlow([received]),
          providePlugs([rabbitListener({ queue: "roles", deadLetter: false, ...config }, received)]),
        ],
      }),
      { env: {}, stopOn: [] },
    );
    await app.stop();
    assert.deepEqual(prefetched, [expected]);
  }
});
