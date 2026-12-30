import { rabbitmqListener } from "../src/listener/listener.ts";
import type { RabbitListenerOptions } from "../src/listener/listener.ts";
import { fakeConsumerConnection } from "./consumer-fakes.ts";
import type { FakeConsumer, FakeConsumerConnection } from "./consumer-fakes.ts";
import { InputUnavailableError, PostCommitError } from "@openknot-ts/flow";
import type { ListenerRequest } from "@openknot-ts/flow";
import type { ConnectionWatch } from "@openknot-ts/wire";
import assert from "node:assert/strict";
import { test } from "node:test";
import type { ConsumerProps } from "rabbitmq-client";

/** A release outside an application, which no shutdown limit bounds. */
const unlimited = { signal: new AbortController().signal };

function options(connection: FakeConsumerConnection): RabbitListenerOptions<number> {
  return {
    connection,
    consumer: { queue: "roles", qos: { prefetchCount: 4 }, concurrency: 2 },
    decode: ({ body }) => Number((body as Buffer).toString()),
    watch: { watch: () => () => undefined },
    retryDelaysMs: [],
    onError: (error) => {
      throw error;
    },
  };
}

function context(): Parameters<typeof rabbitmqListener<number>>[1] {
  return { invoke: async () => undefined, signal: new AbortController().signal };
}

test("listener forwards decoded input, metadata and real attempts; acknowledgment waits for the entire Flow outcome", async () => {
  const connection = fakeConsumerConnection();
  const finished = Promise.withResolvers<void>();
  const entered = Promise.withResolvers<void>();
  let request: ListenerRequest<number> | undefined;
  const handle = await rabbitmqListener(
    {
      ...options(connection),
    },
    {
      ...context(),
      invoke: async (value) => {
        request = value;
        entered.resolve();
        return finished.promise;
      },
    },
  );
  const consumer = connection.consumer!;
  const work = consumer.deliver({
    messageId: "message",
    correlationId: "native-conversation",
    redelivered: true,
    headers: {
      "x-openknot-actor-id": "actor",
      "x-delivery-count": 2,
      traceparent: "opaque-standard-trace",
      tracestate: "vendor=value",
      authorization: "not-propagated",
    },
  });
  await entered.promise;
  assert.equal(request?.input, 1);
  assert.equal(request?.actor, undefined);
  assert.deepEqual(request?.trigger, { messageId: "message", attempt: 3 });
  assert.deepEqual(request?.propagation, { traceparent: "opaque-standard-trace", tracestate: "vendor=value" });
  assert.equal(request?.traceAttributes?.["messaging.destination.name"], "events:changed:roles");
  assert.equal(request?.traceAttributes?.["messaging.operation.type"], "process");
  assert.equal(request?.traceAttributes?.["messaging.message.conversation_id"], "native-conversation");
  assert.equal(request?.signal, undefined);
  assert.deepEqual(consumer.statuses, []);
  assert.equal(connection.options?.qos?.prefetchCount, 4);
  assert.equal(connection.options?.concurrency, 2);
  assert.equal(connection.options?.noAck, false);
  assert.equal(connection.options?.requeue, false);
  finished.resolve();
  assert.equal(await work, 0);
  await handle.release(unlimited);
});

test("redelivery and x-death do not invent attempt counters; invalid metadata is omitted", async () => {
  const connection = fakeConsumerConnection();
  const requests: ListenerRequest<number>[] = [];
  const handle = await rabbitmqListener(
    {
      ...options(connection),
    },
    {
      ...context(),
      invoke: async (value) => {
        requests.push(value);
      },
    },
  );
  for (const count of [undefined, -1, 1.5, "3", Number.MAX_SAFE_INTEGER]) {
    await connection.consumer!.deliver({
      redelivered: true,
      headers: { "x-death": [{ count: 10 }], "x-delivery-count": count, "x-openknot-actor-id": 42 },
    });
  }
  assert.ok(requests.every((r) => r.trigger?.attempt === undefined));
  assert.ok(requests.every((r) => r.actor === undefined));
  await connection.consumer!.deliver({ headers: { "x-acquired-count": 4, "x-delivery-count": 1 } });
  assert.equal(requests.at(-1)?.trigger?.attempt, 5);
  await handle.release(unlimited);
});

/** Runs one delivery, whose executions fail with `failures` in turn and then succeed. */
async function delivered(retryDelaysMs: readonly number[], failures: unknown[]) {
  const connection = fakeConsumerConnection();
  const requests: ListenerRequest<number>[] = [];
  const handle = await rabbitmqListener(
    { ...options(connection), retryDelaysMs },
    {
      ...context(),
      invoke: async (request) => {
        requests.push(request);
        if (failures.length > 0) {
          throw failures.shift();
        }
      },
    },
  );
  const status = await connection.consumer!.deliver({ messageId: "message" });
  await handle.release(unlimited);
  return { status, requests };
}

