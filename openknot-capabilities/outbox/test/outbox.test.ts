import { outboxHealth } from "../src/health.ts";
import type { OutboxRecord, OutboxStore, StuckRecord } from "../src/index.ts";
import { outbox, outboxControl, outboxStore } from "../src/index.ts";
import { error, failure, success } from "@openknot-ts/behavior";
import type { ErrorReport } from "@openknot-ts/error-reporting";
import { errorReporter } from "@openknot-ts/error-reporting/wire";
import type { BrokerSendOptions, PublishOptions, UnitOfWorkImplementation } from "@openknot-ts/flow";
import { command, defaultUnitOfWork, PostCommitError, publisher } from "@openknot-ts/flow";
import type {} from "@openknot-ts/flow/wire";
import { health, healthProbes } from "@openknot-ts/health";
import type { ConnectionWatch, Decoration, Definition } from "@openknot-ts/wire";
import { composeModule, decorate, defineApplication, plug, runApplication, unit } from "@openknot-ts/wire";
import assert from "node:assert/strict";
import { AsyncLocalStorage } from "node:async_hooks";
import { test } from "node:test";

interface Row extends OutboxRecord {
  readonly sequence: number;
  attempts: number;
  error: string | undefined;
  owner: string | undefined;
  until?: number;
}

/** How long the in-memory store's claims last. */
const lease = 60_000;

/** The one definition of a claim held by another owner, as the SQL stores have it: an owner and a lease not yet ended. */
function heldByOther(row: Row, owner: string): boolean {
  return row.owner !== undefined && row.owner !== owner && row.until !== undefined && row.until >= Date.now();
}

/** An in-memory store whose saves join the fake transaction, with a change event for exact waiting. */
function memory() {
  const rows: Row[] = [];
  const changed = new EventTarget();
  let staged: Row[] | undefined;
  let sequence = 0;
  const notify = () => changed.dispatchEvent(new Event("change"));
  const uow: UnitOfWorkImplementation = {
    async transaction(work) {
      staged = [];
      try {
        const result = await work();
        rows.push(...staged);
        return result;
      } finally {
        staged = undefined;
        notify();
      }
    },
  };
  const remove = (ids: readonly string[]) => {
    for (const id of ids) {
      const index = rows.findIndex((row) => row.id === id);
      if (index >= 0) {
        rows.splice(index, 1);
      }
    }
    notify();
  };
  const store: OutboxStore = {
    async save(records) {
      if (staged === undefined) {
        throw new Error("No transaction");
      }
      staged.push(
        ...records.map((record) => ({
          ...record,
          sequence: ++sequence,
          attempts: 0,
          error: undefined,
          owner: undefined,
        })),
      );
    },
    async claim(name, owner, limit) {
      if (rows.some((row) => row.name === name && heldByOther(row, owner))) {
        return [];
      }
      const claimed = rows
        .filter((row) => row.name === name)
        .sort((a, b) => a.sequence - b.sequence)
        .slice(0, limit);
      for (const row of claimed) {
        row.owner = owner;
        row.until = Date.now() + lease;
      }
      return claimed.map(({ id, name, message, propagation, attempts }) => ({
        id,
        name,
        message,
        propagation,
        attempts,
      }));
    },
    async renew(ids, owner) {
      const owned = rows.filter((row) => ids.includes(row.id) && row.owner === owner);
      for (const row of owned) {
        row.until = Date.now() + lease;
      }
      return owned.length === ids.length;
    },
    async heldFor(name, owner) {
      const pending = rows.filter((row) => row.name === name);
      if (pending.length === 0) {
        return undefined;
      }
      const ends = pending.filter((row) => heldByOther(row, owner)).map((row) => row.until! - Date.now() + 1);
      return Math.max(0, ...ends);
    },
    async complete(ids) {
      remove(ids);
    },
    async lanes(name) {
      return rows.some((row) => row.name === name) ? [0] : [];
    },
    async attempted(id, owner, message) {
      const row = rows.find((each) => each.id === id && each.owner === owner);
      if (row === undefined) {
        return;
      }
      row.attempts++;
      row.error = message;
      row.owner = undefined;
      notify();
    },
    async setAside() {
      throw new Error("outbox() sets nothing aside");
    },
    async release(ids, owner) {
      for (const row of rows) {
        if (ids.includes(row.id) && row.owner === owner) {
          row.owner = undefined;
        }
      }
    },
    async stuck(attempts, name): Promise<readonly StuckRecord[]> {
      return rows
        .filter((row) => row.attempts >= attempts && (name === undefined || row.name === name))
        .map(({ id, name, attempts, error }) => ({ id, name, attempts, error, setAside: false }));
    },
    async retry(id) {
      const row = rows.find((each) => each.id === id);
      if (row !== undefined) {
        row.attempts = 0;
        row.error = undefined;
      }
      return row?.name;
    },
    async discard(id) {
      remove([id]);
    },
  };
  /** Resolves once the condition holds, checked now and after every store change. */
  const until = (condition: () => boolean) =>
    new Promise<void>((resolve) => {
      const check = () => {
        if (condition()) {
          changed.removeEventListener("change", check);
          resolve();
        }
      };
      changed.addEventListener("change", check);
      check();
    });
  const seed = (
    name: string,
    message: unknown,
    claim?: { readonly owner: string; readonly until: number },
    propagation?: OutboxRecord["propagation"],
  ) =>
    rows.push({
      id: `seed-${++sequence}`,
      name,
      message,
      ...(propagation === undefined ? {} : { propagation }),
      sequence,
      attempts: 0,
      error: undefined,
      owner: claim?.owner,
      ...(claim === undefined ? {} : { until: claim.until }),
    });
  return { rows, uow, store, until, seed };
}

