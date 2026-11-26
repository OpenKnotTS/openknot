import type { Publisher, PublishOptions, UowActive } from "../src/index.ts";
import {
  broadcast,
  command,
  guard,
  hook as flowHook,
  PostCommitError,
  publisher,
  topic,
  unitOfWork,
  UnitOfWorkError,
} from "../src/index.ts";
import { createExecutionEnvironment } from "../src/internal/execution-runtime.ts";
import { consumerPublication, plugPublication as resolve } from "../src/internal/publication.ts";
import { isDefect } from "../src/internal/safety.ts";
import { createUnitOfWorkExecutor } from "../src/internal/uow-runtime.ts";
import { provideFlow, transactional } from "../src/wire.ts";
import { consumerOf } from "./fixtures/port-consumers.ts";
import { recording as drivers } from "./fixtures/unit-of-work.ts";
import { frameOf, hook, start } from "./fixtures/uow-executor.ts";
import { error, failure, reader, success } from "@openknot-ts/behavior";
import type { TraceSpan, Tracing } from "@openknot-ts/tracing";
import { trace } from "@openknot-ts/tracing/wire";
import type { Application, Decoration, Definition, ValueOverride } from "@openknot-ts/wire";
import {
  composeModule,
  decorate,
  defineApplication,
  optional,
  override,
  plug,
  runApplication,
  unit,
} from "@openknot-ts/wire";
import assert from "node:assert/strict";
import { getEventListeners } from "node:events";
import { describe, test } from "node:test";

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

type PublisherForm = "undecorated" | "spread" | "new object";

const forms: readonly PublisherForm[] = ["undecorated", "spread", "new object"];
const decorations = ["spread", "new object"] as const;

type Inner = {
  publish(message: string, options?: PublishOptions): Promise<void>;
  publishNow(message: string, options?: PublishOptions): Promise<void>;
};

/** A decorator of a publisher in either of the two shapes it may have: it spreads what it wraps, or it is a new object. */
function decorating(
  events: Publisher<string>,
  form: Exclude<PublisherForm, "undecorated">,
  members: (inner: Inner) => Partial<Inner> = () => ({}),
) {
  return decorate(events, {
    requirements: {},
    wrap: (inner) => ({
      ...(form === "spread" ? inner : {}),
      publish: (message, options) => inner.publish(message, options),
      publishNow: (message, options) => inner.publishNow(message, options),
      ...members(inner),
    }),
  });
}

/** What the publish spans of a run are, and the override that records them. */
function observed() {
  const spans: TraceSpan[] = [];
  const tracing: Tracing = {
    run: (span, work) => {
      if (span.name === "openknot.publish") {
        spans.push(span);
      }
      return work();
    },
    capture: () => undefined,
    bind: (work) => work,
  };
  return { spans, overrides: [override(trace, tracing)] };
}

/** Runs `body` against an application of these providers, and stops it. */
async function within<R>(
  providers: readonly (Definition | Decoration)[],
  body: (app: Application) => Promise<R>,
  overrides: readonly ValueOverride[] = [],
): Promise<R> {
  const app = await runApplication(
    defineApplication({ modules: [composeModule({ providers: providers.map((source) => ({ source })) })] }),
    { stopOn: [], overrides },
  );
  try {
    return await body(app);
  } finally {
    await app.stop();
  }
}

/** A publisher's native implementation that logs what it sends, in the shape its plug binds. */
function sending(log: string[], name = "sent") {
  return { publish: async (message: string) => void log.push(`${name} ${message}`) };
}

interface Scenario {
  readonly form: PublisherForm;
  readonly transactionalSend: boolean;
  readonly commit: boolean;
  readonly consumer: "handler" | "hook" | "guard" | "unit";
  readonly immediate?: boolean;
  /** `plain` is a message, `built` a factory that returns one, `nothing` a factory that returns undefined. */
  readonly message?: "plain" | "built" | "nothing";
}

/** One publisher a plug binds, decorated in a form, published through by one consumer, with the order of all it did. */
async function publisherScenario({
  form,
  transactionalSend,
  commit,
  consumer,
  immediate = false,
  message = "plain",
}: Scenario) {
  const log: string[] = [];
  const { spans, overrides } = observed();
  const events = publisher<string>();
  const announce = async (port: Inner) => {
    const given =
      message === "plain"
        ? "m"
        : (context: { latest: unknown }) => {
            log.push(`factory ${typeof context.latest}`);
            return message === "built" ? "m" : undefined;
          };
    await (immediate ? port.publishNow(given as never) : port.publish(given as never));
    log.push("called");
  };
  const before = flowHook<UowActive>()({
    requirements: { events },
    run: async (_, ctx) => {
      await announce(ctx.events);
      return commit ? success() : failure(Refused());
    },
  });
  const database = unitOfWork({ hooks: { beforeCommit: consumer === "hook" ? [before] : [] } });
  const access = guard({
    requirements: { events },
    run: async (_, ctx) => {
      await announce(ctx.events);
      return success();
    },
  });
  const relay = unit({
    lifetime: "scoped",
    requirements: { events },
    factory:
      ({ events }) =>
      () =>
        announce(events),
  });
  const send = command({
    unitOfWork: database,
    requirements: { events, access, relay },
    run: async (_, ctx) => {
      if (consumer === "handler") {
        await announce(ctx.events);
      }
      if (consumer === "guard") {
        await ctx.access();
      }
      if (consumer === "unit") {
        await ctx.relay();
      }
      return consumer === "hook" || commit ? success() : failure(Refused());
    },
  });
  const native = sending(log).publish;
  const providers: (Definition | Decoration)[] = [
    send,
    access,
    relay,
    plug({ port: database, bind: () => drivers(log) }),
    plug({ port: events, bind: () => (transactionalSend ? transactional(native) : native) }),
  ];
  if (form !== "undecorated") {
    providers.push(
      decorating(events, form, (inner) => ({
        publish: async (message, options) => {
          log.push("decorator");
          await inner.publish(message, options);
        },
        publishNow: async (message, options) => {
          log.push("decorator");
          await inner.publishNow(message, options);
        },
      })),
    );
  }
  await within(providers, (app) => app.withScope((scope) => scope.resolve(send)()), overrides);
  return { log, spans };
}