test("a failed execution is retried with the same delivery and acknowledged once it succeeds", async () => {
  const { status, requests } = await delivered([1, 1, 1], [new Error("first"), new Error("second")]);
  assert.equal(status, 0);
  assert.equal(requests.length, 3);
  assert.deepEqual(
    new Set(requests.map(({ input, trigger }) => `${input} ${trigger?.messageId}`)),
    new Set(["1 message"]),
  );
});

test("a delivery that fails after its last retry is rejected to the dead-letter exchange", async () => {
  const failures = () => Array.from({ length: 5 }, () => new Error("permanent"));
  const retried = await delivered([1, 1], failures());
  assert.deepEqual([retried.status, retried.requests.length], [2, 3]);
  const once = await delivered([], failures());
  assert.deepEqual([once.status, once.requests.length], [2, 1]);
});

test("committed work is acknowledged and never repeated", async () => {
  const { status, requests } = await delivered([1, 1], [PostCommitError("publications", "nack")]);
  assert.deepEqual([status, requests.length], [0, 1]);
});

test("a delivery the input no longer admits returns to the queue without a retry", async () => {
  const { status, requests } = await delivered([1, 1], [InputUnavailableError()]);
  assert.deepEqual([status, requests.length], [1, 1]);
});

test("a delivery that cannot be decoded is reported with its message and rejected without a retry", async () => {
  const connection = fakeConsumerConnection();
  const expected = new Error("decode");
  const reported: unknown[] = [];
  let invocations = 0;
  const handle = await rabbitmqListener(
    {
      ...options(connection),
      retryDelaysMs: [1, 1],
      decode: () => {
        throw expected;
      },
      onError: (error, delivery) => {
        reported.push([error, delivery?.messageId]);
      },
    },
    {
      ...context(),
      invoke: async () => {
        invocations++;
      },
    },
  );
  assert.equal(await connection.consumer!.deliver({ messageId: "malformed" }), 2);
  assert.deepEqual(reported, [[expected, "malformed"]]);
  assert.equal(invocations, 0);
  await handle.release(unlimited);
});

for (const { name, end } of [
  { name: "stopping", end: (_: FakeConsumer, release: () => unknown) => void release() },
  { name: "losing the channel", end: (consumer: FakeConsumer) => void consumer.emit("error", new Error("lost")) },
  { name: "losing the connection", end: (_: FakeConsumer, __: () => unknown, lose: () => void) => lose() },
]) {
  test(`${name} returns a delivery to the queue instead of waiting for its retry`, { timeout: 5_000 }, async () => {
    const connection = fakeConsumerConnection();
    const running = Promise.withResolvers<void>();
    const entered = Promise.withResolvers<void>();
    let invocations = 0;
    let lose = () => {};
    let watching = 0;
    const watch: ConnectionWatch = {
      watch({ lost }) {
        lose = lost;
        watching++;
        return () => watching--;
      },
    };
    const handle = await rabbitmqListener(
      { ...options(connection), watch, retryDelaysMs: [60_000], onError: () => undefined },
      {
        ...context(),
        invoke: async () => {
          if (++invocations === 2) {
            entered.resolve();
            await running.promise;
          }
          throw new Error("failed");
        },
      },
    );
    const consumer = connection.consumer!;
    // One waits for its retry when the deliveries end, the other fails only afterwards.
    const deliveries = [consumer.deliver(), consumer.deliver()];
    await entered.promise;
    end(consumer, () => handle.release(unlimited), lose);
    running.resolve();
    assert.deepEqual(await Promise.all(deliveries), [1, 1]);
    assert.equal(invocations, 2);
    await handle.release(unlimited);
    assert.equal(watching, 0);
  });
}

test("the consumer retries again after it recovered from a lost channel", async () => {
  const connection = fakeConsumerConnection();
  let invocations = 0;
  const handle = await rabbitmqListener(
    { ...options(connection), retryDelaysMs: [1], onError: () => undefined },
    {
      ...context(),
      invoke: async () => {
        if (++invocations === 1) {
          throw new Error("transient");
        }
      },
    },
  );
  connection.consumer!.emit("error", new Error("lost"));
  assert.equal(await connection.consumer!.deliver(), 0);
  assert.equal(invocations, 2);
  await handle.release(unlimited);
});

test("a native error immediately after ready is reported even before startup's promise continuation", async () => {
  const connection = fakeConsumerConnection(),
    expected = new Error("channel failure"),
    reported: unknown[] = [];
  connection.setup = (consumer) => {
    consumer.start = () => {
      consumer.emit("ready");
      consumer.emit("error", expected);
    };
  };
  const handle = await rabbitmqListener(
    {
      ...options(connection),
      onError: (error) => {
        reported.push(error);
      },
    },
    context(),
  );
  assert.deepEqual(reported, [expected]);
  await handle.release(unlimited);
});