/** Records the waits after which the dispatcher reads its name again, for as long as the test runs. */
function watchWaits() {
  const original = globalThis.setTimeout;
  const waits: unknown[] = [];
  globalThis.setTimeout = ((handler: unknown, ...rest: unknown[]) => {
    if (typeof handler === "function" && handler.name === "deliver") {
      waits.push(rest[0]);
    }
    return (original as (...args: unknown[]) => unknown)(handler, ...rest);
  }) as typeof setTimeout;
  return {
    waits,
    stop() {
      globalThis.setTimeout = original;
    },
  };
}

/** Lets everything that waits for no timer happen: the fakes answer within microtasks. */
const settled = () => new Promise<void>((resolve) => setImmediate(resolve));

/** A broker's connection, lost and restored by the test. */
function fakeConnection() {
  const watchers = new Set<Parameters<ConnectionWatch["watch"]>[0]>();
  return {
    watchers,
    watch(handlers: Parameters<ConnectionWatch["watch"]>[0]) {
      watchers.add(handlers);
      return () => void watchers.delete(handlers);
    },
    lost: () => watchers.forEach((each) => each.lost()),
    restored: () => watchers.forEach((each) => each.restored()),
  };
}

/**
 * Watches a scenario's delivery rounds through its store: what heldFor answered about who holds the name, leaving out
 * the question how long a claim lasts, and the failures a round reported.
 * Wrap the store's other stubs first, then call this. `finished` waits for the answer that ends a round, the normal end
 * of a drain, and asserts that nothing failed and that the answer was undefined.
 */
function watchRounds(store: OutboxStore) {
  const answers: (number | undefined)[] = [];
  const failures: ErrorReport[] = [];
  const ended = Promise.withResolvers<void>();
  const heldFor = store.heldFor;
  store.heldFor = async (...args) => {
    const held = await heldFor(...args);
    if (args[1].endsWith(":lease")) {
      return held;
    }
    answers.push(held);
    if (held === undefined) {
      ended.resolve();
    }
    return held;
  };
  const reporter = unit({
    provides: errorReporter,
    factory: () => (report: ErrorReport) => void failures.push(report),
  });
  return {
    answers,
    reporter,
    async finished(label?: string) {
      await ended.promise;
      await settled();
      assert.deepEqual(
        failures.map((report) => report.error),
        [],
        label,
      );
      assert.equal(answers.at(-1), undefined, label);
    },
  };
}

interface Event {
  readonly name: string;
  readonly at?: Date | string;
  readonly count?: number;
  readonly reject?: boolean;
}

const Rejected = error("Rejected");

function scenario(
  options: {
    readonly send?: (message: Event, options: BrokerSendOptions) => void | Promise<void>;
    readonly connection?: ConnectionWatch;
    readonly batchSize?: number;
  } = {},
) {
  const state = memory();
  const sent: {
    readonly message: Event;
    readonly id: string | undefined;
    readonly propagation?: PublishOptions["propagation"];
  }[] = [];
  const events = publisher<Event>();
  const native = plug({
    port: events,
    bind: () => ({
      connection: options.connection,
      async send(message: Event, sendOptions: BrokerSendOptions) {
        await options.send?.(message, sendOptions);
        const { messageId: id, propagation } = sendOptions;
        sent.push({ message, id, ...(propagation === undefined ? {} : { propagation }) });
      },
    }),
  });
  const change = command<Event>()({
    requirements: { events },
    run: async (input, ctx) => {
      await ctx.events.publish(input);
      return input.reject === true ? failure(Rejected()) : success();
    },
  });
  const definitions: Definition[] = [
    change,
    events,
    outbox({
      name: "events",
      plug: native,
      ...(options.batchSize === undefined ? {} : { batchSize: options.batchSize }),
    }),
    unit({ provides: outboxStore, factory: () => state.store }),
    plug({ port: defaultUnitOfWork, bind: () => state.uow }),
    outboxControl,
  ];
  const start = (extra: readonly (Definition | Decoration)[] = [], probes = false) =>
    runApplication(
      defineApplication({
        modules: [
          composeModule({ providers: [...definitions, ...extra].map((source) => ({ source })) }),
          ...(probes ? [health] : []),
        ],
      }),
      { stopOn: [] },
    );
  return { ...state, sent, change, events, start };
}