/** What a scenario logs: the decorator at the call, then the order its commit and its sends follow. */
function expectedLog(
  { form, transactionalSend, commit, immediate = false, message = "plain" }: Scenario,
  { delivery = commit ? ["sent m"] : [] }: { readonly delivery?: readonly string[] } = {},
): string[] {
  const decorator = form === "undecorated" ? [] : ["decorator"];
  const factory = message === "plain" || !commit ? [] : ["factory function"];
  const sent = message === "nothing" ? [] : delivery;
  if (immediate) {
    return [...decorator, ...sent, "called", commit ? "commit" : "rollback"];
  }
  if (!commit) {
    return [...decorator, "called", "rollback"];
  }
  return transactionalSend
    ? [...decorator, "called", ...factory, ...sent, "commit"]
    : [...decorator, "called", "commit", ...factory, ...sent];
}

test("a plug declares its port before a consumer sees the value, whatever the value", () => {
  const events = publisher<string>();
  const other = publisher<string>();
  const uow = createUnitOfWorkExecutor();
  const environment = createExecutionEnvironment(uow);
  const { source } = recording();
  const bound = resolve(source, uow, events);
  assert.equal(uow.plugged.has(events), true);
  assert.equal(uow.plugged.has(other), false);
  const shapes = [bound, { ...bound, publish: bound.publish }, { publish: bound.publish }];
  for (const shape of shapes) {
    assert.notEqual(consumerPublication(shape, environment, events), shape);
  }
  assert.notEqual(consumerPublication(source, environment, other), source);
});

test("a plug's publisher stages the same for every consumer and every decoration: at the call, once, in one order", async () => {
  for (const consumer of ["handler", "hook", "guard", "unit"] as const) {
    for (const transactionalSend of [false, true]) {
      for (const commit of [false, true]) {
        for (const form of forms) {
          const scenario = { form, transactionalSend, commit, consumer };
          const { log, spans } = await publisherScenario(scenario);
          const label = JSON.stringify(scenario);
          assert.deepEqual(log, expectedLog(scenario), label);
          assert.equal(spans.length, commit ? 1 : 0, label);
        }
      }
    }
  }
});

test("publishNow sends at once and survives a rollback, for every decoration", async () => {
  for (const form of forms) {
    for (const transactionalSend of [false, true]) {
      for (const commit of [false, true]) {
        const scenario = { form, transactionalSend, commit, consumer: "handler", immediate: true } as const;
        const { log, spans } = await publisherScenario(scenario);
        const label = JSON.stringify(scenario);
        assert.deepEqual(log, expectedLog(scenario, { delivery: ["sent m"] }), label);
        assert.equal(spans.length, 1, label);
      }
    }
  }
});

test("a message factory runs once after the commit with its receipts, and one that returns undefined sends nothing", async () => {
  for (const form of forms) {
    for (const transactionalSend of [false, true]) {
      for (const commit of [false, true]) {
        for (const message of ["built", "nothing"] as const) {
          const scenario = { form, transactionalSend, commit, consumer: "handler", message } as const;
          const { log, spans } = await publisherScenario(scenario);
          const label = JSON.stringify(scenario);
          assert.deepEqual(log, expectedLog(scenario), label);
          assert.equal(spans.length, commit && message === "built" ? 1 : 0, label);
        }
      }
    }
  }
});

