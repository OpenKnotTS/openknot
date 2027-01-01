import { schedulerPlug } from "../src/index.ts";
import { instance, memorySchedules, until } from "./fakes.ts";
import { error, failure, success } from "@openknot-ts/behavior";
import { InputUnavailableError, scheduler } from "@openknot-ts/flow";
import assert from "node:assert/strict";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";

const Refused = error("Refused");
const name = "job";
const timeout = 10_000;

interface Tick {
  readonly at: number;
  readonly signal: AbortSignal;
}

/** The plug of a scheduler that hands its ticks to the test. */
function job(every: number, handle: (tick: Tick) => unknown) {
  return schedulerPlug(
    { name },
    scheduler({
      schedule: { every: { milliseconds: every } },
      requirements: {},
      run: async (_input, { trigger, signal }) => {
        const result = await handle({ at: trigger.scheduledAt, signal });
        return result === "refused" ? failure(Refused()) : success();
      },
    }),
  );
}

/** A schedule whose last tick is long ago, so its latest one is due at once; the next is a day away. */
const daily = 86_400_000;
const overdue = { lastTick: 0, owner: "", expires: 0 };
const latestDaily = () => Date.now() - (Date.now() % daily);

test("each tick runs once, on one of the instances", { timeout }, async () => {
  const { store } = memorySchedules();
  const ticks: number[] = [];
  const instances = await Promise.all(
    Array.from({ length: 4 }, () => instance([job(100, ({ at }) => ticks.push(at))], store)),
  );
  await until(() => ticks.length >= 8);
  await Promise.all(instances.map(({ app }) => app.stop()));
  assert.equal(new Set(ticks).size, ticks.length, ticks.join());
  assert.ok(ticks.every((tick) => tick % 100 === 0));
  assert.deepEqual(
    instances.flatMap(({ failures }) => failures),
    [],
  );
});

test("a new schedule waits for its next tick, and one that was missed runs once", { timeout }, async () => {
  const { store, rows } = memorySchedules();
  const ticks: number[] = [];
  const definitions = [job(daily, ({ at }) => ticks.push(at))];
  const first = await instance(definitions, store);
  await sleep(50);
  await first.app.stop();
  assert.deepEqual(ticks, []);

  rows.set(name, { ...overdue });
  const second = await instance(definitions, store);
  await until(() => rows.get(name)!.lastTick !== 0);
  await sleep(50);
  await second.app.stop();
  assert.deepEqual(ticks, [latestDaily()]);
});

test("a tick that outlasts its claim and the interval still runs alone", { timeout }, async () => {
  const { store } = memorySchedules(60);
  const ticks: number[] = [];
  let running = 0;
  let most = 0;
  const slow = job(50, async ({ at }) => {
    ticks.push(at);
    most = Math.max(most, ++running);
    await sleep(220);
    running--;
  });
  const instances = [await instance([slow], store), await instance([slow], store)];
  await until(() => ticks.length === 4);
  await Promise.all(instances.map(({ app }) => app.stop()));
  assert.equal(most, 1);
  // The ticks that passed meanwhile are not made up for: the latest one runs.
  assert.ok(ticks.every((tick, index) => index === 0 || tick - ticks[index - 1]! >= 200));
});

test("a tick that fails is over, and the next one comes", { timeout }, async () => {
  const { store } = memorySchedules();
  const ticks: number[] = [];
  const outcomes = [
    () => "refused",
    () => Promise.reject(new Error("Broken")),
    () => Promise.reject(InputUnavailableError()),
    () => undefined,
  ];
  const failing = job(80, ({ at }) => outcomes[ticks.push(at) - 1]?.());
  const { app } = await instance([failing], store);
  await until(() => ticks.length >= outcomes.length);
  await app.stop();
  assert.equal(new Set(ticks).size, ticks.length);
});

