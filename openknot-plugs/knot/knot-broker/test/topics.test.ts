import { broadcastPlug, SubscriptionLostError, topicPlug } from "../src/index.ts";
import type { BrokerStore } from "../src/index.ts";
import { heartbeatMs, instance, memoryBroker, path, until } from "./fakes.ts";
import { broadcast, topic } from "@openknot-ts/flow";
import assert from "node:assert/strict";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";

type Changed = { readonly roleId: string; readonly name: string };

const roles = topic<string, Changed>()({});
const notices = broadcast<{ readonly text: string }>()({});
const definitions = [
  roles,
  notices,
  topicPlug({ channel: (roleId) => `roles:${roleId}` }, roles),
  broadcastPlug({ channel: "notices" }, notices),
];
const start = (store: BrokerStore, env?: Readonly<Record<string, string>>) =>
  instance(definitions, { store, ...(env === undefined ? {} : { env }) });
type Instance = Awaited<ReturnType<typeof start>>;

/** Subscribes to a role and collects the names it receives. */
async function names({ app }: Instance, roleId = "r1") {
  const received: string[] = [];
  const ended = Promise.withResolvers<unknown>();
  const messages = await app.resolve(roles).subscribe({ input: roleId });
  void (async () => {
    for await (const { name } of messages) {
      received.push(name);
    }
  })().then(ended.resolve, ended.resolve);
  return { received, ended: ended.promise };
}

const publish = ({ app }: Instance, name: string, roleId = "r1") =>
  app.resolve(roles).publish(roleId, { roleId, name });
const numbers = (from: number, to: number) => Array.from({ length: to - from }, (_, index) => String(from + index));

test("a topic message reaches the subscribers of its key on every instance", { timeout: 10_000 }, async () => {
  const { store } = memoryBroker();
  const [a, b, c] = [await start(store), await start(store), await start(store)];
  try {
    const subscribed = await Promise.all([names(a), names(b), names(c)]);
    const other = await names(b, "r2");
    await publish(a, "from a");
    await publish(c, "from c");
    await publish(a, "elsewhere", "r2");
    await until(() => subscribed.every(({ received }) => received.length === 2) && other.received.length === 1);
    assert.deepEqual(subscribed[1]!.received.toSorted(), ["from a", "from c"]);
    assert.deepEqual(other.received, ["elsewhere"]);
  } finally {
    await Promise.all([a.app.stop(), b.app.stop(), c.app.stop()]);
  }
});

test("instances that start together all find each other", { timeout: 10_000 }, async () => {
  const { store } = memoryBroker();
  const instances = await Promise.all([start(store), start(store), start(store), start(store)]);
  try {
    const subscribed = await Promise.all(instances.map((each) => names(each)));
    await Promise.all(instances.map((each, index) => publish(each, String(index))));
    await until(() => subscribed.every(({ received }) => received.length === 4));
  } finally {
    await Promise.all(instances.map(({ app }) => app.stop()));
  }
});

test("a broadcast reaches every instance in its JSON form", { timeout: 10_000 }, async () => {
  const { store } = memoryBroker();
  const [a, b] = [await start(store), await start(store)];
  try {
    const streams = await Promise.all([a, b].map(({ app }) => app.resolve(notices).subscribe({})));
    await a.app.resolve(notices).publish({ text: "maintenance", at: new Date(0) } as { text: string });
    for (const stream of streams) {
      const { value } = await stream[Symbol.asyncIterator]().next();
      assert.deepEqual(value, { text: "maintenance", at: "1970-01-01T00:00:00.000Z" });
    }
    await assert.rejects(a.app.resolve(notices).publish({ text: Number.NaN } as never));
  } finally {
    await Promise.all([a.app.stop(), b.app.stop()]);
  }
});

test("a burst reaches a subscriber elsewhere whole, in the order of its publication", { timeout: 10_000 }, async () => {
  const { store, state } = memoryBroker();
  const [a, b] = [await start(store), await start(store)];
  try {
    const { received } = await names(b);
    await Promise.all(numbers(0, 900).map((name) => publish(a, name)));
    await until(() => received.length === 900);
    assert.deepEqual(received, numbers(0, 900));
    assert.equal(state.puts, 0);
  } finally {
    await Promise.all([a.app.stop(), b.app.stop()]);
  }
});

test(
  "an instance that cannot be reached receives through the database, in order and once, until it is reached again",
  { timeout: 20_000 },
  async () => {
    const { store, state, messages } = memoryBroker();
    const network = await path();
    const a = await start(store);
    const b = await start(store, network.env);
    try {
      const { received } = await names(b);
      await publish(a, "0");
      await until(() => received.length === 1);
      assert.equal(state.puts, 0);

      network.cut();
      for (const name of numbers(1, 50)) {
        await publish(a, name);
      }
      await until(() => received.length === 50);
      await until(() => a.logged("warn", /unreachable/) === 1 && b.logged("warn", /cannot reach this one/) === 1);
      // Its own way out is open, so the other instance hears of it directly.
      const back = await names(a);
      await publish(b, "back");
      await until(() => back.received.length === 1);

      network.restore();
      for (const name of numbers(50, 100)) {
        await publish(a, name);
      }
      await until(() => received.length === 101 && a.logged("info", /reachable again/) === 1);
      assert.equal(b.logged("info", /reaches this one again/), 1);
      assert.deepEqual(
        received.filter((name) => name !== "back"),
        numbers(0, 100),
      );

      const puts = state.puts;
      await publish(a, "100");
      await until(() => received.at(-1) === "100");
      assert.equal(state.puts, puts);
      assert.equal(messages.length, 0);
      assert.equal(a.logged("warn", /unreachable/), 1);
    } finally {
      await Promise.all([a.app.stop(), b.app.stop()]);
      network.close();
    }
  },
);

