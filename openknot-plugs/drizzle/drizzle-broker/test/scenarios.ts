import { application, heartbeatMs } from "./cluster.ts";
import { storageOf } from "./databases.ts";
import { inboxApplication } from "./inbox-application.ts";
import { success } from "@openknot-ts/behavior";
import { command, defaultUnitOfWork, publisher } from "@openknot-ts/flow";
import type {} from "@openknot-ts/flow/wire";
import { inbox } from "@openknot-ts/inbox";
import { brokerQueues, brokerStore } from "@openknot-ts/knot-broker";
import { logging } from "@openknot-ts/logging/wire";
import { outboxStore } from "@openknot-ts/outbox";
import type { Definition } from "@openknot-ts/wire";
import { composeModule, defineApplication, plug, runApplication, unit } from "@openknot-ts/wire";
import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { once } from "node:events";
import { setTimeout as sleep } from "node:timers/promises";

async function until(condition: () => boolean | Promise<boolean>): Promise<void> {
  while (!(await condition())) {
    await sleep(20);
  }
}

/** Starts a worker process and collects what it reports. */
async function worker(url: string, mode?: "stuck") {
  const child = fork(new URL("./worker.ts", import.meta.url), mode === undefined ? [url] : [url, mode], {
    execArgv: [],
  });
  const audited: string[] = [];
  const messageIds: (string | undefined)[] = [];
  const runs: { readonly name: string; readonly at: number }[] = [];
  const received: string[] = [];
  const ready = Promise.withResolvers<void>();
  child.on(
    "message",
    (event: { ready?: true; audited?: string; messageId?: string; at?: number; received?: string }) => {
      if (event.audited !== undefined) {
        runs.push({ name: event.audited, at: event.at! });
        audited.push(event.audited);
        messageIds.push(event.messageId);
      } else if (event.received === undefined) {
        ready.resolve();
      } else {
        received.push(event.received);
      }
    },
  );
  const exited = once(child, "exit");
  await Promise.race([
    ready.promise,
    exited.then(([code]) => Promise.reject(new Error(`The worker exited with ${String(code)}`))),
  ]);
  return {
    audited,
    messageIds,
    runs,
    received,
    async stop() {
      if (child.connected) {
        child.send("stop");
      }
      await exited;
    },
    async kill() {
      child.kill("SIGKILL");
      await exited;
    },
  };
}

/** A commit reaches the topic's subscribers in every process and runs the queue's listener in one of them. */
export async function sharedDelivery(url: string): Promise<void> {
  const { create, start } = application(storageOf(url));
  const publisher = await start();
  const workers = await Promise.all([worker(url), worker(url)]);
  try {
    const names = ["one", "two", "three"];
    for (const name of names) {
      assert.equal((await publisher.withScope((scope) => scope.resolve(create)(name))).isError, false);
    }
    await until(() => workers.every(({ received }) => received.length === 3));
    await until(() => workers.flatMap(({ audited }) => audited).length >= 3);
    await sleep(heartbeatMs);
    for (const { received } of workers) {
      assert.deepEqual(received, names);
    }
    assert.deepEqual(workers.flatMap(({ audited }) => audited).toSorted(), names.toSorted());
  } finally {
    await Promise.all(workers.map((each) => each.stop()));
    await publisher.stop();
  }
}

/** Events of one key run once and in order across the processes, whichever runs each. */
export async function keyedDelivery(url: string): Promise<void> {
  const { create, start } = application(storageOf(url));
  const publisher = await start();
  const workers = await Promise.all([worker(url), worker(url)]);
  try {
    const keys = ["a", "b", "c", "d", "e"];
    const names = Array.from({ length: 30 }, (_, index) => `${keys[index % keys.length]}:${index}`);
    for (const name of names) {
      assert.equal((await publisher.withScope((scope) => scope.resolve(create)(name))).isError, false);
    }
    await until(() => workers.flatMap(({ runs }) => runs).length >= names.length);
    await sleep(heartbeatMs);
    const ran = workers
      .flatMap(({ runs }) => runs)
      .sort((a, b) => a.at - b.at)
      .map(({ name }) => name);
    for (const key of keys) {
      const of = (all: readonly string[]) => all.filter((name) => name.startsWith(key));
      assert.deepEqual(of(ran), of(names));
    }
  } finally {
    await Promise.all(workers.map((each) => each.stop()));
    await publisher.stop();
  }
}

