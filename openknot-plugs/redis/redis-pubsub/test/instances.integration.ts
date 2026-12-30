import { redisTopic, SubscriptionLostError } from "../src/index.ts";
import { topic } from "@openknot-ts/flow";
import { provideFlow } from "@openknot-ts/flow/wire";
import { redisClient } from "@openknot-ts/redis-client";
import { defineApplication, plug, providePlugs, resource, runApplication } from "@openknot-ts/wire";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { connect, createServer } from "node:net";
import type { Socket } from "node:net";
import { test } from "node:test";
import { createClient } from "redis";

const url = process.env.REDIS_URL ?? "";
const skip = url === "" ? "set REDIS_URL to run against Redis" : false;

type RoleChanged = { readonly roleId: string; readonly name: string };
const roles = topic<string, RoleChanged>()({});

async function instance(run: string, name: string, server = url) {
  const redis = redisClient({
    create: () => ({
      commands: createClient({ url: server }),
      subscriber: createClient({ url: server, name: `${run}-${name}-subscriber` }),
    }),
  });
  const roleDelivery = resource({
    requirements: { redis },
    initialize: ({ redis }) =>
      redisTopic<string, RoleChanged>({
        commands: redis.commands,
        subscriber: redis.subscriber,
        connection: redis.connection.subscriber,
        channel: (roleId) => `${run}:roles:${roleId}`,
      }),
  });
  const roleBinding = plug({ port: roles, requirements: { roleDelivery }, bind: ({ roleDelivery }) => roleDelivery });
  const app = await runApplication(
    defineApplication({ modules: [provideFlow([roles]), providePlugs([redis, roleDelivery, roleBinding])] }),
    { stopOn: [] },
  );
  return { app, redis: app.resolve(redis) };
}

async function subscribe(app: Awaited<ReturnType<typeof instance>>["app"], roleId: string) {
  return (await app.resolve(roles).subscribe({ input: roleId }))[Symbol.asyncIterator]();
}

test(
  "an event published on one instance reaches its key's subscribers on another instance only",
  { skip },
  async () => {
    const run = `openknot-test:${randomUUID()}`;
    const a = await instance(run, "a");
    const b = await instance(run, "b");
    try {
      const dispatcher = await subscribe(b.app, "dispatcher");
      const auditor = await subscribe(b.app, "auditor");
      await a.app.resolve(roles).publish("dispatcher", { roleId: "dispatcher", name: "Dispatcher" });
      await a.app.resolve(roles).publish("auditor", { roleId: "auditor", name: "Auditor" });
      assert.deepEqual((await dispatcher.next()).value, { roleId: "dispatcher", name: "Dispatcher" });
      assert.deepEqual((await auditor.next()).value, { roleId: "auditor", name: "Auditor" });
    } finally {
      await Promise.all([a.app.stop(), b.app.stop()]);
    }
  },
);

test(
  "a dropped subscriber connection ends the instance's subscriptions, and once it is back they deliver again",
  { skip, timeout: 20_000 },
  async () => {
    const run = `openknot-test:${randomUUID()}`;
    const a = await instance(run, "a");
    const b = await instance(run, "b");
    try {
      const dispatcher = await subscribe(b.app, "dispatcher");
      const ended = assert.rejects(dispatcher.next(), SubscriptionLostError.is);
      const lost = Promise.withResolvers<void>();
      const restored = Promise.withResolvers<void>();
      const unwatch = b.redis.connection.subscriber.watch({ lost: lost.resolve, restored: restored.resolve });
      const clients = String(await a.redis.commands.sendCommand(["CLIENT", "LIST", "TYPE", "pubsub"]));
      const id = /id=(\d+) .*name=(\S+)/
        .exec(clients.split("\n").find((line) => line.includes(`name=${run}-b-subscriber`)) ?? "")
        ?.at(1);
      assert.ok(id, "instance b's subscriber is a pub/sub client");
      await a.redis.commands.sendCommand(["CLIENT", "KILL", "ID", id]);
      await lost.promise;
      await ended;
      await restored.promise;
      unwatch();

      const again = await subscribe(b.app, "dispatcher");
      await a.app.resolve(roles).publish("dispatcher", { roleId: "dispatcher", name: "Restored" });
      assert.deepEqual((await again.next()).value, { roleId: "dispatcher", name: "Restored" });
    } finally {
      await Promise.all([a.app.stop(), b.app.stop()]);
    }
  },
);

test(
  "a stop does not wait for a server that is out of reach, and an earlier outage does not fail it",
  { skip },
  async (t) => {
    const target = new URL(url);
    const sockets = new Set<Socket>();
    let down = false;
    const proxy = createServer((client) => {
      if (down) {
        client.destroy();
        return;
      }
      const upstream = connect(Number(target.port || 6379), target.hostname);
      for (const [from, to] of [
        [client, upstream],
        [upstream, client],
      ] as const) {
        sockets.add(from);
        from.pipe(to);
        from.on("error", () => to.destroy());
        from.on("close", () => {
          sockets.delete(from);
          to.destroy();
        });
      }
    });
    await new Promise<void>((resolve) => proxy.listen(0, "127.0.0.1", resolve));
    t.after(() => new Promise((resolve) => proxy.close(resolve)));
    const { port } = proxy.address() as { readonly port: number };
    const outage = () => {
      down = true;
      for (const socket of sockets) {
        socket.destroy();
      }
    };
    const run = `openknot-test:${randomUUID()}`;

    const recovered = await instance(run, "recovered", `redis://127.0.0.1:${port}`);
    const messages = await subscribe(recovered.app, "roles");
    outage();
    await assert.rejects(messages.next(), SubscriptionLostError.is);
    down = false;
    await once(recovered.redis.subscriber, "ready");
    await recovered.app.stop();

    const unreachable = await instance(run, "unreachable", `redis://127.0.0.1:${port}`);
    const waiting = await subscribe(unreachable.app, "roles");
    outage();
    await assert.rejects(waiting.next(), SubscriptionLostError.is);
    const began = performance.now();
    await unreachable.app.stop();
    assert.ok(performance.now() - began < 2_000);
  },
);