test("the tick of an instance that died runs on another once its claim ends", { timeout }, async () => {
  const { store, rows } = memorySchedules();
  const ended = Date.now() + 150;
  rows.set(name, { lastTick: 0, owner: "dead", expires: ended });
  const ran: number[] = [];
  const { app } = await instance([job(daily, () => ran.push(Date.now()))], store);
  await until(() => ran.length === 1);
  await app.stop();
  assert.ok(ran[0]! >= ended);
  assert.equal(rows.get(name)!.lastTick, latestDaily());
});

test("a tick whose schedule another instance took over is cancelled", { timeout }, async () => {
  const { store, rows } = memorySchedules(60);
  rows.set(name, { ...overdue });
  const cancelled = Promise.withResolvers<unknown>();
  const { app } = await instance(
    [
      job(daily, async ({ signal }) => {
        rows.set(name, { lastTick: 0, owner: "other", expires: Date.now() + 60_000 });
        await until(() => signal.aborted);
        cancelled.resolve(signal.reason);
        throw signal.reason;
      }),
    ],
    store,
  );
  assert.match(String(await cancelled.promise), /took over the schedule 'job'/);
  await app.stop();
  // What the other instance holds is left as it is.
  assert.equal(rows.get(name)!.owner, "other");
  assert.equal(rows.get(name)!.lastTick, 0);
  assert.ok(rows.get(name)!.expires > Date.now());
});

test("a tick that ran does not run again when the database was away as it ended", { timeout }, async () => {
  const { store, rows, down } = memorySchedules(10_000);
  rows.set(name, { ...overdue });
  const ticks: number[] = [];
  const { app, failures } = await instance(
    [
      job(daily, ({ at }) => {
        ticks.push(at);
        down.add("finish");
      }),
    ],
    store,
  );
  await until(() => failures.length === 1);
  assert.equal(failures[0]!.source, "openknot.scheduler");
  assert.deepEqual(failures[0]!.attributes, { "openknot.scheduler.name": name });
  down.clear();
  await until(() => rows.get(name)!.lastTick !== 0);
  await app.stop();
  assert.deepEqual(ticks, [latestDaily()]);
  assert.equal(failures.length, 1);
});

test("a stop waits for the tick in hand", { timeout }, async () => {
  const { store, rows } = memorySchedules();
  rows.set(name, { ...overdue });
  const entered = Promise.withResolvers<void>();
  const { app } = await instance(
    [
      job(daily, async ({ signal }) => {
        entered.resolve();
        await sleep(100);
        assert.equal(signal.aborted, false);
      }),
    ],
    store,
  );
  await entered.promise;
  await app.stop();
  assert.equal(rows.get(name)!.lastTick, latestDaily());
  assert.equal(rows.get(name)!.expires, 0);
});

test("a stop past its limit cancels the tick, and another instance runs it", { timeout }, async () => {
  const { store, rows } = memorySchedules(60_000);
  rows.set(name, { ...overdue });
  const entered = Promise.withResolvers<void>();
  const first = await instance(
    [
      job(daily, async ({ signal }) => {
        entered.resolve();
        await sleep(60_000, undefined, { signal });
      }),
    ],
    store,
    100,
  );
  await entered.promise;
  await first.app.stop().catch(() => undefined);
  assert.equal(rows.get(name)!.lastTick, 0);

  const ticks: number[] = [];
  const second = await instance([job(daily, ({ at }) => ticks.push(at))], store);
  await until(() => ticks.length === 1);
  await second.app.stop();
  assert.deepEqual(ticks, [latestDaily()]);
});

test("a scheduler needs a name of its own", { timeout }, async () => {
  const { store } = memorySchedules();
  const port = scheduler({ schedule: { every: { days: 1 } }, requirements: {}, run: () => success() });
  assert.throws(() => schedulerPlug({ name: " " }, port), /requires a name/);
  const twice = [job(daily, () => undefined), job(daily, () => undefined)];
  await assert.rejects(instance(twice, store), (error) => /declared more than once/.test(inspect(error)));
});

function inspect(error: unknown): string {
  return error instanceof Error ? `${error.message} ${inspect(error.cause)}` : String(error);
}