/** A killed process: the others drop it, and its record runs on one of them with the same message id. */
export async function killedInstance(url: string): Promise<void> {
  const { create, start } = application(storageOf(url));
  const publisher = await start();
  const members = async () => (await publisher.resolve(brokerStore).members()).length;
  const stuck = await worker(url, "stuck");
  try {
    await publisher.withScope((scope) => scope.resolve(create)("one"));
    await until(() => stuck.audited.length === 1);
    const survivor = await worker(url);
    try {
      assert.equal(await members(), 3);
      await stuck.kill();
      await until(() => survivor.audited.length > 0);
      assert.deepEqual(survivor.messageIds, stuck.messageIds);
      await until(async () => (await members()) === 2);
    } finally {
      await survivor.stop();
    }
  } finally {
    await stuck.kill();
    await publisher.stop();
  }
}

/** A process that dies around its commit: another one gets the event again, and its work is done exactly once. */
export async function handledOnce(url: string): Promise<void> {
  for (const [moment, repeated] of [
    ["before the commit", ["one"]],
    ["after the commit", []],
  ] as const) {
    const counted: string[] = [];
    const { create, start } = inboxApplication(storageOf(url), { count: (name) => void counted.push(name) });
    const publisher = await start();
    try {
      const child = fork(new URL("./inbox-worker.ts", import.meta.url), [url, moment], { execArgv: [] });
      const exited = once(child, "exit");
      await Promise.race([once(child, "message"), exited]);
      assert.equal((await publisher.withScope((scope) => scope.resolve(create)("one"))).isError, false);
      assert.deepEqual(await exited, [null, "SIGKILL"], moment);

      const store = publisher.resolve(outboxStore);
      assert.deepEqual(await store.lanes("roles.audit"), [0], "The event is still there.");
      const worked: string[] = [];
      const survivor = await inboxApplication(storageOf(url), {
        audit: { working: (name) => void worked.push(name) },
      }).start();
      try {
        await until(async () => (await store.lanes("roles.audit")).length === 0);
        await until(async () => (await store.lanes("audits.count")).length === 0);
        assert.deepEqual(worked, repeated, moment);
        assert.deepEqual(counted, ["one"], moment);
      } finally {
        await survivor.stop();
      }
    } finally {
      await publisher.stop();
    }
  }
}

/** Listeners that hold their transactions at the same time lock out neither each other nor the queue's own reads. */
export async function heldTransactions(url: string): Promise<void> {
  const { transaction, definitions } = storageOf(url);
  const { queuePublisher, queueListener } = brokerQueues({ work: ["work.slow"] });
  const events = publisher<string>();
  const handled: string[] = [];
  const logged: unknown[] = [];
  const create = command<string>()({
    requirements: { events },
    run: async (name, ctx) => {
      await ctx.events.publish(name);
      return success();
    },
  });
  const work = command<string>()({
    run: async (name) => {
      await sleep(10);
      handled.push(name);
      return success();
    },
  });
  const providers: Definition[] = [
    ...definitions,
    create,
    plug({ port: defaultUnitOfWork, requirements: { transaction }, bind: ({ transaction }) => transaction as never }),
    queuePublisher({ topic: "work", key: (name) => name }, events),
    queueListener({ queue: "work.slow" }, inbox({ name: "slow", handler: work })),
    unit({ provides: logging, factory: () => ({ write: (record) => void logged.push(record) }) }),
  ];
  const app = await runApplication(
    defineApplication({ modules: [composeModule({ providers: providers.map((source) => ({ source })) })] }),
    { stopOn: [], env: { BROKER_HOST: "127.0.0.1", LOG_LEVEL: "warn" } },
  );
  const names = Array.from({ length: 30 }, (_, index) => `event-${String(index).padStart(2, "0")}`);
  try {
    const created = await Promise.all(names.map((name) => app.withScope((scope) => scope.resolve(create)(name))));
    assert.ok(created.every(({ isError }) => !isError));
    await until(async () => (await app.resolve(outboxStore).lanes("work.slow")).length === 0);
  } finally {
    await app.stop();
  }
  assert.deepEqual(handled.toSorted(), names);
  assert.deepEqual(logged, []);
}
