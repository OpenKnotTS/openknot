import type { PublishOptions } from "../src/index.ts";
import { broadcast, command, PostCommitError, publisher, topic, unitOfWork, UnitOfWorkError } from "../src/index.ts";
import { plugPublication as resolve } from "../src/internal/publication.ts";
import { isDefect } from "../src/internal/safety.ts";
import { createUnitOfWorkExecutor } from "../src/internal/uow-runtime.ts";
import { provideFlow } from "../src/wire.ts";
import { recording as drivers } from "./fixtures/unit-of-work.ts";
import { frameOf, hook, start } from "./fixtures/uow-executor.ts";
import { error, reader, success } from "@openknot-ts/behavior";
import type { TraceSpan, Tracing } from "@openknot-ts/tracing";
import type { Decoration, Definition } from "@openknot-ts/wire";
import { composeModule, defineApplication, optional, override, plug, runApplication, unit } from "@openknot-ts/wire";
import assert from "node:assert/strict";
import { getEventListeners } from "node:events";
import { test } from "node:test";

test("publication checks both an explicit and the calling execution's aborted signals before sending", async () => {
  for (const mode of ["option", "execution"] as const) {
    const events = publisher<string>();
    const caller = new AbortController();
    const supplied = new AbortController();
    let sent = 0;
    let caught: unknown;
    const transport = unit({
      provides: events,
      lifetime: "scoped",
      factory: () => ({
        publish: async () => {
          sent++;
        },
        publishNow: async () => {
          sent++;
        },
      }),
    });
    const work = command({
      requirements: { events },
      run: async (_, ctx) => {
        if (mode === "option") {
          supplied.abort();
        } else {
          caller.abort();
        }
        try {
          await ctx.events.publishNow("message", { signal: supplied.signal });
        } catch (error) {
          caught = error;
        }
        return success();
      },
    });
    const app = await runApplication(
      defineApplication({ modules: [composeModule({ providers: { work, transport } })] }),
      { stopOn: [] },
    );
    try {
      await app.withScope((scope) => scope.resolve(work)(undefined, { signal: caller.signal }));
      assert.equal(sent, 0, mode);
      assert.equal(caught, mode === "option" ? supplied.signal.reason : caller.signal.reason, mode);
    } finally {
      await app.stop();
    }
  }
});

const Refused = error("Refused");

type Sending = {
  publish(...args: unknown[]): Promise<void>;
  publishNow(...args: unknown[]): Promise<void>;
};

/** What a plug's native publisher becomes once Flow resolves it for a Unit of Work executor. */
function resolved(...args: Parameters<typeof resolve>): Sending {
  return resolve(...args) as unknown as Sending;
}

/** A publisher's native implementation that records what it is given. */
function recording() {
  const received: { readonly message: unknown; readonly options: PublishOptions }[] = [];
  return {
    received,
    source: {
      publish: async (...args: unknown[]) => {
        received.push({ message: args[0], options: args.at(-1) as PublishOptions });
      },
    },
  };
}

test("a publication reads the signal and propagation of the execution that sends it before those of the scope that opened it", async () => {
  const uow = createUnitOfWorkExecutor();
  const events = publisher<string>();
  const { received, source } = recording();
  const scope = { signal: new AbortController().signal, propagation: { traceparent: "scope" } };
  const sending = resolved(source, uow, events, () => scope);

  await sending.publish("outside");
  await sending.publishNow("outside now");
  assert.equal(received[0]?.options.signal, scope.signal);
  assert.equal(received[0]?.options.propagation, scope.propagation);
  assert.equal(received[1]?.options.signal, scope.signal);

  const execution = {
    signal: new AbortController().signal,
    actor: undefined,
    propagation: { traceparent: "execution" },
  };
  await uow.enter(frameOf(), execution, () => sending.publish("inside"));
  assert.equal(received[2]?.options.signal, execution.signal);
  assert.equal(received[2]?.options.propagation, execution.propagation);

  const supplied = new AbortController();
  await uow.enter(frameOf(), execution, () => sending.publishNow("supplied", { signal: supplied.signal }));
  assert.equal(received[3]?.options.signal, supplied.signal, "a signal the caller supplies comes first");
  await uow.enter(frameOf(), execution, () => sending.publish("own", { propagation: { traceparent: "own" } }));
  assert.deepEqual({ ...received[4]?.options.propagation }, { traceparent: "own" });

  // Outside any execution nothing but the scope's own values are there to inherit.
  const alone = resolved(source, uow, events);
  await alone.publish("alone");
  assert.equal(received[5]?.options.signal, undefined);
  assert.equal(received[5]?.options.propagation, undefined);
});

