import { brokerHealth } from "../src/health.ts";
import { brokerQueues } from "../src/index.ts";
import { heartbeatMs, instance, memoryBroker, memoryOutbox, until } from "./fakes.ts";
import { error, failure, success } from "@openknot-ts/behavior";
import { command, listener, publisher } from "@openknot-ts/flow";
import type { ListenerTrigger } from "@openknot-ts/flow";
import { healthProbes } from "@openknot-ts/health";
import { outbox, outboxControl } from "@openknot-ts/outbox";
import { plug } from "@openknot-ts/wire";
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";

type Created = { readonly name: string };
const Refused = error("Refused");

const { queuePublisher, queueListener } = brokerQueues({ roles: ["roles.audit", "roles.email"] });

interface Run {
  readonly name: string;
  readonly messageId: string | undefined;
  readonly attempt: number | undefined;
  readonly signal: AbortSignal;
}

/** One application of a test's cluster: it publishes, and listens on the queues it is given a handler for. */
function application(
  handlers: { readonly audit?: (run: Run) => unknown; readonly email?: (run: Run) => unknown } = {},
  key?: (event: Created) => string,
) {
  const events = publisher<Created>();
  const create = command<Created & { readonly refused?: boolean }>()({
    requirements: { events },
    run: async ({ name, refused }, ctx) => {
      await ctx.events.publish({ name });
      return refused === true ? failure(Refused()) : success();
    },
  });
  const listening = (handle: (run: Run) => unknown) =>
    listener<Created>()({
      requirements: {},
      run: async ({ name }, { trigger, signal }: { trigger: ListenerTrigger; signal: AbortSignal }) => {
        await handle({ name, messageId: trigger.messageId, attempt: trigger.attempt, signal });
        return success();
      },
    });
  return {
    create,
    definitions: [
      create,
      queuePublisher({ topic: "roles", ...(key === undefined ? {} : { key }) }, events),
      ...(handlers.audit === undefined ? [] : [queueListener({ queue: "roles.audit" }, listening(handlers.audit))]),
      ...(handlers.email === undefined ? [] : [queueListener({ queue: "roles.email" }, listening(handlers.email))]),
    ],
  };
}

async function start(app: ReturnType<typeof application>, stores: Parameters<typeof instance>[1]) {
  const started = await instance(app.definitions, stores);
  return {
    ...started,
    create: (name: string, refused = false) =>
      started.app.withScope((scope) => scope.resolve(app.create)({ name, refused })),
  };
}