test("a committed publication is stored with its change and delivered after commit as its JSON form", async () => {
  const { start, change, sent, rows, until } = scenario();
  const app = await start();
  try {
    const at = new Date("2026-11-08T10:00:00.000Z");
    assert.ok(!(await app.withScope((scope) => scope.resolve(change)({ name: "created", at }))).isError);
    await until(() => sent.length === 1 && rows.length === 0);
    assert.deepEqual(sent[0]!.message, { name: "created", at: "2026-11-08T10:00:00.000Z" });
    assert.match(sent[0]!.id ?? "", /^[0-9a-f-]{36}$/);
  } finally {
    await app.stop();
  }
});

test("a rolled-back publication is neither stored nor sent", async () => {
  const { start, change, sent, rows } = scenario();
  const app = await start();
  try {
    const result = await app.withScope((scope) => scope.resolve(change)({ name: "refused", reject: true }));
    assert.ok(result.isError && Rejected.is(result.error));
    assert.deepEqual([rows.length, sent.length], [0, 0]);
  } finally {
    await app.stop();
  }
});

test("a decorated outbox publisher stores its message in the transaction like an undecorated one", async () => {
  for (const form of ["undecorated", "spread", "new object"] as const) {
    for (const reject of [false, true]) {
      const label = `${form}, ${reject ? "rollback" : "commit"}`;
      // The send waits, so that what the commit stored can be seen before delivery removes it.
      const release = Promise.withResolvers<void>();
      const { start, change, events, sent, rows, until } = scenario({ send: () => release.promise });
      const decorated: string[] = [];
      const app = await start(
        form === "undecorated"
          ? []
          : [
              decorate(events, {
                requirements: {},
                wrap: (inner) => ({
                  ...(form === "spread" ? inner : {}),
                  publish: async (message, options) => {
                    decorated.push("publish");
                    await inner.publish(message, options);
                  },
                  publishNow: (message, options) => inner.publishNow(message, options),
                }),
              }),
            ],
      );
      try {
        const result = await app.withScope((scope) => scope.resolve(change)({ name: "created", reject }));
        assert.equal(result.isError, reject, label);
        assert.ok(!result.isError || !PostCommitError.is(result.error), label);
        assert.deepEqual(decorated, form === "undecorated" ? [] : ["publish"], label);
        assert.deepEqual(
          rows.map((row) => row.message),
          reject ? [] : [{ name: "created", reject }],
          label,
        );
        assert.equal(sent.length, 0, label);
        release.resolve();
        if (!reject) {
          await until(() => sent.length === 1 && rows.length === 0);
          assert.match(sent[0]!.id ?? "", /^[0-9a-f-]{36}$/, label);
        }
        assert.equal(sent.length, reject ? 0 : 1, label);
      } finally {
        release.resolve();
        await app.stop();
      }
    }
  }
});

test("a publication that is not a JSON value rolls its change back instead of sending another message", async () => {
  const { start, change, sent, rows } = scenario();
  const app = await start();
  try {
    for (const count of [Number.NaN, Number.POSITIVE_INFINITY]) {
      const result = await app.withScope((scope) => scope.resolve(change)({ name: "counted", count }));
      assert.ok(result.isError);
    }
    assert.deepEqual([rows.length, sent.length], [0, 0]);
  } finally {
    await app.stop();
  }
});

test("a failed send keeps its record, and the next send delivers it first", async () => {
  let down = true;
  const { start, change, sent, rows, until } = scenario({
    send: () => {
      if (down) {
        throw new Error("broker unavailable");
      }
    },
  });
  const app = await start();
  try {
    await app.withScope((scope) => scope.resolve(change)({ name: "first" }));
    await until(() => rows[0]?.attempts === 1);
    assert.equal(rows[0]!.error, "Error: broker unavailable");
    assert.equal(sent.length, 0);
    down = false;
    await app.withScope((scope) => scope.resolve(change)({ name: "second" }));
    await until(() => rows.length === 0);
    assert.deepEqual(
      sent.map((each) => each.message.name),
      ["first", "second"],
    );
  } finally {
    await app.stop();
  }
});

test("a delivery requested while a send is failing gets another round", { timeout: 5_000 }, async () => {
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let calls = 0;
  const { start, change, sent, until } = scenario({
    send: async () => {
      if (++calls === 1) {
        entered.resolve();
        await release.promise;
        throw new Error("broker unavailable");
      }
    },
  });
  const app = await start();
  try {
    await app.withScope((scope) => scope.resolve(change)({ name: "retried" }));
    await entered.promise;
    app.resolve(outboxControl).deliver("events");
    release.resolve();
    await until(() => sent.length === 1);
    assert.equal(calls, 2);
  } finally {
    await app.stop();
  }
});