test("options a caller supplies and a decorator adds reach the span and the plug", async () => {
  for (const form of forms) {
    for (const immediate of [false, true]) {
      const events = publisher<string>();
      const database = unitOfWork();
      const caller = new AbortController();
      const added = new AbortController();
      const received: PublishOptions[] = [];
      const { spans, overrides } = observed();
      const work = command({
        unitOfWork: database,
        requirements: { events },
        run: async (_, ctx) => {
          const options = { signal: caller.signal, traceAttributes: { caller: "yes" }, propagation: { caller: "yes" } };
          await (immediate ? ctx.events.publishNow("m", options) : ctx.events.publish("m", options));
          return success();
        },
      });
      const providers: (Definition | Decoration)[] = [
        work,
        plug({ port: database, bind: () => drivers([]) }),
        plug({ port: events, bind: () => (_message, options) => void received.push(options) }),
      ];
      if (form !== "undecorated") {
        const add = (options: PublishOptions = {}): PublishOptions => ({
          signal: added.signal,
          traceAttributes: { ...options.traceAttributes, decorator: "yes" },
          propagation: { ...options.propagation, decorator: "yes" },
        });
        providers.push(
          decorating(events, form, (inner) => ({
            publish: (message, options) => inner.publish(message, add(options)),
            publishNow: (message, options) => inner.publishNow(message, add(options)),
          })),
        );
      }
      await within(providers, (app) => app.withScope((scope) => scope.resolve(work)()), overrides);
      const label = `${form}, ${immediate}`;
      const given = form === "undecorated" ? { caller: "yes" } : { caller: "yes", decorator: "yes" };
      assert.equal(received.length, 1, label);
      assert.equal(spans.length, 1, label);
      assert.deepEqual({ ...received[0]?.propagation }, given, label);
      assert.deepEqual({ ...received[0]?.traceAttributes }, given, label);
      assert.deepEqual({ ...spans[0]?.propagation }, given, label);
      assert.deepEqual({ ...spans[0]?.attributes }, { ...spans[0]?.attributes, ...given }, label);
      // A staged send carries no signal; an immediate one carries the one its last caller supplied.
      assert.equal(
        received[0]?.signal,
        immediate ? (form === "undecorated" ? caller.signal : added.signal) : undefined,
        label,
      );
    }
  }
});

test("a decorator that calls its publisher twice sends twice, each observed once", async () => {
  for (const form of decorations) {
    const events = publisher<string>();
    const database = unitOfWork();
    const log: string[] = [];
    const { spans, overrides } = observed();
    const work = command({
      unitOfWork: database,
      requirements: { events },
      run: async (_, ctx) => {
        await ctx.events.publish((() => (log.push("factory"), "m")) as never);
        return success();
      },
    });
    await within(
      [
        work,
        plug({ port: database, bind: () => drivers(log) }),
        plug({ port: events, bind: () => sending(log).publish }),
        decorating(events, form, (inner) => ({
          publish: async (message, options) => {
            await inner.publish(message, options);
            await inner.publish(message, options);
          },
        })),
      ],
      (app) => app.withScope((scope) => scope.resolve(work)()),
      overrides,
    );
    assert.deepEqual(log, ["commit", "factory", "sent m", "factory", "sent m"], form);
    assert.equal(spans.length, 2, form);
  }
});

test("a decorator that throws fails its handler and rolls back, and one that sends itself does so at the call", async () => {
  for (const form of decorations) {
    for (const behaviour of ["throws", "sends itself"] as const) {
      for (const commit of [false, true]) {
        const events = publisher<string>();
        const database = unitOfWork();
        const log: string[] = [];
        const work = command({
          unitOfWork: database,
          requirements: { events },
          run: async (_, ctx) => {
            await ctx.events.publish("m");
            log.push("called");
            return commit ? success() : failure(Refused());
          },
        });
        const result = await within(
          [
            work,
            plug({ port: database, bind: () => drivers(log) }),
            plug({ port: events, bind: () => sending(log).publish }),
            decorating(events, form, () => ({
              publish: async () => {
                log.push("decorator");
                if (behaviour === "throws") {
                  throw new Error("refused");
                }
                log.push("self send");
              },
            })),
          ],
          (app) => app.withScope((scope) => scope.resolve(work)()),
        );
        const label = `${form}, ${behaviour}, ${commit}`;
        assert.equal(result.isError, behaviour === "throws" || !commit, label);
        assert.deepEqual(
          log,
          behaviour === "throws"
            ? ["decorator", "rollback"]
            : ["decorator", "self send", "called", commit ? "commit" : "rollback"],
          label,
        );
      }
    }
  }
});

test("a decorator stages what it publishes through its inner port or another publishing port, and only that", async () => {
  for (const form of decorations) {
    for (const via of ["inner", "another", "both"] as const) {
      for (const commit of [false, true]) {
        const events = publisher<string>();
        const another = publisher<string>();
        const database = unitOfWork();
        const log: string[] = [];
        const work = command({
          unitOfWork: database,
          requirements: { events },
          run: async (_, ctx) => {
            await ctx.events.publish("m");
            log.push("called");
            return commit ? success() : failure(Refused());
          },
        });
        const decorator = decorate(events, {
          requirements: { another },
          wrap: (inner, { another }) => ({
            ...(form === "spread" ? inner : {}),
            publish: async () => {
              log.push("decorator");
              if (via !== "another") {
                await inner.publish("inner");
              }
              if (via !== "inner") {
                await another.publish("another");
              }
            },
            publishNow: (message, options) => inner.publishNow(message, options),
          }),
        });
        await within(
          [
            work,
            plug({ port: database, bind: () => drivers(log) }),
            plug({ port: events, bind: () => sending(log, "events").publish }),
            plug({ port: another, bind: () => sending(log, "another").publish }),
            decorator,
          ],
          (app) => app.withScope((scope) => scope.resolve(work)()),
        );
        const sent = [...(via === "another" ? [] : ["events inner"]), ...(via === "inner" ? [] : ["another another"])];
        assert.deepEqual(
          log,
          ["decorator", "called", ...(commit ? ["commit", ...sent] : ["rollback"])],
          `${form}, ${via}, ${commit}`,
        );
      }
    }
  }
});