test("a staged publication carries no signal, and a Unit of Work's propagation is the one it sends", async () => {
  const uow = createUnitOfWorkExecutor();
  const events = publisher<string>();
  const { received, source } = recording();
  const execution = {
    signal: new AbortController().signal,
    actor: undefined,
    propagation: { traceparent: "execution" },
  };
  const sending = resolved(source, uow, events, () => ({
    signal: new AbortController().signal,
    propagation: { traceparent: "scope" },
  }));
  await uow.enter(frameOf(), execution, () =>
    start(uow, async () => {
      await sending.publish("staged");
      await sending.publishNow("now");
      assert.equal(received.length, 1, "only the immediate one has been sent");
      return success();
    }),
  );
  assert.deepEqual(
    received.map(({ message }) => message),
    ["now", "staged"],
  );
  assert.equal(received[0]?.options.signal, execution.signal);
  assert.equal(received[1]?.options.signal, undefined);
  for (const { options } of received) {
    assert.equal(options.propagation, execution.propagation);
    assert.ok(Object.isFrozen(options));
  }
});

test("a publication sends frozen copies of what its caller gave it, as of the call, and is itself one frozen object", async () => {
  const uow = createUnitOfWorkExecutor();
  const events = publisher<string>();
  const { received, source } = recording();
  const sending = resolved(source, uow, events);
  assert.ok(Object.isFrozen(sending));
  assert.notEqual(sending.publish, sending.publishNow);

  const propagation = { traceparent: "given" };
  const traceAttributes = { tenant: "given" };
  await start(uow, async () => {
    await sending.publish("staged", { propagation, traceAttributes });
    propagation.traceparent = "changed";
    traceAttributes.tenant = "changed";
    return success();
  });
  const { options } = received[0]!;
  assert.deepEqual({ ...options.propagation }, { traceparent: "given" });
  assert.deepEqual({ ...options.traceAttributes }, { tenant: "given" });
  assert.notEqual(options.propagation, propagation);
  assert.notEqual(options.traceAttributes, traceAttributes);
  assert.ok(Object.isFrozen(options.propagation));
  assert.ok(Object.isFrozen(options.traceAttributes));
  assert.ok(Object.isFrozen(options));
});

test("every publication is one observation of its port, under the caller's carrier and attributes", async () => {
  const spans: TraceSpan[] = [];
  let captured: Record<string, string> | undefined = { traceparent: "captured" };
  const tracing: Tracing = {
    run: (span, work) => {
      spans.push(span);
      return work();
    },
    capture: () => captured,
    bind: (work) => work,
  };
  const uow = createUnitOfWorkExecutor(tracing);
  const events = publisher<string>();
  const messages = topic<string, string>()({});
  const { received, source } = recording();
  const given = { traceparent: "given" };
  await resolved(source, uow, events).publish("one", { propagation: given, traceAttributes: { tenant: "a" } });
  captured = undefined;
  await resolved(source, uow, messages).publishNow("key" as never, "two" as never, { propagation: given } as never);

  assert.equal(spans.length, 2);
  assert.equal(spans[0]?.name, "openknot.publish");
  assert.equal(spans[0]?.reference, events);
  assert.deepEqual({ ...spans[0]?.propagation }, given);
  assert.equal(spans[0]?.attributes?.["openknot.execution.kind"], "publish");
  assert.equal(spans[0]?.attributes?.tenant, "a");
  assert.equal(spans[1]?.reference, messages);
  assert.equal(received[0]?.options.tracing, tracing);
  assert.deepEqual({ ...received[0]?.options.propagation }, { traceparent: "captured" });
  assert.deepEqual({ ...received[1]?.options.propagation }, given, "without a captured carrier the caller's stands");
});