// Each test has a cluster and a store of its own, and waits for leases and retries most of its time: they wait together.
describe("queues", { concurrency: true }, () => {
  test("each queue of a topic runs an event once, on one instance", { timeout: 10_000 }, async () => {
    const { store } = memoryBroker();
    const { store: outbox, rows } = memoryOutbox();
    const audits: string[] = [];
    const emails: string[] = [];
    const handlers = { audit: ({ name }: Run) => audits.push(name), email: ({ name }: Run) => emails.push(name) };
    const [a, b] = [
      await start(application(handlers), { store, outbox }),
      await start(application(handlers), { store, outbox }),
    ];
    try {
      await Promise.all([a.create("one"), b.create("two"), a.create("three")]);
      await a.create("refused", true);
      await until(() => rows.length === 0);
      assert.deepEqual(audits.toSorted(), ["one", "three", "two"]);
      assert.deepEqual(emails.toSorted(), ["one", "three", "two"]);
    } finally {
      await Promise.all([a.app.stop(), b.app.stop()]);
    }
  });

  test("an instance without the listener wakes the one that has it", { timeout: 5_000 }, async () => {
    const { store } = memoryBroker();
    const { store: outbox, rows } = memoryOutbox();
    const audits: string[] = [];
    const api = await start(application(), { store, outbox });
    const worker = await start(application({ audit: ({ name }) => audits.push(name) }), { store, outbox });
    try {
      await api.create("one");
      await until(() => audits.length === 1);
      // Nobody listens on the other queue yet, so its record waits.
      await until(() => rows.length === 1);
      assert.equal(rows[0]!.name, "roles.email");
    } finally {
      await Promise.all([api.app.stop(), worker.app.stop()]);
    }
  });

  test(
    "a failing listener is tried again with the same message, holding back only its queue",
    { timeout: 10_000 },
    async () => {
      const { store } = memoryBroker();
      const { store: outbox, rows } = memoryOutbox();
      const audits: Run[] = [];
      const emails: string[] = [];
      const app = application({
        audit: (run) => {
          audits.push(run);
          if (audits.length === 1) {
            throw new Error("Audit unavailable");
          }
        },
        email: ({ name }) => emails.push(name),
      });
      const a = await start(app, { store, outbox });
      try {
        await a.create("one");
        await until(() => audits.length === 1 && emails.length === 1);
        await until(() => rows[0]?.attempts === 1);
        await until(() => rows.length === 0);
        assert.deepEqual(
          audits.map(({ name }) => name),
          ["one", "one"],
        );
        assert.equal(audits[0]!.messageId, audits[1]!.messageId);
        assert.deepEqual(
          audits.map(({ attempt }) => attempt),
          [1, 2],
        );
      } finally {
        await a.app.stop();
      }
    },
  );

  test(
    "a failing queue goes on at once when its event is discarded and its name delivered",
    { timeout: 5_000 },
    async () => {
      const { store } = memoryBroker();
      const { store: records, rows } = memoryOutbox();
      const audits: string[] = [];
      const app = application({
        audit: ({ name }) => {
          if (name === "poison") {
            throw new Error("Unusable");
          }
          audits.push(name);
        },
        email: () => undefined,
      });
      const a = await instance([...app.definitions, outboxControl], { store, outbox: records });
      const create = (name: string) => a.app.withScope((scope) => scope.resolve(app.create)({ name }));
      const control = a.app.resolve(outboxControl);
      try {
        await create("poison");
        await until(() => rows[0]?.attempts === 1);
        // Behind the failing event, and committed by an instance that does not wake this one.
        await records.save([{ id: "next", name: "roles.audit", message: { name: "next" } }]);
        const [stuck] = await control.stuck(1, "roles.audit");
        await control.discard(stuck!.id);
        const deliveredAt = performance.now();
        control.deliver("roles.audit");
        await until(() => audits.length === 1);
        assert.deepEqual(audits, ["next"]);
        assert.ok(performance.now() - deliveredAt < 1_000);
      } finally {
        await a.app.stop();
      }
    },
  );

  test("neither new events nor another instance cut the wait after a failure short", { timeout: 10_000 }, async () => {
    const { store } = memoryBroker();
    const { store: outbox, rows } = memoryOutbox();
    const failedAt: number[] = [];
    const app = application({
      audit: ({ name }) => {
        if (name === "first" && failedAt.push(performance.now()) === 1) {
          throw new Error("Audit unavailable");
        }
      },
      email: () => undefined,
    });
    const a = await start(app, { store, outbox });
    try {
      await a.create("first");
      await until(() => failedAt.length === 1);
      const b = await start(app, { store, outbox });
      try {
        for (let index = 0; index < 10; index++) {
          await (index % 2 === 0 ? a : b).create(String(index));
          await sleep(50);
        }
        await until(() => rows.length === 0);
        assert.equal(failedAt.length, 2);
        assert.ok(failedAt[1]! - failedAt[0]! >= 1_990, String(failedAt[1]! - failedAt[0]!));
      } finally {
        await b.app.stop();
      }
    } finally {
      await a.app.stop();
    }
  });

  test("events of one key keep their order while other keys go on beside them", { timeout: 10_000 }, async () => {
    const { store } = memoryBroker();
    const { store: outbox, rows } = memoryOutbox();
    const held = Promise.withResolvers<void>();
    const audits: string[] = [];
    const app = application(
      {
        audit: async ({ name }) => {
          if (name === "a:0") {
            await held.promise;
          }
          audits.push(name);
        },
        email: () => undefined,
      },
      ({ name }) => name.split(":")[0]!,
    );
    const [a, b] = [await start(app, { store, outbox }), await start(app, { store, outbox })];
    const names = ["a:0", "a:1", "b:0", "c:0", "b:1", "a:2", "c:1", "b:2"];
    const of = (key: string) => audits.filter((name) => name.startsWith(key));
    try {
      for (const [index, name] of names.entries()) {
        await (index % 2 === 0 ? a : b).create(name);
      }
      await until(() => of("b").length + of("c").length === 5);
      assert.deepEqual(of("a"), []);
      held.resolve();
      await until(() => rows.length === 0);
      for (const key of ["a", "b", "c"]) {
        assert.deepEqual(
          of(key),
          names.filter((name) => name.startsWith(key)),
        );
      }
    } finally {
      held.resolve();
      await Promise.all([a.app.stop(), b.app.stop()]);
    }
  });

  test("an event that fails ten times is set aside, until it is retried", { timeout: 5_000 }, async () => {
    const { store } = memoryBroker();
    const { store: records, rows } = memoryOutbox();
    const audits: string[] = [];
    let fixed = false;
    const app = application({
      audit: ({ name }) => {
        if (name === "poison" && !fixed) {
          throw new Error("Unusable");
        }
        audits.push(name);
      },
      email: () => undefined,
    });
    for (const name of ["poison", "next"]) {
      await records.save([{ id: name, name: "roles.audit", message: { name } }]);
    }
    rows[0]!.attempts = 9;
    const a = await instance([...app.definitions, outboxControl], { store, outbox: records });
    const control = a.app.resolve(outboxControl);
    try {
      await until(() => rows.length === 1);
      assert.deepEqual(audits, ["next"]);
      assert.equal(a.logged("error", /failed 10 times and was set aside/), 1);
      const [stuck] = await control.stuck(1, "roles.audit");
      assert.deepEqual([stuck!.id, stuck!.attempts, stuck!.setAside], ["poison", 10, true]);
      fixed = true;
      await control.retry("poison");
      await until(() => rows.length === 0);
      assert.deepEqual(audits, ["next", "poison"]);
    } finally {
      await a.app.stop();
    }
  });

  test("a listener that outlasts the lease keeps its record", { timeout: 10_000 }, async () => {
    const { store } = memoryBroker();
    const { store: outbox, rows } = memoryOutbox(400);
    const audits: string[] = [];
    const slow = {
      audit: async ({ name }: Run) => {
        audits.push(name);
        await sleep(1_500);
      },
      email: () => undefined,
    };
    const [a, b] = [
      await start(application(slow), { store, outbox }),
      await start(application(slow), { store, outbox }),
    ];
    try {
      await Promise.all([a.create("one"), b.create("two")]);
      await until(() => rows.length === 0);
      assert.deepEqual(audits.toSorted(), ["one", "two"]);
    } finally {
      await Promise.all([a.app.stop(), b.app.stop()]);
    }
  });

  test("a listener whose record another instance took over is cancelled", { timeout: 10_000 }, async () => {
    const { store } = memoryBroker();
    const { store: outbox, rows } = memoryOutbox(300);
    const cancelled = Promise.withResolvers<void>();
    let runs = 0;
    const app = application({
      audit: async ({ signal }) => {
        if (++runs === 1) {
          rows.find(({ name }) => name === "roles.audit")!.owner = "another";
          signal.addEventListener("abort", () => cancelled.resolve());
          await cancelled.promise;
          signal.throwIfAborted();
        }
      },
      email: () => undefined,
    });
    const a = await start(app, { store, outbox });
    try {
      await a.create("one");
      await cancelled.promise;
      // The other owner never finishes, so its lease ends and the record runs here again.
      await until(() => rows.length === 0);
      assert.equal(runs, 2);
    } finally {
      await a.app.stop();
    }
  });

  test("a record whose removal failed is removed later, not run again", { timeout: 10_000 }, async () => {
    const { store } = memoryBroker();
    const { store: outbox, rows, state } = memoryOutbox();
    const audits: string[] = [];
    const a = await start(application({ audit: ({ name }) => audits.push(name) }), { store, outbox });
    try {
      state.completeFails = 1;
      await a.create("one");
      await until(() => !rows.some(({ name }) => name === "roles.audit"));
      assert.deepEqual(audits, ["one"]);
      assert.equal(a.logged("error", /openknot.broker failed/), 1);
    } finally {
      await a.app.stop();
    }
  });

  test("stopping finishes the record in hand and leaves the rest to others", { timeout: 10_000 }, async () => {
    const { store } = memoryBroker();
    const { store: outbox, rows } = memoryOutbox();
    const entered = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<void>();
    const audits: string[] = [];
    const a = await start(
      application({
        audit: async ({ name }) => {
          entered.resolve();
          await finish.promise;
          audits.push(name);
        },
      }),
      { store, outbox },
    );
    await a.create("one");
    await a.create("two");
    await entered.promise;
    const stopped = a.app.stop();
    finish.resolve();
    await stopped;
    assert.deepEqual(audits, ["one"]);

    const b = await start(application({ audit: ({ name }) => audits.push(name) }), { store, outbox });
    try {
      await until(() => audits.length === 2);
      await until(() => !rows.some(({ name }) => name === "roles.audit"));
      assert.deepEqual(audits, ["one", "two"]);
    } finally {
      await b.app.stop();
    }
  });

  test(
    "a listener that outlasts the shutdown is cancelled and its record left to others",
    { timeout: 10_000 },
    async () => {
      const { store } = memoryBroker();
      const { store: outbox, rows } = memoryOutbox(300);
      const signals: AbortSignal[] = [];
      const endings = {
        cooperative: (signal: AbortSignal) => sleep(60_000, undefined, { signal }),
        endless: () => new Promise(() => undefined),
      };
      for (const [name, ending] of Object.entries(endings)) {
        const app = application({
          audit: ({ signal }) => {
            signals.push(signal);
            return ending(signal);
          },
          email: () => undefined,
        });
        const a = await start(app, { store, outbox, stopTimeoutMs: 200 });
        await a.create(name);
        await until(() => signals.length > 0);
        await assert.rejects(a.app.stop(), /shutdown failed/);
        assert.equal(signals.pop()!.aborted, true);
        // Neither renews its claim after the shutdown, and a cancelled run is no failed attempt.
        await sleep(400);
        assert.equal(await outbox.heldFor("roles.audit", "another"), 0);
        assert.equal(rows[0]!.attempts, 0);
        await outbox.discard(rows[0]!.id);
      }
    },
  );

  test("health turns down once the others take the instance for dead", { timeout: 10_000 }, async () => {
    const { store, state } = memoryBroker();
    const { store: outbox } = memoryOutbox();
    const a = await instance([...application().definitions, brokerHealth(), healthProbes], { store, outbox });
    const check = async () => (await a.app.resolve(healthProbes).health({ signal: AbortSignal.timeout(1_000) })).checks;
    try {
      assert.deepEqual(await check(), { broker: "up" });
      state.down = true;
      await sleep(heartbeatMs * 5);
      assert.deepEqual(await check(), { broker: "down" });
      state.down = false;
      await sleep(heartbeatMs * 2);
      assert.deepEqual(await check(), { broker: "up" });
    } finally {
      state.down = false;
      await a.app.stop();
    }
  });

  test("declarations refuse unknown, missing and repeated queues", async () => {
    const events = publisher<Created>();
    const audit = listener<Created>()({ requirements: {}, run: () => success() });
    assert.throws(() => brokerQueues({ roles: [] }), /at least one queue/);
    assert.throws(() => brokerQueues({ roles: ["a", "a"] }), /more than once/);
    // @ts-expect-error The topic is not declared.
    assert.throws(() => queuePublisher({ topic: "users" }, events), /not declared/);
    // @ts-expect-error The queue is not declared.
    assert.throws(() => queueListener({ queue: "roles.sms" }, audit), /not declared/);

    const { store } = memoryBroker();
    const { store: records } = memoryOutbox();
    const second = listener<Created>()({ requirements: {}, run: () => success() });
    await assert.rejects(
      instance([queueListener({ queue: "roles.audit" }, audit), queueListener({ queue: "roles.audit" }, second)], {
        store,
        outbox: records,
      }),
      /'roles.audit' is declared more than once/,
    );
    const mail = publisher<Created>();
    const taken = outbox({
      name: "roles.audit",
      plug: plug({ port: mail, bind: () => ({ connection: undefined, send: async () => undefined }) }),
    });
    await assert.rejects(
      instance([taken, queueListener({ queue: "roles.audit" }, audit)], { store, outbox: records }),
      /'roles.audit' is declared more than once/,
    );
  });
});
