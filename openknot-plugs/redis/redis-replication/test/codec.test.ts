import type { ReplicaSubscriber } from "../src/index.ts";
import { encodeOrder, redisReplicaStoreOf, redisReplicationChannelOf } from "../src/index.ts";
import { redisReplicaStore } from "../src/wire.ts";
import { redisReplicationChannel } from "../src/wire.ts";
import type { ReplicationHandlers } from "@openknot-ts/replication";
import { encodeReplicationMessage, ReplicaFenced, replicaStore, replicationChannel } from "@openknot-ts/replication";
import { composeModule, connectionWatch, defineApplication, runApplication, unit } from "@openknot-ts/wire";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { test } from "node:test";

const steady = { watch: () => () => undefined };

/** A connection the test drops with `lost` and brings back with `restored`; `events` holds its watchers' listeners. */
function outages() {
  const events = new EventEmitter();
  const connection = connectionWatch(({ lost, restored }) => {
    events.on("lost", lost);
    events.on("restored", restored);
    return () => {
      events.off("lost", lost);
      events.off("restored", restored);
    };
  });
  return { events, connection };
}

test("encoded orders compare as strings in the order of their values", () => {
  const orders = [0, 1, 9, 10, 99, 100, 2n ** 60n, "a", "b"] as const;
  const encoded = orders.map(encodeOrder);
  assert.deepEqual([...encoded].sort(), encoded);
  for (const invalid of [-1, 1.5, Number.NaN, 10n ** 20n]) {
    assert.throws(() => encodeOrder(invalid), TypeError);
  }
});

test("a channel listener does not throw on a malformed payload", async () => {
  const listeners = new Map<string, (message: string) => void>();
  const subscriber: ReplicaSubscriber = {
    subscribe: async (_channel, listener) => {
      listeners.set("message", (message) => listener(message, "test"));
      return undefined;
    },
    unsubscribe: async () => undefined,
  };
  const channel = redisReplicationChannelOf(
    { commands: { sendCommand: async () => 1 }, subscriber },
    { connection: steady },
  );
  const subscription = await channel.subscribe({
    message: () => undefined,
    lost: () => undefined,
    restored: () => undefined,
  });
  const messageListener = listeners.get("message");
  assert.ok(messageListener !== undefined);
  assert.doesNotThrow(() => messageListener!("not json"));
  await subscription.close();
});

test("redisReplicaStoreOf exposes a configured connection", () => {
  const commands = { sendCommand: async () => undefined };
  const connection = { watch: () => () => undefined };
  const store = redisReplicaStoreOf(commands, { connection });
  assert.equal(store.connection, connection);
});

test("redisReplicaStore builds its connection from its requirements", async () => {
  const connection = { watch: () => () => undefined };
  const events = unit({ factory: () => connection });
  const storage = redisReplicaStore({
    requirements: { events },
    commands: () => ({ sendCommand: async () => undefined }),
    connection: ({ events: own }) => own,
  });
  const app = await runApplication(
    defineApplication({ modules: [composeModule({ providers: [{ source: storage }] })] }),
  );
  try {
    const store = await app.withScope((scope) => scope.resolve(replicaStore));
    assert.equal(store.connection, connection);
  } finally {
    await app.stop();
  }
});

test("replica store settings callbacks retain native TTL validation", async () => {
  const settings = unit({ factory: () => ({ ttl: 0 }) });
  const storage = redisReplicaStore({
    requirements: { settings },
    commands: () => ({ sendCommand: async () => undefined }),
    options: ({ settings }) => ({ prefix: "independent", tombstoneTtl: settings.ttl }),
  });
  await assert.rejects(
    runApplication(defineApplication({ modules: [composeModule({ providers: [{ source: storage }] })] })),
    /tombstone TTL/,
  );
});

test("script rejections are recognized by their message, whatever their type", async () => {
  const sent: unknown[] = [];
  const rejections = [{ message: "NOSCRIPT No matching script" }, { message: "ERR REPLICA_FENCED" }];
  const store = redisReplicaStoreOf({
    sendCommand: async (arguments_) => {
      sent.push(arguments_[0]);
      throw rejections.shift();
    },
  });
  await assert.rejects(store.complete("role:v1", "a"), ReplicaFenced.is);
  assert.deepEqual(sent, ["EVALSHA", "EVAL"]);
});

