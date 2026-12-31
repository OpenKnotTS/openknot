import { lock } from "@openknot-ts/lock/wire";
import type { Definition } from "@openknot-ts/wire";
import { composeModule, defineApplication, runApplication } from "@openknot-ts/wire";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";

/** An application of a lock and what it requires. */
export function start(definitions: readonly Definition[]) {
  return runApplication(
    defineApplication({ modules: [composeModule({ providers: definitions.map((source) => ({ source })) })] }),
    { stopOn: [], env: { LOG_LEVEL: "error" } },
  );
}

/** The lock's contract. */
export async function lockContract(definitions: readonly Definition[]): Promise<void> {
  const app = await start(definitions);
  const name = `job:${randomUUID()}`;
  const leaseMs = 10_000;
  try {
    const { tryRun } = app.resolve(lock);
    const tokens: number[] = [];
    const take = (options = { leaseMs }) => tryRun(name, options, async ({ token }) => tokens.push(token));

    // One holder, which gives the lock back when its work ends, also when it fails.
    const held = await tryRun(name, { leaseMs }, async ({ token }) => {
      tokens.push(token);
      assert.deepEqual(await take(), { acquired: false });
      assert.equal((await tryRun(`${name}:other`, { leaseMs }, async () => 1)).acquired, true);
      return "done";
    });
    assert.deepEqual(held, { acquired: true, value: "done" });
    const failed = new Error("work failed");
    await assert.rejects(
      tryRun(name, { leaseMs }, () => Promise.reject(failed)),
      (error) => error === failed,
    );

    // A lease that ended is another's to take, and its first holder does not release it.
    const entered = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<void>();
    const next = await tryRun(name, { leaseMs: 30 }, async ({ token }) => {
      tokens.push(token);
      await sleep(60);
      const second = tryRun(name, { leaseMs }, async ({ token }) => {
        tokens.push(token);
        entered.resolve();
        await finish.promise;
      });
      await Promise.race([entered.promise, second]);
      return { second };
    });
    assert.ok(next.acquired);
    assert.deepEqual(await take(), { acquired: false });
    finish.resolve();
    assert.equal((await next.value.second).acquired, true);

    for (let index = 0; index < 20; index++) {
      assert.equal((await take()).acquired, true);
    }
    assert.ok(
      tokens.every((token, index) => index === 0 || token > tokens[index - 1]!),
      tokens.join(),
    );
    await assert.rejects(
      tryRun(name, { leaseMs: 0 }, async () => 1),
      /positive integer/,
    );
  } finally {
    await app.stop();
  }
}