test("a decorated topic and broadcast stage like a publisher, each observed once", async () => {
  for (const form of decorations) {
    for (const commit of [false, true]) {
      const updates = topic<string, string>()({});
      const chat = broadcast<string>()({});
      const database = unitOfWork();
      const log: string[] = [];
      const { spans, overrides } = observed();
      const work = command({
        unitOfWork: database,
        requirements: { updates, chat },
        run: async (_, ctx) => {
          await ctx.updates.publish("key", "m");
          await ctx.chat.publish("m");
          log.push("handler");
          return commit ? success() : failure(Refused());
        },
      });
      const native = (name: string) => ({
        subscribe: async () => (async function* () {})(),
        publish: async () => void log.push(name),
      });
      await within(
        [
          work,
          plug({ port: database, bind: () => drivers(log) }),
          plug({ port: updates, bind: () => native("topic") }),
          plug({ port: chat, bind: () => native("broadcast") }),
          decorate(updates, {
            requirements: {},
            wrap: (inner) => ({
              ...(form === "spread" ? inner : {}),
              subscribe: (request) => inner.subscribe(request),
              publish: async (key, message, options) => {
                log.push("decorate topic");
                await inner.publish(key, message, options);
              },
              publishNow: (key, message, options) => inner.publishNow(key, message, options),
            }),
          }),
          decorate(chat, {
            requirements: {},
            wrap: (inner) => ({
              ...(form === "spread" ? inner : {}),
              subscribe: (request) => inner.subscribe(request),
              publish: async (message, options) => {
                log.push("decorate broadcast");
                await inner.publish(message, options);
              },
              publishNow: (message, options) => inner.publishNow(message, options),
            }),
          }),
        ],
        (app) => app.withScope((scope) => scope.resolve(work)()),
        overrides,
      );
      const label = `${form}, ${commit}`;
      assert.deepEqual(
        log,
        commit
          ? ["decorate topic", "decorate broadcast", "handler", "commit", "topic", "broadcast"]
          : ["decorate topic", "decorate broadcast", "handler", "rollback"],
        label,
      );
      assert.equal(spans.length, commit ? 2 : 0, label);
    }
  }
});

test("an override over a plug-bound publisher is still staged by its consumer, beside one whose plug sends once", async () => {
  for (const commit of [false, true]) {
    const bound = publisher<string>();
    const overridden = publisher<string>();
    const database = unitOfWork();
    const log: string[] = [];
    const work = command({
      unitOfWork: database,
      requirements: { bound, overridden },
      run: async (_, ctx) => {
        await ctx.bound.publish("a");
        await ctx.overridden.publish("b");
        log.push("handler");
        return commit ? success() : failure(Refused());
      },
    });
    const native = {
      publish: async (message: string) => void log.push(`override ${message}`),
      publishNow: async (message: string) => void log.push(`override now ${message}`),
    };
    await within(
      [
        work,
        plug({ port: database, bind: () => drivers(log) }),
        plug({ port: bound, bind: () => sending(log, "plug").publish }),
        plug({ port: overridden, bind: () => sending(log, "overridden plug").publish }),
      ],
      (app) => app.withScope((scope) => scope.resolve(work)()),
      [override(overridden, native)],
    );
    assert.deepEqual(
      log,
      commit ? ["handler", "commit", "plug a", "override b"] : ["handler", "rollback"],
      `${commit}`,
    );
  }
});

test("applications keep plug declarations independent of overrides", async () => {
  const events = publisher<string>();
  const database = unitOfWork();
  const logs = [[], [], []] as string[][];
  const work = command({
    unitOfWork: database,
    requirements: { events },
    run: async (_, ctx) => {
      await ctx.events.publish("m");
      return success();
    },
  });
  const apps = await Promise.all(
    logs.map((log, index) => {
      const sources: (Definition | Decoration)[] = [
        work,
        plug({ port: database, bind: () => drivers(log) }),
        plug({ port: events, bind: () => sending(log, "plug").publish }),
      ];
      if (index === 1) {
        sources.push(
          decorating(events, "new object", (inner) => ({
            publish: async (message, options) => {
              log.push("decorator");
              await inner.publish(message, options);
            },
          })),
        );
      }
      const native = {
        publish: async () => void log.push("override"),
        publishNow: async () => void log.push("override"),
      };
      return runApplication(
        defineApplication({ modules: [composeModule({ providers: sources.map((source) => ({ source })) })] }),
        { stopOn: [], overrides: index === 2 ? [override(events, native)] : [] },
      );
    }),
  );
  try {
    await Promise.all(apps.map((app) => app.withScope((scope) => scope.resolve(work)())));
    assert.deepEqual(logs, [
      ["commit", "plug m"],
      ["decorator", "commit", "plug m"],
      ["commit", "override"],
    ]);
  } finally {
    await Promise.all(apps.map((app) => app.stop()));
  }
});

