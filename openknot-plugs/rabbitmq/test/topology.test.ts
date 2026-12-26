import { rabbitTopology } from "../src/index.ts";
import { success } from "@openknot-ts/behavior";
import { listener, publisher } from "@openknot-ts/flow";
import { provideFlow } from "@openknot-ts/flow/wire";
import { config, defineApplication, providePlugs, resource, runApplication } from "@openknot-ts/wire";
import type { Plug } from "@openknot-ts/wire";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { test } from "node:test";
import type { Connection } from "rabbitmq-client";
import { z } from "zod";

/** Stands for the broker: records what is declared on it. */
function recordingConnection() {
  const declared: unknown[] = [];
  const state = { acquired: 0 };
  const channel = {
    exchangeDeclare: async (options: unknown) => declared.push(options),
    queueDeclare: async (options: unknown) => declared.push(options),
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
  return { connection, declared, state };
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
  const application = defineApplication({ modules: [providePlugs([rabbitConnection])] });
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