// What counts as a message is tested with the codec, in @openknot-ts/replication.
const malformedMessages = [
  "not json",
  '{"type":"changes","origin":"external","keyspace":"test:role:v1","changes":[null]}',
];
const validMessages = [
  {
    type: "changes",
    origin: "external",
    keyspace: "test:role:v1",
    changes: [
      { entity: "role", id: 2, order: 2, type: "delete" },
      { entity: "role", id: 3n, order: 3n, type: "set" },
    ],
  },
  { type: "clear", origin: "external", keyspace: "test:role:v1" },
  { type: "stale", origin: "external", keyspace: "role", ids: ["r1", 2, 3n] },
] as const;

test("the channel drops malformed change entries before invoking its listener", async (t) => {
  const listeners = new Map<string, (message: string) => void>();
  const subscriber: ReplicaSubscriber = {
    subscribe: async (_channel, listener) => {
      listeners.set("message", (message) => listener(message, "test"));
    },
    unsubscribe: async () => {
      listeners.delete("message");
    },
  };
  const channel = redisReplicationChannelOf(
    { commands: { sendCommand: async () => 1 }, subscriber },
    { connection: steady },
  );
  const delivered: Parameters<ReplicationHandlers["message"]>[0][] = [];
  const ids: (string | number | bigint)[] = [];
  const subscription = await channel.subscribe({
    message: (message) => {
      if (message.type === "changes") {
        ids.push(...message.changes.map((change) => change.id));
      }
      delivered.push(message);
    },
    lost: () => undefined,
    restored: () => undefined,
  });
  t.after(() => subscription.close());
  const listener = listeners.get("message");
  assert.ok(listener);
  for (const payload of malformedMessages) {
    assert.doesNotThrow(() => listener(payload), payload);
    assert.deepEqual(delivered, [], payload);
  }
  for (const message of validMessages) {
    listener(encodeReplicationMessage(message));
  }
  assert.deepEqual(delivered, validMessages);
  assert.deepEqual(ids, [2, 3n]);
});

test("a subscription reports its connection's outages until it closes, and a failed one stops watching", async () => {
  const { events, connection } = outages();
  const refusal = new Error("Subscription denied");
  let denied = true;
  const subscriber: ReplicaSubscriber = {
    subscribe: async () => {
      if (denied) {
        throw refusal;
      }
      return undefined;
    },
    unsubscribe: async () => undefined,
  };
  const channel = redisReplicationChannelOf({ commands: { sendCommand: async () => 1 }, subscriber }, { connection });
  const observed: string[] = [];
  const handlers: ReplicationHandlers = {
    message: () => undefined,
    lost: () => {
      observed.push("lost");
    },
    restored: () => {
      observed.push("restored");
    },
  };
  await assert.rejects(channel.subscribe(handlers), (error) => error === refusal);
  assert.equal(events.listenerCount("lost"), 0);
  denied = false;
  const subscription = await channel.subscribe(handlers);
  try {
    events.emit("lost");
    events.emit("restored");
    assert.deepEqual(observed, ["lost", "restored"]);
  } finally {
    await subscription.close();
  }
  assert.equal(events.listenerCount("lost"), 0);
  events.emit("lost");
  events.emit("restored");
  assert.deepEqual(observed, ["lost", "restored"]);
});

test("redisReplicationChannel subscribes and watches on what its requirements resolve", async () => {
  const subscribed: string[] = [];
  const subscriber: ReplicaSubscriber = {
    subscribe: async (channel) => {
      subscribed.push(String(channel));
      return undefined;
    },
    unsubscribe: async () => undefined,
  };
  const { events, connection } = outages();
  const redis = unit({
    factory: () => ({ commands: { sendCommand: async () => 1 }, subscriber, connection: { subscriber: connection } }),
  });
  const settings = unit({ factory: () => ({ channel: "app" }) });
  const binding = redisReplicationChannel({
    requirements: { redis, settings },
    connections: ({ redis }) => redis,
    connection: ({ redis }) => redis.connection.subscriber,
    channel: ({ settings }) => settings.channel,
  });
  const app = await runApplication(
    defineApplication({ modules: [composeModule({ providers: [{ source: redis }, { source: binding }] })] }),
  );
  try {
    const channel = await app.withScope((scope) => scope.resolve(replicationChannel));
    const subscription = await channel.subscribe({
      message: () => undefined,
      lost: () => undefined,
      restored: () => undefined,
    });
    assert.deepEqual(subscribed, ["app"]);
    assert.equal(events.listenerCount("lost"), 1);
    await subscription.close();
  } finally {
    await app.stop();
  }
});