test("concurrent scopes keep committed and rolled back publications separate, for every decoration", async () => {
  for (const form of forms) {
    const events = publisher<string>();
    const database = unitOfWork();
    const sent: string[] = [];
    let ready = 0;
    let release!: () => void;
    const both = new Promise<void>((resolve) => {
      release = resolve;
    });
    const work = command<boolean>()({
      unitOfWork: database,
      requirements: { events },
      run: async (commit, ctx) => {
        await ctx.events.publish(commit ? "commit" : "rollback");
        if (++ready === 2) {
          release();
        }
        await both;
        return commit ? success() : failure(Refused());
      },
    });
    await within(
      [
        work,
        plug({ port: database, bind: () => drivers([]) }),
        plug({ port: events, bind: () => (message: string) => void sent.push(message) }),
        ...(form === "undecorated" ? [] : [decorating(events, form)]),
      ],
      (app) => Promise.all([true, false].map((commit) => app.withScope((scope) => scope.resolve(work)(commit)))),
    );
    assert.deepEqual(sent, ["commit"], form);
  }
});

test("a forwarded publication retains staging and immediate delivery", async () => {
  for (const form of ["alias", "spread"] as const) {
    for (const immediate of [false, true]) {
      for (const commit of [false, true]) {
        const uow = createUnitOfWorkExecutor();
        const original = publisher<string>();
        const alias = publisher<string>();
        const log: string[] = [];
        const bound = resolved(sending(log), uow, original);
        const forwarded = form === "alias" ? bound : { ...bound, publish: bound.publish };
        const value = consumerPublication(forwarded, createExecutionEnvironment(uow), alias);
        await start(
          uow,
          async () => {
            await (immediate ? value.publishNow("m") : value.publish("m"));
            log.push("called");
            return commit ? success() : failure(Refused());
          },
          { implementation: drivers(log) },
        );
        assert.deepEqual(
          log,
          immediate
            ? ["sent m", "called", commit ? "commit" : "rollback"]
            : commit
              ? ["called", "commit", "sent m"]
              : ["called", "rollback"],
          `${form} ${immediate} ${commit}`,
        );
      }
    }
  }
});

test("a managed publisher admits cancellation before invoking its decorator", async () => {
  for (const method of ["publish", "publishNow"] as const) {
    for (const mode of ["option", "execution"] as const) {
      const uow = createUnitOfWorkExecutor();
      const events = publisher<string>();
      resolve(recording().source, uow, events);
      let calls = 0;
      const source: Sending = {
        publish: async () => {
          calls++;
        },
        publishNow: async () => {
          calls++;
        },
      };
      const value = consumerPublication(source, createExecutionEnvironment(uow), events);
      const cancelled = new AbortController();
      cancelled.abort(new Error("cancelled"));
      await uow.enter(
        frameOf(),
        {
          signal: mode === "execution" ? cancelled.signal : new AbortController().signal,
          actor: undefined,
          propagation: undefined,
        },
        async () => {
          await assert.rejects(
            value[method]("m", mode === "option" ? { signal: cancelled.signal } : {}),
            (error) => error === cancelled.signal.reason,
          );
        },
      );
      assert.equal(calls, 0);
    }
  }
});

test("a managed consumer boundary is frozen and preserves the receiver", async () => {
  const uow = createUnitOfWorkExecutor();
  const events = publisher<string>();
  resolve(recording().source, uow, events);
  const source = {
    count: 0,
    async publish() {
      this.count++;
    },
    async publishNow() {
      this.count++;
    },
  };
  const value = consumerPublication(source, createExecutionEnvironment(uow), events);
  assert.ok(Object.isFrozen(value));
  await value.publish();
  await value.publishNow();
  assert.equal(source.count, 2);
});

test("unit forwarded publishers match the plug port across transactions and delivery modes", async () => {
  for (const transactionalSend of [false, true]) {
    for (const immediate of [false, true]) {
      for (const commit of [false, true]) {
        const runs: { log: string[]; spans: number }[] = [];
        for (const form of ["direct", "alias", "spread", "decorator"] as const) {
          const events = publisher<string>();
          const forwarded = publisher<string>();
          const database = unitOfWork();
          const log: string[] = [];
          const observation = observed();
          const output = form === "direct" ? events : forwarded;
          const work = command({
            unitOfWork: database,
            requirements: { output },
            run: async (_, ctx) => {
              await (immediate ? ctx.output.publishNow("m") : ctx.output.publish("m"));
              log.push("called");
              return commit ? success() : failure(Refused());
            },
          });
          const native = sending(log).publish;
          const sources: (Definition | Decoration)[] = [
            work,
            plug({ port: database, bind: () => drivers(log) }),
            plug({ port: events, bind: () => (transactionalSend ? transactional(native) : native) }),
          ];
          if (form !== "direct") {
            sources.push(
              unit({
                provides: forwarded,
                lifetime: "scoped",
                requirements: { events },
                factory: ({ events }) =>
                  form === "spread"
                    ? { ...events, publish: (message, options) => events.publish(message, options) }
                    : events,
              }),
            );
          }
          if (form === "decorator") {
            sources.push(decorate(forwarded, { requirements: { events }, wrap: (_inner, { events }) => events }));
          }
          await within(sources, (app) => app.withScope((scope) => scope.resolve(work)()), observation.overrides);
          runs.push({ log, spans: observation.spans.length });
        }
        for (const run of runs.slice(1)) {
          assert.deepEqual(run, runs[0], `${transactionalSend} ${immediate} ${commit}`);
        }
      }
    }
  }
});