test("source cancellation stops intake, drains admitted invocations and keeps their signals independent", async () => {
  const connection = fakeConsumerConnection(),
    controller = new AbortController();
  const finished = Promise.withResolvers<void>();
  let request: ListenerRequest<number> | undefined;
  const handle = await rabbitmqListener(
    {
      ...options(connection),
    },
    {
      ...context(),
      signal: controller.signal,
      invoke: async (value) => {
        request = value;
        return finished.promise;
      },
    },
  );
  const work = connection.consumer!.deliver();
  controller.abort();
  assert.equal(connection.consumer!.stopping, true);
  assert.equal(request?.signal, undefined);
  let stopped = false;
  const stopping = Promise.resolve(handle.release(unlimited)).then(() => {
    stopped = true;
  });
  await Promise.resolve();
  assert.equal(stopped, false);
  finished.resolve();
  await Promise.all([work, stopping, handle.release(unlimited)]);
  assert.deepEqual(connection.consumer!.statuses, [0]);
  assert.equal(connection.consumer!.closed, 1);
});

test("startup failures and cancellation close partially acquired consumers and remove abort listeners", async () => {
  const connection = fakeConsumerConnection(),
    expected = new Error("declaration mismatch");
  connection.setup = (consumer) => {
    consumer.startupError = expected;
  };
  await assert.rejects(rabbitmqListener(options(connection), context()), (error) => error === expected);
  assert.equal(connection.consumer!.closed, 1);
  assert.equal(connection.consumer!.listenerCount("ready"), 0);

  const controller = new AbortController();
  connection.setup = (consumer) => {
    consumer.autoReady = false;
  };
  const starting = rabbitmqListener(options(connection), { ...context(), signal: controller.signal });
  const rejected = assert.rejects(starting, /cancel startup/);
  controller.abort(new Error("cancel startup"));
  await rejected;
  assert.equal(connection.consumer!.closed, 1);

  const aborted = fakeConsumerConnection();
  await assert.rejects(rabbitmqListener(options(aborted), { ...context(), signal: AbortSignal.abort() }));
  assert.equal(aborted.consumer, undefined);
});

test("native consumer options pass through while the adapter owns acknowledgments and startup", async () => {
  const connection = fakeConsumerConnection();
  const consumer: ConsumerProps = {
    queue: "roles",
    consumerTag: "role-listener",
    exclusive: true,
    noLocal: true,
    arguments: { "x-priority": 3 },
    queueOptions: { durable: true, arguments: { "x-queue-type": "quorum" } },
    qos: { prefetchCount: 0, prefetchSize: 1024, global: true },
    concurrency: Infinity,
    exchanges: [{ exchange: "events", type: "topic" }],
    queueBindings: [{ queue: "roles", exchange: "events", routingKey: "role.*" }],
    exchangeBindings: [{ destination: "events", source: "upstream", routingKey: "#" }],
    lazy: false,
    noAck: true,
    requeue: true,
  };
  const handle = await rabbitmqListener({ ...options(connection), consumer }, context());
  try {
    assert.deepEqual(connection.options, { ...consumer, lazy: true, noAck: false, requeue: false });
    assert.equal(await connection.consumer!.deliver(), 0);
  } finally {
    await handle.release(unlimited);
  }
});

test("omitted consumer tuning retains native defaults", async () => {
  const connection = fakeConsumerConnection();
  const handle = await rabbitmqListener({ ...options(connection), consumer: { queue: "roles" } }, context());
  try {
    assert.equal(connection.options?.qos, undefined);
    assert.equal(connection.options?.concurrency, undefined);
    assert.equal(await connection.consumer!.deliver(), 0);
  } finally {
    await handle.release(unlimited);
  }
});

for (const when of ["before", "during"] as const) {
  test(
    `a connection lost ${when} the stop does not hold it, once the admitted work is done`,
    { timeout: 5_000 },
    async () => {
      const connection = fakeConsumerConnection();
      // The native consumer waits for a channel, which only a new connection could give it.
      connection.setup = (consumer) => {
        consumer.close = () => new Promise(() => {});
      };
      const entered = Promise.withResolvers<void>();
      const working = Promise.withResolvers<void>();
      let lose = () => {};
      const watch: ConnectionWatch = {
        watch({ lost }) {
          lose = lost;
          return () => undefined;
        },
      };
      const handle = await rabbitmqListener(
        { ...options(connection), watch },
        {
          ...context(),
          invoke: async () => {
            entered.resolve();
            await working.promise;
          },
        },
      );
      const delivery = connection.consumer!.deliver();
      await entered.promise;
      if (when === "before") {
        lose();
      }
      let released = false;
      const releasing = Promise.resolve(handle.release(unlimited)).then(() => {
        released = true;
      });
      if (when === "during") {
        lose();
      }
      await new Promise((resolve) => setImmediate(resolve));
      assert.equal(released, false);
      working.resolve();
      await releasing;
      assert.equal(await delivery, 0);
    },
  );
}
