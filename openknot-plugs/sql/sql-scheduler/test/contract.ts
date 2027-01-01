import { success } from "@openknot-ts/behavior";
import { scheduler } from "@openknot-ts/flow";
import { scheduleStore, schedulerPlug } from "@openknot-ts/knot-scheduler";
import { composeModule, defineApplication, runApplication } from "@openknot-ts/wire";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";

/** An application of a store and what it requires. */
export function start(definitions: readonly object[]) {
  return runApplication(
    defineApplication({ modules: [composeModule({ providers: definitions.map((source) => ({ source })) as never })] }),
    { stopOn: [], env: { LOG_LEVEL: "error" } },
  );
}

/** The store's contract. `run` runs a statement on the same database. */
export async function schedulerContract(
  definitions: readonly object[],
  run: (statement: string) => unknown,
): Promise<void> {
  const app = await start([...definitions, schedulerPlug({ name: "other" }, idle)]);
  const name = `job:${randomUUID()}`;
  try {
    const store = app.resolve(scheduleStore);

    // A new schedule starts now, by the database's clock, and keeps that moment.
    const first = await store.read(name);
    assert.ok(Math.abs(first.now - Date.now()) < 5_000);
    assert.ok(Math.abs(first.lastTick - first.now) < 1_000);
    assert.equal(first.heldMs, 0);
    await sleep(5);
    const { lastTick, now } = await store.read(name);
    assert.equal(lastTick, first.lastTick);
    assert.ok(now > first.now);

    // One owner takes a tick, and only one that is later than the last.
    const tick = lastTick + 1;
    assert.equal(await store.claim(name, lastTick, "a"), undefined);
    const taken = await Promise.all(["a", "b", "c", "d"].map((owner) => store.claim(name, tick, owner)));
    const winner = taken.findIndex((lease) => lease !== undefined);
    assert.equal(taken.filter((lease) => lease !== undefined).length, 1);
    const [owner, other] = [["a", "b", "c", "d"][winner]!, winner === 0 ? "b" : "a"];
    const lease = taken[winner]!;
    const { heldMs } = await store.read(name);
    assert.ok(heldMs > lease - 5_000 && heldMs <= lease);

    // Only the owner renews, releases and finishes.
    assert.equal(await store.renew(name, other), false);
    await store.release(name, other);
    await store.finish(name, tick, other);
    assert.equal(await store.claim(name, tick, other), undefined);
    assert.equal(await store.renew(name, owner), true);

    // A released tick, and one whose claim ended, is another's to take.
    await store.release(name, owner);
    assert.equal(await store.claim(name, tick, other), lease);
    await run(`update openknot_schedules set expires = 1 where name = '${name}'`);
    assert.equal(await store.claim(name, tick, owner), lease);
    assert.equal(await store.renew(name, other), false);

    // A finished tick does not come again, whoever asks for it.
    await store.finish(name, tick, owner);
    assert.deepEqual(await store.read(name).then(({ lastTick, heldMs }) => ({ lastTick, heldMs })), {
      lastTick: tick,
      heldMs: 0,
    });
    assert.equal(await store.claim(name, tick, other), undefined);
    assert.equal(await store.claim(name, tick + 1, other), lease);
  } finally {
    await app.stop();
  }
}

const idle = scheduler({ schedule: { every: { days: 1 } }, requirements: {}, run: () => success() });

/** Several instances, each with a connection of its own, run each tick once. */
export async function ticksRunOnce(definitions: () => readonly object[]): Promise<void> {
  const ticks: number[] = [];
  const port = scheduler({
    schedule: { every: { milliseconds: 200 } },
    requirements: {},
    run: (_input, { trigger }) => {
      ticks.push(trigger.scheduledAt);
      return success();
    },
  });
  const name = `race:${randomUUID()}`;
  const apps = await Promise.all(
    Array.from({ length: 5 }, () => start([...definitions(), schedulerPlug({ name }, port)])),
  );
  while (ticks.length < 10) {
    await sleep(10);
  }
  await Promise.all(apps.map((app) => app.stop()));
  assert.equal(new Set(ticks).size, ticks.length, ticks.join());
}