test("cancelled consumers admit publisher calls before decorators and plugs", async () => {
  for (const consumer of ["handler", "hook", "guard"] as const) {
    for (const form of forms) {
      for (const callsInner of [false, true]) {
        for (const method of ["publish", "publishNow"] as const) {
          for (const mode of ["execution", "option"] as const) {
            const label = `${consumer} ${form} ${callsInner} ${method} ${mode}`;
            const events = publisher<string>();
            const execution = new AbortController();
            const supplied = new AbortController();
            const reason = new Error(label);
            const calls: string[] = [];
            let caught: unknown;
            const send = async (port: Inner) => {
              (mode === "execution" ? execution : supplied).abort(reason);
              const pending = port[method]("m", { signal: supplied.signal });
              assert.ok(pending instanceof Promise, label);
              try {
                await pending;
              } catch (error) {
                caught = error;
              }
              return success();
            };
            const task = flowHook()({ requirements: { events }, run: async (_, ctx) => send(ctx.events) });
            const access = guard({ requirements: { events }, run: async (_, ctx) => send(ctx.events) });
            const work = command({
              requirements: { events, access },
              run: async (_, ctx) => {
                if (consumer === "handler") {
                  return send(ctx.events);
                }
                await ctx.access();
                return success();
              },
            });
            const sources: (Definition | Decoration)[] = [
              task,
              access,
              work,
              plug({ port: events, bind: () => async () => void calls.push("plug") }),
            ];
            if (form !== "undecorated") {
              sources.push(
                decorating(events, form, (inner) => ({
                  publish: async (message, options) => {
                    calls.push("decorator");
                    if (callsInner) {
                      await inner.publish(message, options);
                    }
                  },
                  publishNow: async (message, options) => {
                    calls.push("decorator");
                    if (callsInner) {
                      await inner.publishNow(message, options);
                    }
                  },
                })),
              );
            }
            await within(sources, (app) =>
              app.withScope((scope) =>
                consumer === "hook"
                  ? scope.resolve(task)(undefined, { signal: execution.signal, actor: undefined })
                  : scope.resolve(work)(undefined, { signal: execution.signal }),
              ),
            );
            assert.equal(caught, reason, label);
            assert.deepEqual(calls, [], label);
          }
        }
      }
    }
  }
});

test("supplied publication cancellation precedes execution cancellation", async () => {
  const uow = createUnitOfWorkExecutor();
  const events = publisher<string>();
  resolve(recording().source, uow, events);
  const value = consumerPublication(
    { publish: async (..._args: unknown[]) => undefined, publishNow: async (..._args: unknown[]) => undefined },
    createExecutionEnvironment(uow),
    events,
  );
  const supplied = new AbortController(),
    execution = new AbortController();
  supplied.abort(new Error("supplied"));
  execution.abort(new Error("execution"));
  await uow.enter(frameOf(), { signal: execution.signal, actor: undefined, propagation: undefined }, () =>
    assert.rejects(value.publish("m", { signal: supplied.signal }), (error) => error === supplied.signal.reason),
  );
});

test("decorated topics and broadcasts admit cancellation before publishing", async () => {
  for (const form of decorations) {
    for (const method of ["publish", "publishNow"] as const) {
      for (const mode of ["execution", "option"] as const) {
        const topicPort = topic<string, string>()({});
        const broadcastPort = broadcast<string>()({});
        const execution = new AbortController(),
          supplied = new AbortController();
        const reason = new Error("cancelled");
        const calls: string[] = [];
        const caught: unknown[] = [];
        const work = command({
          requirements: { topicPort, broadcastPort },
          run: async (_, ctx) => {
            assert.equal(typeof ctx.topicPort.subscribe, "function");
            assert.equal(typeof ctx.broadcastPort.subscribe, "function");
            (mode === "execution" ? execution : supplied).abort(reason);
            for (const call of [
              () => ctx.topicPort[method]("key", "m", { signal: supplied.signal }),
              () => ctx.broadcastPort[method]("m", { signal: supplied.signal }),
            ]) {
              const pending = call();
              assert.ok(pending instanceof Promise);
              try {
                await pending;
              } catch (error) {
                caught.push(error);
              }
            }
            return success();
          },
        });
        const native = {
          subscribe: async () => (async function* () {})(),
          publish: async () => void calls.push("plug"),
        };
        await within(
          [
            work,
            plug({ port: topicPort, bind: () => native }),
            plug({ port: broadcastPort, bind: () => native }),
            decorate(topicPort, {
              requirements: {},
              wrap: (inner) => ({
                ...(form === "spread" ? inner : {}),
                subscribe: (request) => inner.subscribe(request),
                publish: async (...args) => {
                  calls.push("topic");
                  await inner.publish(...args);
                },
                publishNow: async (...args) => {
                  calls.push("topic");
                  await inner.publishNow(...args);
                },
              }),
            }),
            decorate(broadcastPort, {
              requirements: {},
              wrap: (inner) => ({
                ...(form === "spread" ? inner : {}),
                subscribe: (request) => inner.subscribe(request),
                publish: async (...args) => {
                  calls.push("broadcast");
                  await inner.publish(...args);
                },
                publishNow: async (...args) => {
                  calls.push("broadcast");
                  await inner.publishNow(...args);
                },
              }),
            }),
          ],
          (app) => app.withScope((scope) => scope.resolve(work)(undefined, { signal: execution.signal })),
        );
        assert.deepEqual(caught, [reason, reason], `${form} ${method} ${mode}`);
        assert.deepEqual(calls, []);
      }
    }
  }
});

