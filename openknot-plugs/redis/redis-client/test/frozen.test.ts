import { redisClient } from "../src/index.ts";
import { composeModule, defineApplication, runApplication } from "@openknot-ts/wire";
import assert from "node:assert/strict";
import { createServer } from "node:net";
import type { AddressInfo, Socket } from "node:net";
import { test } from "node:test";
import type { TestContext } from "node:test";
import { createClient } from "redis";

/** A server that answers every command until it freezes: its connections then stay open without a reply. */
async function redisServer(t: TestContext) {
  const state = { frozen: false };
  const sockets = new Set<Socket>();
  const server = createServer((socket) => {
    sockets.add(socket);
    socket.on("error", () => undefined).once("close", () => sockets.delete(socket));
    socket.setEncoding("latin1").on("data", (chunk) => {
      if (!state.frozen) {
        socket.write(
          `${chunk}`
            .match(/\*\d+\r\n/g)
            ?.map(() => "+PONG\r\n")
            .join("") ?? "",
        );
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(async () => {
    const closed = new Promise((resolve) => server.close(resolve));
    for (const socket of sockets) {
      socket.destroy();
    }
    await closed;
  });
  return Object.assign(state, { url: `redis://127.0.0.1:${(server.address() as AddressInfo).port}` });
}

function application(create: () => ReturnType<typeof createClient>) {
  const redis = redisClient({ create: () => ({ commands: create(), subscriber: create() }) });
  return { redis, definition: defineApplication({ modules: [composeModule({ providers: { redis } })] }) };
}

test(
  "a client its reconnection strategy gives up on is lost, and one that keeps trying is restored",
  { timeout: 10_000 },
  async (t) => {
    for (const { recovers, socket } of [
      // By default node-redis gives up on a socket timeout, and says so only with `terminated`.
      { recovers: false, socket: { socketTimeout: 100 } },
      { recovers: true, socket: { socketTimeout: 100, reconnectStrategy: () => 10 } },
    ]) {
      const server = await redisServer(t);
      const { redis, definition } = application(() => createClient({ url: server.url, pingInterval: 20, socket }));
      const app = await runApplication(definition, { stopOn: [] });
      const { connection } = app.resolve(redis);
      const watched = [connection.commands, connection.subscriber].map((client) => {
        const seen: string[] = [];
        const lost = Promise.withResolvers<void>();
        const restored = Promise.withResolvers<void>();
        client.watch({
          lost: () => {
            seen.push("lost");
            lost.resolve();
          },
          restored: () => {
            seen.push("restored");
            restored.resolve();
          },
        });
        return { seen, lost: lost.promise, restored: restored.promise };
      });
      server.frozen = true;
      await Promise.all(watched.map(({ lost }) => lost));
      server.frozen = false;
      if (recovers) {
        await Promise.all(watched.map(({ restored }) => restored));
      }
      for (const { seen } of watched) {
        assert.deepEqual(seen, recovers ? ["lost", "restored"] : ["lost"]);
      }
      await app.stop();
    }
  },
);

test("a frozen server holds the release only until the application's stop limit", { timeout: 10_000 }, async (t) => {
  const server = await redisServer(t);
  const { redis, definition } = application(() => createClient({ url: server.url }));
  const app = await runApplication(definition, { stopOn: [], stopTimeoutMs: 50 });
  server.frozen = true;
  // The reply it waits for never comes, so closing gracefully cannot end.
  const command = assert.rejects(app.resolve(redis).commands.sendCommand(["PING"]));
  await assert.rejects(app.stop(), (error: AggregateError) => {
    assert.deepEqual(
      error.errors.map(({ message }) => message),
      ["Shutdown did not finish within 50 ms: it was waiting for the resource 'redis'."],
    );
    return true;
  });
  await command;
});