test("a delivery requested while a round is failing on the store gets another round", { timeout: 5_000 }, async () => {
  const { start, sent, store, seed, until } = scenario();
  const failure = new Error("connection reset");
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const claim = store.claim;
  store.claim = async () => {
    store.claim = claim;
    entered.resolve();
    await release.promise;
    throw failure;
  };
  const reported: unknown[] = [];
  const reporter = unit({
    provides: errorReporter,
    factory: () => (report: ErrorReport) => void reported.push(report.error),
  });
  const app = await start([reporter]);
  try {
    await entered.promise;
    seed("events", { name: "committed meanwhile" });
    app.resolve(outboxControl).deliver("events");
    release.resolve();
    await until(() => sent.length === 1);
    assert.deepEqual(reported, [failure]);
  } finally {
    await app.stop();
  }
});

test("a delivery requested at any moment while a round ends gets another round", { timeout: 5_000 }, async () => {
  // The round ends a few microtasks after its last read of the store, so the request is made after each number of them.
  for (let microtasks = 0; microtasks < 12; microtasks++) {
    const { start, sent, store, seed } = scenario();
    const heldFor = store.heldFor;
    const requested = Promise.withResolvers<void>();
    const app = await start();
    try {
      await settled();
      store.heldFor = (...args) => {
        store.heldFor = heldFor;
        const answer = heldFor(...args);
        void (async () => {
          await answer;
          for (let passed = 0; passed < microtasks; passed++) {
            await undefined;
          }
          seed("events", { name: "committed at the end" });
          app.resolve(outboxControl).deliver("events");
          requested.resolve();
        })();
        return answer;
      };
      app.resolve(outboxControl).deliver("events");
      await requested.promise;
      await settled();
      assert.equal(sent.length, 1, `requested ${microtasks} microtasks after the last read`);
    } finally {
      await app.stop();
    }
  }
});

test("records a previous run left undelivered leave at startup, without new traffic", async () => {
  const { start, sent, rows, seed, until } = scenario();
  seed("events", { name: "left" });
  seed("other", { name: "foreign" });
  const app = await start();
  try {
    await until(() => sent.length === 1);
    assert.deepEqual(sent[0], { message: { name: "left" }, id: "seed-1" });
    assert.deepEqual(
      rows.map((row) => row.name),
      ["other"],
    );
  } finally {
    await app.stop();
  }
});

test("a delivery claims at most batchSize records at a time and sends each with its trace propagation", async () => {
  const { start, sent, store, seed, until } = scenario({ batchSize: 2 });
  const limits: number[] = [];
  const claim = store.claim;
  store.claim = (name, owner, limit) => {
    limits.push(limit);
    return claim(name, owner, limit);
  };
  const propagation = { traceparent: "00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01" };
  seed("events", { name: "first" }, undefined, propagation);
  seed("events", { name: "second" });
  seed("events", { name: "third" });
  const app = await start();
  try {
    await until(() => sent.length === 3);
    assert.ok(limits.length > 1 && limits.every((limit) => limit === 2));
    assert.deepEqual(
      sent.map((each) => each.message.name),
      ["first", "second", "third"],
    );
    assert.deepEqual(sent[0]!.propagation, propagation);
    assert.equal(sent[1]!.propagation, undefined);
  } finally {
    await app.stop();
  }
});

test("a record a crashed instance still holds leaves once that instance's lease ends, without new traffic", async () => {
  const { start, sent, seed, until } = scenario();
  seed("events", { name: "orphaned" }, { owner: "crashed", until: Date.now() + 100 });
  const app = await start();
  try {
    await until(() => sent.length === 1);
    assert.deepEqual(sent[0]!.message, { name: "orphaned" });
  } finally {
    await app.stop();
  }
});

test(
  "a lease expiring between claim and heldFor is claimed again at once, without a wait",
  { timeout: 1000 },
  async () => {
    const timers = watchWaits();
    const { start, sent, seed, store, rows, until } = scenario();
    seed("events", { name: "orphaned" }, { owner: "crashed", until: Date.now() + 60_000 });
    const heldFor = store.heldFor;
    let asked = 0;
    store.heldFor = async (name, owner) => {
      if (++asked === 1) {
        // The lease ends between the claim that found the name held and this question.
        rows[0]!.until = 0;
      }
      return heldFor(name, owner);
    };
    const rounds = watchRounds(store);
    const app = await start([rounds.reporter]);
    try {
      await until(() => sent.length === 1 && rows.length === 0);
      assert.deepEqual(sent[0]!.message, { name: "orphaned" });
      await rounds.finished();
      assert.deepEqual(rounds.answers, [0, undefined]);
      assert.deepEqual(timers.waits, [30_000]);
    } finally {
      timers.stop();
      await app.stop();
    }
  },
);

