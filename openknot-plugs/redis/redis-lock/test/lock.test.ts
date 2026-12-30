import type { LockCommands } from "../src/index.ts";
import { redisLockOf } from "../src/index.ts";
import { redisLock } from "../src/wire.ts";
import type { UnattendedFailure } from "@openknot-ts/error-reporting";
import { lock } from "@openknot-ts/lock/wire";
import { defineApplication, providePlugs, runApplication, unit } from "@openknot-ts/wire";
import assert from "node:assert/strict";
import { test } from "node:test";

/** What the two scripts do to the lock's key; `redis.integration.ts` runs the scripts themselves. */
function fakeRedis(): LockCommands & { readonly keys: Map<string, string> } {
  const keys = new Map<string, string>();
  let token = 0;
  return {
    keys,
    async sendCommand(arguments_) {
      const [command, , count, key, ...rest] = arguments_.map(String);
      assert.equal(command, "EVAL");
      if (count === "2") {
        if (keys.has(key!)) {
          return null;
        }
        keys.set(key!, rest[1]!);
        return ++token;
      }
      return keys.get(key!) === rest[0] && keys.delete(key!) ? 1 : 0;
    },
  };
}

const unexpected = ({ error }: UnattendedFailure) => assert.fail(error as Error);

test("only one holder runs, and release removes only its own token", async () => {
  const redis = fakeRedis();
  const lock = redisLockOf(redis, { failures: unexpected });
  let release: () => void = () => undefined;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  const first = lock.tryRun("rebuild", { leaseMs: 1000 }, async () => {
    await held;
    return 1;
  });
  assert.deepEqual(await lock.tryRun("rebuild", { leaseMs: 1000 }, async () => 2), { acquired: false });
  release();
  assert.deepEqual(await first, { acquired: true, value: 1 });
  assert.equal(redis.keys.size, 0);
});

test("a failing release is reported, and the caller gets what the work gave", async () => {
  const workError = new Error("work failed");
  const releaseError = new Error("release failed");
  const failures: UnattendedFailure[] = [];
  const commands: LockCommands = {
    async sendCommand([, , count]) {
      if (count === "1") {
        throw releaseError;
      }
      return 1;
    },
  };
  const lock = redisLockOf(commands, { failures: (failure) => void failures.push(failure) });
  const reported = {
    error: releaseError,
    source: "openknot.redis-lock",
    attributes: { "openknot.lock.name": "rebuild" },
  };

  assert.deepEqual(await lock.tryRun("rebuild", { leaseMs: 1000 }, async () => "done"), {
    acquired: true,
    value: "done",
  });
  assert.deepEqual(failures, [reported]);

  await assert.rejects(
    lock.tryRun("rebuild", { leaseMs: 1000 }, async () => {
      throw workError;
    }),
    (error) => error === workError,
  );
  assert.deepEqual(failures, [reported, reported]);
});

test("a failing acquisition rejects and runs no work", async () => {
  const failure = new Error("connection lost");
  const lock = redisLockOf({ sendCommand: () => Promise.reject(failure) }, { failures: unexpected });
  await assert.rejects(
    lock.tryRun("rebuild", { leaseMs: 1000 }, async () => assert.fail("ran")),
    (error) => error === failure,
  );
});

test("redisLock binds the lock contract over the commands its requirements resolve", async () => {
  const redis = fakeRedis();
  const client = unit({ factory: () => redis });
  const settings = unit({ factory: () => ({ prefix: "app" }) });
  const binding = redisLock({
    requirements: { client, settings },
    commands: ({ client }) => client,
    prefix: ({ settings }) => settings.prefix,
  });
  const app = await runApplication(defineApplication({ modules: [providePlugs([client, binding])] }), { stopOn: [] });
  try {
    const held = await app.withScope((scope) =>
      scope.resolve(lock).tryRun("rebuild", { leaseMs: 1_000 }, async () => [...redis.keys.keys()]),
    );
    assert.deepEqual(held, { acquired: true, value: ["app:rebuild"] });
    assert.equal(redis.keys.size, 0);
  } finally {
    await app.stop();
  }
});
