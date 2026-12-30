import type { Broker } from "./publisher.ts";
import { isBroker } from "./publisher.ts";
import type { BrokerPlug } from "./wire.ts";
import type { Requirements } from "@openknot-ts/wire";
import { composeModule, defineApplication, resource, runApplication } from "@openknot-ts/wire";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { TestContext } from "node:test";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";

export interface BrokerTestMessage {
  readonly text: string;
}

export interface BrokerTestDelivery {
  readonly message: unknown;
  readonly messageId: string | undefined;
}

/** A real broker for one test, reached by the plugs over a connection that the test can cut. */
export interface BrokerTestSetup {
  /** The package's plug, as an application declares it. */
  readonly plug: BrokerPlug<BrokerTestMessage, Requirements>;
  /** The same plug, addressed so that the broker refuses its messages, such as a route that leads nowhere. */
  readonly refused: BrokerPlug<BrokerTestMessage, Requirements>;
  /** The application's environment. */
  readonly env?: Readonly<Record<string, string>>;
  /** The next message that arrived for `plug`, read by a client of the test's own, which `cut` leaves connected. */
  receive(): Promise<BrokerTestDelivery>;
  /** Takes the broker away from the plugs: open connections end and new ones fail. */
  cut(): void | Promise<void>;
  /** Makes the broker reachable again. */
  restore(): void | Promise<void>;
}

/** What a broker may take to answer, or a client to connect again. */
const limitMs = 30_000;
/** How soon a cancelled send ends without a connection. */
const cancelledMs = 2_000;

async function within<T>(work: PromiseLike<T>, ms: number, what: string): Promise<T> {
  const timer = new AbortController();
  try {
    return await Promise.race([
      work,
      delay(ms, undefined, { signal: timer.signal }).then(() => assert.fail(`${what} took more than ${ms} ms`)),
    ]);
  } finally {
    timer.abort();
  }
}

const outcome = (send: Promise<void>) =>
  send.then(
    () => "resolved",
    () => "rejected",
  );

/** Starts an application with the plug and answers its broker, bound as the outbox binds it. */
async function started(
  t: TestContext,
  setup: BrokerTestSetup,
  plug: BrokerTestSetup["plug"],
): Promise<Broker<BrokerTestMessage>> {
  const bound = resource({
    requirements: plug.requirements,
    async initialize(dependencies) {
      const broker = (plug.bind as (context: object) => unknown)(dependencies);
      assert.ok(isBroker(broker), "bind() returns { send, connection }");
      return { value: broker as Broker<BrokerTestMessage>, release() {} };
    },
  });
  const app = await runApplication(
    defineApplication({ modules: [composeModule({ providers: [{ source: bound }] })] }),
    { env: { ...setup.env }, stopOn: [] },
  );
  t.after(() => app.stop());
  return app.resolve(bound);
}

/** Reads until the message with this id arrives; an earlier one may be a send whose outcome stayed unknown. */
async function received(setup: BrokerTestSetup, messageId: string): Promise<BrokerTestDelivery> {
  for (;;) {
    const delivery = await setup.receive();
    if (delivery.messageId === messageId) {
      return delivery;
    }
  }
}

/**
 * Declares the tests of the promises a `Broker` makes, which the outbox relies on when it deletes a message. Every
 * package whose plug returns a broker runs them against the real one; `prepare` runs once for each test.
 */
export function brokerTests(name: string, prepare: (t: TestContext) => Promise<BrokerTestSetup>): void {
  const options = { timeout: 4 * limitMs };

  test(`${name}: a message whose send() resolved reaches a consumer with its id`, options, async (t) => {
    const setup = await prepare(t);
    const broker = await started(t, setup, setup.plug);
    const messageId = randomUUID();
    await within(broker.send({ text: "taken" }, { messageId }), limitMs, "send()");
    const delivery = await within(received(setup, messageId), limitMs, "The delivery");
    assert.deepEqual(delivery, { message: { text: "taken" }, messageId });
  });

  test(`${name}: send() rejects a message the broker refuses`, options, async (t) => {
    const setup = await prepare(t);
    const broker = await started(t, setup, setup.refused);
    const send = broker.send({ text: "refused" }, { messageId: randomUUID() });
    assert.equal(await within(outcome(send), limitMs, "send()"), "rejected");
  });

  test(`${name}: send() rejects without a connection, which tells when it is back`, options, async (t) => {
    const setup = await prepare(t);
    const broker = await started(t, setup, setup.plug);
    const lost = Promise.withResolvers<void>();
    const restored = Promise.withResolvers<void>();
    const unwatch = broker.connection?.watch({ lost: lost.resolve, restored: restored.resolve });
    t.after(() => unwatch?.());

    await setup.cut();
    if (broker.connection !== undefined) {
      await within(lost.promise, limitMs, "Reporting the lost connection");
    }
    const cancelled = new AbortController();
    const send = broker.send({ text: "during the outage" }, { messageId: randomUUID(), signal: cancelled.signal });
    const ended = outcome(send);
    cancelled.abort();
    assert.equal(await within(ended, cancelledMs, "A cancelled send()"), "rejected");

    await setup.restore();
    if (broker.connection !== undefined) {
      await within(restored.promise, limitMs, "Reporting the restored connection");
    }
    const messageId = randomUUID();
    await within(broker.send({ text: "after the outage" }, { messageId }), limitMs, "send()");
    const delivery = await within(received(setup, messageId), limitMs, "The delivery");
    assert.deepEqual(delivery.message, { text: "after the outage" });
  });
}