test("stopping during heldFor prevents a new claim when the lease expires", { timeout: 1000 }, async () => {
  const entered = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  const { start, seed, store, rows } = scenario();
  seed("events", { name: "held" }, { owner: "other", until: Date.now() + lease });
  const claim = store.claim;
  let claims = 0;
  store.claim = (...args) => {
    claims++;
    return claim(...args);
  };
  const heldFor = store.heldFor;
  store.heldFor = async (...args) => {
    entered.resolve();
    await resume.promise;
    rows[0]!.until = 0;
    return heldFor(...args);
  };
  const app = await start();
  try {
    await entered.promise;
    const stopped = app.stop();
    await settled();
    resume.resolve();
    await stopped;
    assert.equal(claims, 1);
  } finally {
    resume.resolve();
    await app.stop();
  }
});

test("an active lease does not cause immediate claim retries", { timeout: 1000 }, async () => {
  const { start, seed, store, sent } = scenario();
  seed("events", { name: "held" }, { owner: "other", until: Date.now() + 60_000 });
  const checked = Promise.withResolvers<void>();
  const claim = store.claim;
  let claims = 0;
  store.claim = (...args) => {
    claims++;
    return claim(...args);
  };
  const heldFor = store.heldFor;
  store.heldFor = async (...args) => {
    const held = await heldFor(...args);
    checked.resolve();
    return held;
  };
  const app = await start();
  try {
    await checked.promise;
    await settled();
    assert.equal(claims, 1);
    assert.equal(sent.length, 0);
  } finally {
    await app.stop();
  }
});

test(
  "a lease that changes again during the second claim is still claimed again, without a wait",
  { timeout: 2000 },
  async () => {
    for (const second of ["released", "expires"] as const) {
      const timers = watchWaits();
      const { start, sent, seed, store, rows, until } = scenario();
      seed("events", { name: "orphaned" }, { owner: "crashed", until: Date.now() + 60_000 });
      const claim = store.claim;
      let claims = 0;
      store.claim = async (name, owner, limit) => {
        const attempt = ++claims;
        if (attempt === 2) {
          // Another instance, woken by the same lease, takes the record in the gap before this claim.
          rows[0]!.owner = "other";
          rows[0]!.until = Date.now() + 100;
        }
        const records = await claim(name, owner, limit);
        if (attempt === 1) {
          rows[0]!.until = 0;
        }
        if (attempt === 2) {
          // It then stops, or dies, before this instance asks who holds the name.
          if (second === "released") {
            rows[0]!.owner = undefined;
          } else {
            rows[0]!.until = 0;
          }
        }
        return records;
      };
      const rounds = watchRounds(store);
      const app = await start([rounds.reporter]);
      try {
        await until(() => sent.length === 1 && rows.length === 0);
        assert.deepEqual(sent[0]!.message, { name: "orphaned" }, second);
        await rounds.finished(second);
        assert.deepEqual(timers.waits, [30_000], second);
      } finally {
        timers.stop();
        await app.stop();
      }
    }
  },
);

test("a lease without an owner holds nothing, and stopping returns", { timeout: 2000 }, async () => {
  const { start, sent, seed, store, rows, until } = scenario();
  seed("events", { name: "unowned" });
  rows[0]!.until = Date.now() + 60_000;
  const rounds = watchRounds(store);
  const app = await start([rounds.reporter]);
  try {
    await until(() => sent.length === 1 && rows.length === 0);
    await rounds.finished();
  } finally {
    await app.stop();
  }
});

test(
  "a name nobody holds is claimed again, a held one waits for its lease, and an empty one ends the round",
  { timeout: 2000 },
  async () => {
    const { start, seed, store, sent } = scenario();
    seed("events", { name: "pending" });
    // The first claim finds nothing although a record is pending: the store answers 0 and the next claim takes it.
    const claim = store.claim;
    let claims = 0;
    store.claim = async (...args) => (++claims === 1 ? [] : claim(...args));
    const rounds = watchRounds(store);
    const app = await start([rounds.reporter]);
    try {
      await rounds.finished();
      assert.equal(sent.length, 1);
      assert.deepEqual(rounds.answers, [0, undefined]);
      assert.equal(claims, 3);
    } finally {
      await app.stop();
    }
  },
);