test("a staged publication's failure belongs to the signal its Unit of Work's follow-up runs under, which no handler's signal shares", async () => {
  const uow = createUnitOfWorkExecutor();
  const events = publisher<string>();
  const refusal = Refused("refused");
  const sending = resolved(
    {
      publish: async () => {
        throw refusal;
      },
    },
    uow,
    events,
  );
  const execution = { signal: new AbortController().signal, actor: undefined, propagation: undefined };
  let settled: AbortSignal | undefined;
  const result = await uow.enter(frameOf(), execution, () =>
    start(
      uow,
      async () => {
        await sending.publish("staged");
        return success();
      },
      { hooks: { afterCommit: hook((_event, state) => void (settled = state.signal)) } },
    ),
  );
  assert.ok(result.isError && PostCommitError.is(result.error));
  assert.equal(result.error.cause, refusal);
  assert.ok(settled);
  assert.notEqual(settled, execution.signal);
  assert.equal(isDefect(refusal, settled), true);
  assert.equal(isDefect(refusal, execution.signal), false);
});

test("a publication that fails outside any execution is a plug failure under a signal of its own, and leaves no listener on its caller's", async () => {
  const uow = createUnitOfWorkExecutor();
  const events = publisher<string>();
  const long = new AbortController();
  const refusal = Refused("refused");
  let during = -1;
  const sending = resolved(
    {
      publish: async (message: string) => {
        during = getEventListeners(long.signal, "abort").length;
        if (message === "fail") {
          throw refusal;
        }
      },
    },
    uow,
    events,
  );
  await sending.publish("ok", { signal: long.signal });
  assert.equal(during, 1);
  assert.equal(getEventListeners(long.signal, "abort").length, 0);
  await assert.rejects(sending.publish("fail", { signal: long.signal }), (error) => error === refusal);
  assert.equal(getEventListeners(long.signal, "abort").length, 0);
});

test("a publication refuses an aborted signal, its own or its execution's, before anything is sent", async () => {
  const uow = createUnitOfWorkExecutor();
  const events = publisher<string>();
  const { received, source } = recording();
  const sending = resolved(source, uow, events);
  const cancelled = new AbortController();
  cancelled.abort(new Error("cancelled"));
  await assert.rejects(
    sending.publish("a", { signal: cancelled.signal }),
    (error) => error === cancelled.signal.reason,
  );
  await uow.enter(frameOf(), { signal: cancelled.signal, actor: undefined, propagation: undefined }, () =>
    assert.rejects(sending.publish("b"), (error) => error === cancelled.signal.reason),
  );
  assert.deepEqual(received, []);
});

test("a publication factory runs after the commit with the Unit of Work's receipts, and only inside one", async () => {
  const uow = createUnitOfWorkExecutor();
  const events = publisher<string>();
  const { received, source } = recording();
  const sending = resolved(source, uow, events);
  const log: string[] = [];
  await assert.rejects(
    sending.publish((() => "x") as never),
    (error) => UnitOfWorkError.is(error) && /Unit of Work/.test(error.message),
  );
  await start(uow, async () => {
    await assert.rejects(sending.publishNow((() => "x") as never), (error) => UnitOfWorkError.is(error));
    await sending.publish((async (committed: unknown) => {
      log.push(`factory ${typeof (committed as { latest?: unknown }).latest}`);
      return "built";
    }) as never);
    await sending.publish((() => undefined) as never);
    await sending.publish("plain");
    log.push("handler ends");
    return success();
  });
  assert.deepEqual(log, ["handler ends", "factory function"]);
  assert.deepEqual(
    received.map(({ message }) => message),
    ["built", "plain"],
    "a factory that returns undefined sends nothing",
  );
});

