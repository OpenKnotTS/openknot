import { redisReplicationChannelOf } from "../src/index.ts";
import assert from "node:assert/strict";
import { test } from "node:test";

test("an outage while the subscription closes is still reported", async () => {
  const watchers = new Set<{ lost(): void; restored(): void }>();
  const unsubscribed = Promise.withResolvers<void>();
  let lost = 0;
  const channel = redisReplicationChannelOf(
    {
      commands: { sendCommand: async () => null } as never,
      subscriber: { subscribe: async () => undefined, unsubscribe: () => unsubscribed.promise } as never,
    },
    {
      connection: {
        watch(handlers) {
          watchers.add(handlers);
          return () => watchers.delete(handlers);
        },
      },
    },
  );
  const subscription = await channel.subscribe({
    message: () => undefined,
    lost: () => lost++,
    restored: () => undefined,
  });
  const closed = subscription.close();
  for (const watcher of watchers) {
    watcher.lost();
  }
  unsubscribed.resolve();
  await closed;
  assert.equal(lost, 1);
  assert.equal(watchers.size, 0);
});