test(
  "an instance whose claim another owner took over resumes once that owner's lease ends",
  { timeout: 2000 },
  async () => {
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const { start, sent, rows, seed, store, until } = scenario({
      send: async (message) => {
        if (message.name === "one") {
          entered.resolve();
          await release.promise;
        }
      },
    });
    seed("events", { name: "one" });
    seed("events", { name: "two" });
    const rounds = watchRounds(store);
    const app = await start([rounds.reporter]);
    try {
      await entered.promise;
      // The lease ended during the send and another instance took the name over, then died holding it.
      for (const row of rows) {
        row.owner = "other";
        row.until = Date.now() + 100;
      }
      release.resolve();
      await until(() => sent.length === 2 && rows.length === 0);
      assert.deepEqual(
        sent.map((each) => each.message.name),
        ["one", "two"],
      );
      await rounds.finished();
    } finally {
      await app.stop();
    }
  },
);

test("a restored connection delivers what a failed send left, and stopping stops watching", async () => {
  let down = true;
  const connection = fakeConnection();
  const { start, change, sent, rows, until } = scenario({
    connection,
    send: () => {
      if (down) {
        throw new Error("broker unavailable");
      }
    },
  });
  const app = await start();
  try {
    await app.withScope((scope) => scope.resolve(change)({ name: "waiting" }));
    await until(() => rows[0]?.attempts === 1);
    assert.equal(connection.watchers.size, 1);
    down = false;
    connection.restored();
    await until(() => sent.length === 1 && rows.length === 0);
  } finally {
    await app.stop();
  }
  assert.equal(connection.watchers.size, 0);
});

test("a claim another owner takes over during a send stops the batch before its next record", async () => {
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const { start, sent, rows, seed, until } = scenario({
    send: async (message) => {
      if (message.name === "one") {
        entered.resolve();
        await release.promise;
      }
    },
  });
  seed("events", { name: "one" });
  seed("events", { name: "two" });
  const app = await start();
  try {
    await entered.promise;
    // The lease ended during the send and another instance took the name over.
    for (const row of rows) {
      row.owner = "other";
      row.until = Date.now() + 60_000;
    }
    release.resolve();
    await until(() => sent.length === 1 && rows.length === 1);
  } finally {
    await app.stop();
  }
  assert.deepEqual(
    sent.map((each) => each.message.name),
    ["one"],
  );
  assert.deepEqual(
    rows.map((row) => [row.message, row.owner]),
    [[{ name: "two" }, "other"]],
  );
});

test("a send that fails after another owner took its record over leaves that owner's claim untouched", async () => {
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const { start, rows, seed } = scenario({
    send: async () => {
      entered.resolve();
      await release.promise;
      throw new Error("broker unavailable");
    },
  });
  seed("events", { name: "taken" });
  const app = await start();
  try {
    await entered.promise;
    rows[0]!.owner = "other";
    rows[0]!.until = Date.now() + 60_000;
    release.resolve();
  } finally {
    // Stopping waits for the failing send and what it records afterwards.
    await app.stop();
  }
  assert.deepEqual([rows[0]!.owner, rows[0]!.attempts], ["other", 0]);
});

test("deliveries do not run in the async context of the request that committed", async () => {
  const request = new AsyncLocalStorage<string>();
  const seen: (string | undefined)[] = [];
  const { start, change, sent, until } = scenario({ send: () => void seen.push(request.getStore()) });
  const app = await start();
  try {
    await request.run("request-1", () => app.withScope((scope) => scope.resolve(change)({ name: "isolated" })));
    await until(() => sent.length === 1);
    assert.deepEqual(seen, [undefined]);
  } finally {
    await app.stop();
  }
});

test("stopping waits for a send in flight and leaves the rest pending", async () => {
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const { start, sent, rows, seed } = scenario({
    connection: fakeConnection(),
    send: async () => {
      entered.resolve();
      await release.promise;
    },
  });
  seed("events", { name: "one" });
  seed("events", { name: "two" });
  const app = await start();
  await entered.promise;
  const stopped = app.stop();
  await settled();
  assert.equal(sent.length, 0);
  release.resolve();
  await stopped;
  assert.deepEqual(
    sent.map((each) => each.message.name),
    ["one"],
  );
  assert.deepEqual(
    rows.map((row) => [row.message, row.owner]),
    [[{ name: "two" }, undefined]],
  );
});

test("a name is declared once, and a publication needs a Unit of Work", async () => {
  const { start, events } = scenario();
  const duplicate = outbox({
    name: "events",
    plug: plug({
      port: publisher<Event>(),
      bind: () => ({ connection: undefined, send: async () => undefined }),
    }),
  });
  await assert.rejects(start([duplicate]), /'events' is declared more than once/);

  const app = await start();
  try {
    await assert.rejects(
      app.withScope((scope) => scope.resolve(events).publish({ name: "outside" })),
      /require a Unit of Work/,
    );
  } finally {
    await app.stop();
  }
});

test("an outbox takes only a broker's plug", async () => {
  const { start } = scenario();
  const ordinary = plug({ port: publisher<Event>(), bind: () => async () => undefined });
  // @ts-expect-error its bind() returns a function, which says nothing about whether a message was taken.
  const refused = outbox({ name: "ordinary", plug: ordinary });
  await assert.rejects(start([refused]), /'ordinary' requires a plug whose bind\(\) returns a broker/);
});