test("a class decorator retains its receiver through a managed consumer boundary", async () => {
  class Decorator {
    count = 0;
    async publish() {
      this.count++;
    }
    async publishNow() {
      this.count++;
    }
  }
  const uow = createUnitOfWorkExecutor();
  const events = publisher<string>();
  resolve(recording().source, uow, events);
  const source = new Decorator();
  const value = consumerPublication(source, createExecutionEnvironment(uow), events);
  await value.publish();
  await value.publishNow();
  assert.equal(source.count, 2);
});

test("managed subscriptions retain the decorated receiver and inherited methods", async () => {
  for (const port of [topic<string, string>()({}), broadcast<string>()({})]) {
    for (const form of ["spread", "stateful spread", "new object", "prototype", "proxy", "class"] as const) {
      const uow = createUnitOfWorkExecutor();
      const calls: object[] = [];
      class Port {
        count = 0;
        async publish() {}
        async publishNow() {}
        subscribe() {
          calls.push(this);
          this.count++;
        }
      }
      const base = new Port();
      const methods = { publish: base.publish, publishNow: base.publishNow, subscribe: base.subscribe, count: 0 };
      const source =
        form === "class"
          ? base
          : form === "prototype"
            ? (Object.create(methods) as typeof methods)
            : form === "proxy"
              ? new Proxy(methods, { get: (target, key, receiver) => Reflect.get(target, key, receiver) })
              : form === "new object"
                ? { publish: methods.publish, publishNow: methods.publishNow, subscribe: methods.subscribe, count: 0 }
                : { ...methods };
      uow.plugged.add(port);
      const value = consumerPublication(source, createExecutionEnvironment(uow), port);
      value.subscribe();
      assert.equal(source.count, 1, form);
      assert.equal(calls[0], source, form);
    }
  }
});

test("decorated subscriptions preserve their receiver for every consumer", async () => {
  for (const kind of ["topic", "broadcast"] as const) {
    for (const form of ["spread", "stateful", "object", "prototype", "proxy", "class"] as const) {
      for (const consumer of ["command", "hook", "guard"] as const) {
        const port = kind === "topic" ? topic<string, string>()({}) : broadcast<string>()({});
        const log: string[] = [];
        let decorated: object | undefined;
        const receivers: object[] = [];
        type Port = {
          count: number;
          subscribe: (...args: never[]) => Promise<AsyncIterable<unknown>>;
          publish: (...args: never[]) => Promise<void>;
          publishNow: (...args: never[]) => Promise<void>;
        };
        const use = consumerOf(
          port,
          consumer,
          async (value: never) => {
            const target = value as Port;
            const stream = await target.subscribe(...([{}] as never[]));
            for await (const item of stream) {
              assert.equal(item, "item");
            }
            const args = (kind === "topic" ? ["key", "message"] : ["message"]) as never[];
            await target.publish(...args);
            await target.publishNow(...args);
            return success();
          },
          log,
        );
        const native = {
          subscribe: async () =>
            (async function* () {
              yield "item";
            })(),
          publish: async () => void log.push("sent"),
        };
        const wrap = (inner: Port): Port => {
          class Decorator {
            count = 0;
            async subscribe(...args: never[]) {
              receivers.push(this);
              this.count++;
              return inner.subscribe(...args);
            }
            async publish(...args: never[]) {
              return inner.publish(...args);
            }
            async publishNow(...args: never[]) {
              return inner.publishNow(...args);
            }
          }
          const instance = new Decorator();
          const methods = {
            count: 0,
            subscribe: instance.subscribe,
            publish: instance.publish,
            publishNow: instance.publishNow,
          };
          const result =
            form === "class"
              ? instance
              : form === "prototype"
                ? (Object.create(inner, {
                    count: { value: 0, writable: true },
                    subscribe: { value: instance.subscribe },
                  }) as Port)
                : form === "proxy"
                  ? new Proxy(methods, { get: (target, key, receiver) => Reflect.get(target, key, receiver) })
                  : form === "object"
                    ? methods
                    : form === "stateful"
                      ? { ...inner, count: 0, subscribe: methods.subscribe }
                      : { ...inner, ...methods };
          decorated = result;
          return result;
        };
        const app = await runApplication(
          defineApplication({
            modules: [
              composeModule({
                providers: [
                  ...use.definitions,
                  (plug as unknown as (binding: { port: object; bind: () => typeof native }) => Definition)({
                    port,
                    bind: () => native,
                  }),
                  decorate(port as never, { requirements: {}, wrap: wrap as never }),
                ].map((source) => ({ source })),
              }),
              ...use.modules,
            ],
          }),
          { stopOn: [] },
        );
        try {
          const outcome = await app.withScope((scope) => use.invoke(app, scope, new AbortController().signal));
          assert.equal(outcome.isError, false, `${kind} ${form} ${consumer}`);
          assert.deepEqual(
            receivers.map((receiver) => receiver === decorated),
            [true],
          );
          assert.equal((decorated as Port).count, 1);
          assert.deepEqual(
            log.filter((entry) => entry === "sent"),
            ["sent", "sent"],
          );
        } finally {
          await app.stop();
        }
      }
    }
  }
});