test("an instance out of reach from its start is told so before the first message", { timeout: 20_000 }, async () => {
  const { store } = memoryBroker();
  const network = await path();
  network.cut();
  const a = await start(store);
  const b = await start(store, network.env);
  try {
    await until(() => b.logged("warn", /cannot reach this one/) === 1);
    const { received } = await names(b);
    await publish(a, "slow");
    await until(() => received.length === 1);
  } finally {
    await Promise.all([a.app.stop(), b.app.stop()]);
    network.close();
  }
});

test("an instance that stops leaves at once; one that stopped responding is removed", { timeout: 10_000 }, async () => {
  const { store, members, messages } = memoryBroker();
  const a = await start(store);
  const b = await start(store);
  try {
    assert.equal(members.size, 2);
    await b.app.stop();
    assert.equal(members.size, 1);
    await publish(a, "nobody");
    assert.equal(messages.length, 0);

    // A crashed process: its row stays and nothing answers at its address.
    members.set("dead", { id: "dead", url: "http://127.0.0.1:1", token: "t", seen: performance.now() });
    await until(() => a.logged("warn", /stopped responding/) === 1);
    assert.equal(members.size, 1);
    assert.equal(messages.length, 0);
    assert.equal(a.logged("warn", /unreachable/), 0);
  } finally {
    await a.app.stop();
  }
});

test("an instance taken for dead ends its subscriptions and joins again", { timeout: 10_000 }, async () => {
  const { store, members } = memoryBroker();
  const [a, b] = [await start(store), await start(store)];
  try {
    const before = await names(b);
    const [, second] = [...members.keys()];
    members.delete(second!);
    assert.ok(SubscriptionLostError.is(await before.ended));
    const after = await names(b);
    await until(() => members.size === 2);
    await sleep(heartbeatMs * 2);
    await publish(a, "again");
    await until(() => after.received.length === 1);
  } finally {
    await Promise.all([a.app.stop(), b.app.stop()]);
  }
});

test("a database outage removes nobody and stops no message", { timeout: 20_000 }, async () => {
  const { store, state, members } = memoryBroker();
  const [a, b] = [await start(store), await start(store)];
  try {
    const { received } = await names(b);
    state.down = true;
    await sleep(heartbeatMs * 6);
    await publish(a, "during");
    await until(() => received.length === 1);
    assert.equal(a.logged("error", /openknot.broker failed/), 1);

    state.down = false;
    await until(() => a.logged("info", /store restored/) === 1 && b.logged("info", /store restored/) === 1);
    await sleep(heartbeatMs * 5);
    assert.equal(members.size, 2);
    assert.equal(a.logged("warn", /./) + b.logged("warn", /./), 0);
    await publish(a, "after");
    await until(() => received.length === 2);
  } finally {
    state.down = false;
    await Promise.all([a.app.stop(), b.app.stop()]);
  }
});

test("the endpoint takes only frames that carry the instance's token", { timeout: 10_000 }, async () => {
  const { store, members } = memoryBroker();
  const a = await start(store);
  try {
    const { received } = await names(a);
    const { url, token } = [...members.values()][0]!;
    const body = JSON.stringify({
      kind: "batch",
      from: "x",
      number: 1,
      deliveries: [{ channel: "roles:r1", text: '{"roleId":"r1","name":"forged"}' }],
    });
    for (const headers of [{}, { authorization: "Bearer wrong" }]) {
      assert.equal((await fetch(url, { method: "POST", headers, body })).status, 401);
    }
    assert.equal((await fetch(url)).status, 401);
    const headers = { authorization: `Bearer ${token}` };
    assert.equal((await fetch(url, { method: "POST", headers, body: "no frame" })).status, 400);
    assert.equal(a.logged("error", /openknot.broker failed/), 0);
    await publish(a, "real");
    await until(() => received.length === 1);
    assert.deepEqual(received, ["real"]);
  } finally {
    await a.app.stop();
  }
});

test("a store that refuses the instance fails its startup", { timeout: 10_000 }, async () => {
  const { store, state } = memoryBroker();
  state.down = true;
  await assert.rejects(start(store), /Database unavailable/);
});

test("settings are validated at startup", async () => {
  const { store } = memoryBroker();
  await assert.rejects(
    start(store, { BROKER_PORT: "70000", BROKER_URL: "ftp://x", BROKER_HEARTBEAT_MS: "1" }),
    /BROKER_PORT[\s\S]*BROKER_URL[\s\S]*BROKER_HEARTBEAT_MS/,
  );
});