test("failed sends are repeated after 2 seconds, doubling up to 60, until one succeeds", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let down = true;
  let sends = 0;
  const { start, seed, sent } = scenario({
    send: () => {
      sends++;
      if (down) {
        throw new Error("broker unavailable");
      }
    },
  });
  seed("events", { name: "first" });
  const app = await start();
  try {
    await settled();
    let expected = 1;
    for (const wait of [2_000, 4_000, 8_000, 16_000, 32_000, 60_000, 60_000]) {
      t.mock.timers.tick(wait - 1);
      await settled();
      assert.equal(sends, expected, `before ${wait}`);
      t.mock.timers.tick(1);
      await settled();
      assert.equal(sends, ++expected, `after ${wait}`);
    }
    down = false;
    t.mock.timers.tick(60_000);
    await settled();
    assert.equal(sent.length, 1);

    // A success starts the waits over.
    down = true;
    seed("events", { name: "second" });
    app.resolve(outboxControl).deliver("events");
    await settled();
    down = false;
    t.mock.timers.tick(2_000);
    await settled();
    assert.deepEqual(
      sent.map((each) => each.message.name),
      ["first", "second"],
    );
  } finally {
    await app.stop();
  }
});

test("a round that fails on the store is repeated without new traffic", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { start, seed, sent, store } = scenario();
  const claim = store.claim;
  store.claim = async () => {
    store.claim = claim;
    throw new Error("store unavailable");
  };
  seed("events", { name: "left" });
  const reporter = unit({ provides: errorReporter, factory: () => () => undefined });
  const app = await start([reporter]);
  try {
    await settled();
    assert.equal(sent.length, 0);
    t.mock.timers.tick(2_000);
    await settled();
    assert.equal(sent.length, 1);
  } finally {
    await app.stop();
  }
});

test("an idle instance delivers within 30 seconds what another one left, and a stopped one reads no more", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { start, seed, sent, store } = scenario();
  let claims = 0;
  const claim = store.claim;
  store.claim = (...args) => {
    claims++;
    return claim(...args);
  };
  const app = await start();
  try {
    await settled();
    seed("events", { name: "orphaned" }, { owner: "crashed", until: 0 });
    t.mock.timers.tick(30_000);
    await settled();
    assert.equal(sent.length, 1);
  } finally {
    await app.stop();
  }
  const before = claims;
  t.mock.timers.tick(120_000);
  await settled();
  assert.equal(claims, before);
});

test(
  "a send the broker does not answer while its claim lasts is given up and repeated",
  { timeout: 5_000 },
  async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const signals: (AbortSignal | undefined)[] = [];
    const { start, seed, sent, rows } = scenario({
      send: (_message, { signal }) => {
        signals.push(signal);
        return signals.length === 1 ? new Promise<void>(() => undefined) : undefined;
      },
    });
    seed("events", { name: "first" });
    seed("events", { name: "second" });
    const app = await start();
    try {
      await settled();
      assert.deepEqual([signals.length, signals[0]!.aborted], [1, false]);
      // A claim lasts through the millisecond it ends in.
      t.mock.timers.tick(lease + 1);
      await settled();
      assert.equal(signals[0]!.aborted, true);
      assert.deepEqual(
        rows.map((row) => [row.attempts, row.owner]),
        [
          [1, undefined],
          [0, undefined],
        ],
      );
      t.mock.timers.tick(2_000);
      await settled();
      assert.deepEqual(
        sent.map((each) => [each.message.name, each.id]),
        [
          ["first", "seed-1"],
          ["second", "seed-2"],
        ],
      );
    } finally {
      await app.stop();
    }
  },
);

test("a delivery renews only the record it sends next, before it removes the one it sent", async () => {
  const { start, seed, store, rows, until } = scenario();
  const calls: string[] = [];
  const { renew, complete } = store;
  store.renew = (ids, owner) => {
    calls.push(`renew ${ids.join()}`);
    return renew(ids, owner);
  };
  store.complete = (ids) => {
    calls.push(`complete ${ids.join()}`);
    return complete(ids);
  };
  for (const name of ["one", "two", "three"]) {
    seed("events", { name });
  }
  const app = await start();
  try {
    await until(() => rows.length === 0);
    assert.deepEqual(calls, ["renew seed-2", "complete seed-1", "renew seed-3", "complete seed-2", "complete seed-3"]);
  } finally {
    await app.stop();
  }
});