describe("known defects", () => {
  test("a decorator of a publisher a unit provides runs at delivery, and publishNow reaches its publish", async () => {
    const log: string[] = [];
    const events = publisher<string>();
    const database = unitOfWork();
    const native = unit({
      provides: events,
      lifetime: "scoped",
      factory: () => ({
        publish: async (message: string) => void log.push(`native publish ${message}`),
        publishNow: async (message: string) => void log.push(`native publishNow ${message}`),
      }),
    });
    const send = command({
      unitOfWork: database,
      requirements: { events },
      run: async (_, ctx) => {
        await ctx.events.publish("staged");
        await ctx.events.publishNow("now");
        log.push("handler");
        return success();
      },
    });
    const definitions: (Definition | Decoration)[] = [
      send,
      native,
      plug({ port: database, bind: () => drivers(log) }),
      decorate(events, {
        requirements: {},
        wrap: (inner) => ({
          publish: async (message, options) => (
            log.push(`decorator publish ${message}`),
            inner.publish(message, options)
          ),
          publishNow: async (message, options) => (
            log.push(`decorator publishNow ${message}`),
            inner.publishNow(message, options)
          ),
        }),
      }),
    ];
    const app = await runApplication(
      defineApplication({ modules: [composeModule({ providers: definitions.map((source) => ({ source })) })] }),
      { stopOn: [] },
    );
    try {
      const result = await app.withScope((scope) => scope.resolve(send)());
      assert.equal(result.isError, false);
      // The decorator is a new object, so what Flow stages is the call to it: it runs after the commit, and
      // publishNow reaches its publish, never its publishNow.
      assert.deepEqual(log, [
        "decorator publish now",
        "native publish now",
        "handler",
        "commit",
        "decorator publish staged",
        "native publish staged",
      ]);
    } finally {
      await app.stop();
    }
  });

  test("a publisher an override or a unit provides is not staged when a plain unit publishes through it", async () => {
    const log: string[] = [];
    const events = publisher<string>();
    const database = unitOfWork();
    const relay = unit({
      lifetime: "scoped",
      requirements: { events },
      factory: ({ events }) => ({ send: (message: string) => events.publish(message) }),
    });
    const send = command({
      unitOfWork: database,
      requirements: { relay },
      run: async (_, ctx) => {
        await ctx.relay.send("m");
        log.push("handler");
        return success();
      },
    });
    const native = { publish: async (message: string) => void log.push(`sent ${message}`) };
    const cases = [
      ["plug", plug({ port: events, bind: () => native.publish })],
      ["override", undefined],
      [
        "unit",
        unit({
          provides: events,
          lifetime: "scoped",
          factory: () => ({ publish: native.publish, publishNow: native.publish }),
        }),
      ],
    ] as const;
    for (const [kind, provider] of cases) {
      log.length = 0;
      const app = await runApplication(
        defineApplication({
          modules: [
            composeModule({
              providers: [
                send,
                relay,
                ...(provider === undefined ? [] : [provider]),
                plug({ port: database, bind: () => drivers(log) }),
              ].map((source) => ({
                source,
              })),
            }),
          ],
        }),
        {
          stopOn: [],
          overrides:
            kind === "override" ? [override(events, { publish: native.publish, publishNow: native.publish })] : [],
        },
      );
      try {
        const result = await app.withScope((scope) => scope.resolve(send)());
        assert.equal(result.isError, false, kind);
        assert.deepEqual(
          log,
          kind === "plug" ? ["handler", "commit", "sent m"] : ["sent m", "handler", "commit"],
          kind,
        );
      } finally {
        await app.stop();
      }
    }
  });
});

test("managed subscribe does not add admission to the decorator", async () => {
  const port = broadcast<string>()({});
  const controller = new AbortController();
  let called = false;
  const action = command({
    requirements: { events: port },
    run: async (_, ctx) => {
      controller.abort();
      await ctx.events.subscribe({});
      return success();
    },
  });
  await within(
    [
      action,
      plug({ port, bind: () => ({ subscribe: async () => (async function* () {})(), publish: async () => {} }) }),
      decorate(port, {
        requirements: {},
        wrap: (inner) => ({
          ...inner,
          subscribe: async () => {
            called = true;
            return (async function* () {})();
          },
        }),
      }),
    ],
    (app) => app.withScope((scope) => scope.resolve(action)(undefined, { signal: controller.signal })),
  );
  assert.equal(called, true);
});