test("a publisher a plug binds inherits its scope's signal and propagation when its caller is no execution", async () => {
  const events = publisher<string>();
  const updates = topic<string, string>()({});
  const received: PublishOptions[] = [];
  const relay = unit({
    lifetime: "scoped",
    requirements: { events },
    factory: ({ events }) => ({ send: (message: string) => events.publish(message) }),
  });
  const app = await runApplication(
    defineApplication({
      modules: [
        provideFlow([]),
        composeModule({
          providers: {
            relay,
            output: plug({
              port: events,
              bind: () => (_message, options) => {
                received.push(options);
              },
            }),
            // A native topic implementation that forwards what it is asked to publish through a publisher.
            forward: plug({
              port: updates,
              requirements: { events, relay },
              bind: ({ events, relay }) => ({
                subscribe: async () => (async function* () {})(),
                publish: async (_key, message) => {
                  await events.publish(message);
                  await events.publishNow(message);
                  await relay.send(message);
                },
              }),
            }),
          },
        }),
      ],
    }),
    { stopOn: [] },
  );
  try {
    const scope = new AbortController();
    const propagation = { traceparent: "scope" };
    await app.withScope((resolved) =>
      resolved.resolve(updates).publish("key", "message", { signal: scope.signal, propagation }),
    );
    assert.equal(received.length, 3);
    for (const options of received) {
      assert.equal(options.signal, scope.signal);
      assert.deepEqual({ ...options.propagation }, propagation);
      assert.ok(Object.isFrozen(options));
    }
  } finally {
    await app.stop();
  }
});

test("a command's ports that a binding leaves absent stay absent, whatever their kind", async () => {
  const events = publisher<string>();
  const broadcast = topic<string, string>()({});
  const lookup = reader<() => Promise<number>>();
  const seen: Record<string, unknown> = {};
  const work = command({
    requirements: { events: optional(events), broadcast: optional(broadcast), lookup: optional(lookup) },
    run: async (_, ctx) => {
      Object.assign(seen, { events: ctx.events, broadcast: ctx.broadcast, lookup: ctx.lookup });
      return success();
    },
  });
  const app = await runApplication(defineApplication({ modules: [composeModule({ providers: { work } })] }), {
    stopOn: [],
  });
  try {
    const result = await app.withScope((scope) => scope.resolve(work)());
    assert.equal(result.isError, false);
    assert.deepEqual(seen, { events: undefined, broadcast: undefined, lookup: undefined });
  } finally {
    await app.stop();
  }
});

test("a topic and a broadcast a handler requires publish like a publisher: staged until the commit, however they are bound", async () => {
  for (const bound of ["plug", "override"] as const) {
    const updates = topic<string, string>()({});
    const chat = broadcast<string>()({});
    const database = unitOfWork();
    const log: string[] = [];
    const send = command({
      unitOfWork: database,
      requirements: { updates, chat },
      run: async (_, ctx) => {
        await ctx.updates.publish("key", "topic message");
        await ctx.chat.publish("broadcast message");
        log.push("handler");
        return success();
      },
    });
    const native = (name: string) => ({
      subscribe: async () => (async function* () {})(),
      publish: async () => void log.push(`sent ${name}`),
    });
    const providers: (Definition | Decoration)[] = [send, plug({ port: database, bind: () => drivers(log) })];
    if (bound === "plug") {
      providers.push(
        plug({ port: updates, bind: () => native("topic") }),
        plug({ port: chat, bind: () => native("broadcast") }),
      );
    }
    const app = await runApplication(
      defineApplication({ modules: [composeModule({ providers: providers.map((source) => ({ source })) })] }),
      {
        overrides:
          bound === "override"
            ? [override(updates, native("topic") as never), override(chat, native("broadcast") as never)]
            : [],
        stopOn: [],
      },
    );
    try {
      const result = await app.withScope((scope) => scope.resolve(send)());
      assert.equal(result.isError, false, bound);
      assert.deepEqual(log, ["handler", "commit", "sent topic", "sent broadcast"], bound);
    } finally {
      await app.stop();
    }
  }
});