test("stopping does not wait for a message whose connection is lost", { timeout: 5_000 }, async () => {
  for (const when of ["before", "during"] as const) {
    const connection = fakeConnection();
    const entered = Promise.withResolvers<void>();
    const { start, seed, sent, rows } = scenario({
      connection,
      send: () => {
        entered.resolve();
        return new Promise<void>(() => undefined);
      },
    });
    seed("events", { name: "unanswered" });
    const app = await start();
    await entered.promise;
    if (when === "before") {
      connection.lost();
    }
    const stopped = app.stop();
    if (when === "during") {
      await settled();
      connection.lost();
    }
    await stopped;
    assert.equal(sent.length, 0, when);
    // It is stored for the next start, and nobody holds it.
    assert.deepEqual(
      rows.map((row) => [row.id, row.owner]),
      [["seed-1", undefined]],
      when,
    );
    assert.equal(connection.watchers.size, 0, when);
  }
});

test("health reports down while a record is stuck", async () => {
  let down = true;
  const { start, change, rows, until } = scenario({
    send: () => {
      if (down) {
        throw new Error("broker unavailable");
      }
    },
  });
  // A check scoped to another outbox name in the same store is not held down by this one's record.
  const app = await start(
    [outboxHealth({ attempts: 1 }), outboxHealth({ name: "other", outbox: "other", attempts: 1 })],
    true,
  );
  try {
    const probes = app.resolve(healthProbes);
    const signal = new AbortController().signal;
    assert.deepEqual((await probes.health({ signal })).checks, { outbox: "up", other: "up" });
    await app.withScope((scope) => scope.resolve(change)({ name: "held" }));
    await until(() => rows[0]?.attempts === 1);
    assert.deepEqual((await probes.health({ signal })).checks, { outbox: "down", other: "up" });
    down = false;
    app.resolve(outboxControl).deliver("events");
    await until(() => rows.length === 0);
    assert.deepEqual((await probes.health({ signal })).checks, { outbox: "up", other: "up" });
  } finally {
    await app.stop();
  }
});

test("stuck records are reported, discarded or delivered again on request", async () => {
  let down = true;
  const { start, change, sent, rows, until } = scenario({
    send: () => {
      if (down) {
        throw new Error("broker unavailable");
      }
    },
  });
  const app = await start();
  try {
    const control = app.resolve(outboxControl);
    await app.withScope((scope) => scope.resolve(change)({ name: "poison" }));
    await until(() => rows[0]?.attempts === 1);
    const [stuck] = await control.stuck(1);
    assert.deepEqual([stuck!.name, stuck!.attempts], ["events", 1]);
    await control.discard(stuck!.id);
    assert.equal(rows.length, 0);

    await app.withScope((scope) => scope.resolve(change)({ name: "later" }));
    await until(() => rows[0]?.attempts === 1);
    down = false;
    control.deliver("events");
    await until(() => rows.length === 0);

    down = true;
    await app.withScope((scope) => scope.resolve(change)({ name: "retried" }));
    await until(() => rows[0]?.attempts === 1);
    down = false;
    await control.retry(rows[0]!.id);
    await until(() => rows.length === 0);
    assert.deepEqual(
      sent.map((each) => each.message.name),
      ["later", "retried"],
    );
  } finally {
    await app.stop();
  }
});

test("a delivery round that fails is reported once, with the outbox's name", { timeout: 5_000 }, async () => {
  const { start, store, seed } = scenario();
  const failure = new Error("store unavailable");
  store.claim = async () => {
    throw failure;
  };
  seed("events", { name: "left" });
  const reported = Promise.withResolvers<ErrorReport>();
  const reporter = unit({ provides: errorReporter, factory: () => (report: ErrorReport) => reported.resolve(report) });
  const app = await start([reporter]);
  try {
    const report = await reported.promise;
    assert.deepEqual(
      [report.error, report.source, report.expected, report.attributes],
      [failure, "openknot.outbox", false, { "openknot.outbox.name": "events" }],
    );
  } finally {
    await app.stop();
  }
});

test("a unit forwarding an outbox publisher stores inside the transaction", async () => {
  for (const reject of [false, true]) {
    const release = Promise.withResolvers<void>();
    const { start, events, rows, sent, until } = scenario({ send: () => release.promise });
    const alias = publisher<Event>();
    const forward = unit({
      provides: alias,
      lifetime: "scoped",
      requirements: { events },
      factory: ({ events }) => events,
    });
    const send = command({
      requirements: { alias },
      run: async (_, ctx) => {
        await ctx.alias.publish({ name: "forwarded" });
        return reject ? failure(Rejected()) : success();
      },
    });
    const app = await start([forward, send]);
    try {
      const result = await app.withScope((scope) => scope.resolve(send)());
      assert.equal(result.isError, reject);
      assert.deepEqual(
        rows.map((row) => row.message),
        reject ? [] : [{ name: "forwarded" }],
      );
      release.resolve();
      if (!reject) {
        await until(() => sent.length === 1);
      }
    } finally {
      release.resolve();
      await app.stop();
    }
  }
});
