import type { RabbitEnvelope } from "../src/index.ts";
import { rabbitmqPublisher } from "../src/publisher/publisher.ts";
import { fakePublisherConnection } from "./publisher-fakes.ts";
import type { Tracing } from "@openknot-ts/tracing";
import assert from "node:assert/strict";
import { test } from "node:test";

/** A release outside an application, which no shutdown limit bounds. */
const unlimited = { signal: new AbortController().signal };

const encode = (message: { id: number }) => Buffer.from(JSON.stringify(message));

test("fresh injection clears stale propagation fields without mutating native headers and preserves caller-owned native headers", async () => {
  const connection = fakePublisherConnection();
  let sent: RabbitEnvelope | undefined;
  connection.publisher.send = async (envelope) => {
    assert.ok(typeof envelope !== "string");
    sent = envelope;
  };
  const headers = Object.freeze({
    traceparent: "stale",
    TraceState: "stale=state",
    custom: "native",
    "x-openknot-actor-id": "raw",
  });
  const tracing: Tracing = {
    propagationFields: ["traceparent", "tracestate"],
    run: async (_span, work) => work(),
    capture: () => ({ traceparent: "fresh" }),
    bind: (work) => work,
  };
  const managed = await rabbitmqPublisher({
    connection,
    exchange: "roles",
    routingKey: "changed",
    encode,
    properties: () => ({ headers }),
  });
  try {
    await managed.value.publish({ id: 1 }, { tracing });
    assert.equal(sent?.headers?.traceparent, "fresh");
    assert.equal(sent?.headers?.TraceState, undefined);
    assert.equal(sent?.headers?.tracestate, undefined);
    assert.equal(sent?.headers?.custom, "native");
    assert.equal(sent?.headers?.["x-openknot-actor-id"], "raw");
    assert.equal(headers.traceparent, "stale");
    assert.equal(headers.TraceState, "stale=state");
  } finally {
    await managed.release(unlimited);
  }
});

test("publication awaits the native confirmation and preserves payload, routing, properties and trace propagation", async () => {
  const connection = fakePublisherConnection();
  const headers = { custom: "native" };
  const managed = await rabbitmqPublisher({
    connection,
    exchange: "roles",
    routingKey: (message: { id: number }) => `role.${message.id}`,
    encode,
    properties: () => ({
      contentType: "application/octet-stream",
      durable: true,
      messageId: "domain-id",
      correlationId: "native-conversation",
      headers,
    }),
    topology: { exchanges: [{ exchange: "roles", type: "topic" }] },
  });
  const message = Object.freeze({ id: 7 });
  let settled = false;
  const published = managed.value
    .publish(message, {
      propagation: Object.freeze({ traceparent: "opaque-standard-trace", tracestate: "vendor=value" }),
    })
    .then(() => {
      settled = true;
    });
  await Promise.resolve();
  assert.equal(settled, false);
  const sent = connection.publisher.sent[0]!;
  assert.deepEqual(JSON.parse(sent.body.toString()), message);
  assert.equal(sent.envelope.exchange, "roles");
  assert.equal(sent.envelope.routingKey, "role.7");
  assert.equal(sent.envelope.messageId, "domain-id");
  assert.equal(sent.envelope.durable, true);
  assert.equal(sent.envelope.correlationId, "native-conversation");
  assert.equal(sent.envelope.headers?.["x-openknot-actor-id"], undefined);
  assert.equal(sent.envelope.headers?.traceparent, "opaque-standard-trace");
  assert.equal(sent.envelope.headers?.tracestate, "vendor=value");
  assert.deepEqual(headers, { custom: "native" });
  assert.equal(connection.options?.confirm, true);
  assert.equal(connection.options?.maxAttempts, 1);
  sent.confirm.resolve();
  await published;
  await managed.release(unlimited);
  assert.equal(connection.publisher.closed, 1);
});

test("the native publisher gets the topology to declare on each channel, with one confirmed attempt", async () => {
  const topology = {
    queues: [{ queue: "audit" }],
    exchanges: [{ exchange: "roles", type: "topic", arguments: { "alternate-exchange": "unrouted" } }],
    queueBindings: [{ queue: "audit", exchange: "roles", routingKey: "#" }],
    exchangeBindings: [{ source: "roles", destination: "mirror" }],
  };
  const connection = fakePublisherConnection();
  const managed = await rabbitmqPublisher({ connection, exchange: "roles", routingKey: "changed", encode, topology });
  assert.deepEqual(connection.options, { ...topology, confirm: true, maxAttempts: 1 });
  await managed.release(unlimited);
});

test("confirm and codec failures propagate, pre-send cancellation sends nothing, and release waits for in-flight sends", async () => {
  const connection = fakePublisherConnection();
  const managed = await rabbitmqPublisher({ connection, exchange: "", routingKey: "q", encode });
  const cancelled = AbortSignal.abort(new Error("cancelled"));
  await assert.rejects(managed.value.publish({ id: 0 }, { signal: cancelled }), /cancelled/);
  assert.equal(connection.publisher.sent.length, 0);
  const failed = managed.value.publish({ id: 1 });
  const rejected = assert.rejects(failed, /nack/);
  connection.publisher.sent[0]!.confirm.reject(new Error("nack"));
  await rejected;
  const active = managed.value.publish({ id: 2 });
  const stopped = managed.release(unlimited);
  await Promise.resolve();
  assert.equal(connection.publisher.closed, 0);
  await assert.rejects(managed.value.publish({ id: 3 }), /closing/);
  connection.publisher.sent[1]!.confirm.resolve();
  await Promise.all([active, stopped, managed.release(unlimited)]);
  assert.equal(connection.publisher.closed, 1);

  const invalid = await rabbitmqPublisher({
    connection,
    exchange: "",
    routingKey: "q",
    encode: () => {
      throw new Error("codec");
    },
  });
  await assert.rejects(invalid.value.publish(undefined), /codec/);
  await invalid.release(unlimited);
});

test("in-flight publication still waits for a definitive confirm after cancellation", async () => {
  const connection = fakePublisherConnection();
  const managed = await rabbitmqPublisher({ connection, exchange: "", routingKey: "q", encode });
  const controller = new AbortController();
  let complete = false;
  const published = managed.value.publish({ id: 1 }, { signal: controller.signal }).then(() => {
    complete = true;
  });
  controller.abort();
  await Promise.resolve();
  assert.equal(complete, false);
  connection.publisher.sent[0]!.confirm.resolve();
  await published;
  await managed.release(unlimited);
});

test("cancellation ends a publication that no answer can reach: on a lost connection, or before anything is written", async () => {
  const connection = fakePublisherConnection();
  const managed = await rabbitmqPublisher({ connection, exchange: "", routingKey: "q", encode });
  const lost = new AbortController();
  const written = managed.value.publish({ id: 1 }, { signal: lost.signal });
  connection.ready = false;
  lost.abort(new Error("given up"));
  await assert.rejects(written, /given up/);

  connection.ready = true;
  connection.emit("connection.blocked");
  const held = new AbortController();
  const waiting = managed.value.publish({ id: 2 }, { signal: held.signal });
  held.abort(new Error("not sent"));
  await assert.rejects(waiting, /not sent/);
  assert.equal(connection.publisher.sent.length, 1);
  await managed.release(unlimited);
});

test("nothing is written to a blocked connection until the broker unblocks it, and a wait past the limit sends nothing", async () => {
  const connection = fakePublisherConnection();
  const managed = await rabbitmqPublisher({
    connection,
    exchange: "",
    routingKey: "q",
    encode,
    confirmTimeoutMs: 30,
  });
  connection.emit("connection.blocked");
  await assert.rejects(managed.value.publish({ id: 1 }), /blocked publications for 30 ms; the message was not sent/);
  assert.equal(connection.publisher.sent.length, 0);

  const waiting = managed.value.publish({ id: 2 });
  connection.emit("connection.unblocked");
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(
    connection.publisher.sent.map(({ body }) => String(body)),
    ['{"id":2}'],
  );
  connection.publisher.sent[0]!.confirm.resolve();
  await waiting;

  // A new connection is not blocked, whatever the one before it was.
  connection.emit("connection.blocked");
  const reconnected = managed.value.publish({ id: 3 });
  connection.emit("connection");
  await new Promise((resolve) => setImmediate(resolve));
  connection.publisher.sent[1]!.confirm.resolve();
  await reconnected;
  await managed.release(unlimited);
});

test("a confirm that never comes rejects the publication at the limit, and an invalid limit fails initialization", async () => {
  const connection = fakePublisherConnection();
  const options = { connection, exchange: "", routingKey: "q", encode };
  const managed = await rabbitmqPublisher({ ...options, confirmTimeoutMs: 20 });
  await assert.rejects(managed.value.publish({ id: 1 }), /did not confirm the publication within 20 ms/);
  assert.equal(connection.publisher.sent.length, 1);
  await managed.release(unlimited);
  assert.equal(connection.publisher.closed, 1);
  for (const confirmTimeoutMs of [0, 1.5, Number.NaN, 2 ** 31]) {
    assert.throws(() => rabbitmqPublisher({ ...options, confirmTimeoutMs }), /confirmTimeoutMs/);
  }
});

test("release leaves the native channel to its connection when nothing can answer its close", async () => {
  const connection = fakePublisherConnection();
  const managed = await rabbitmqPublisher({ connection, exchange: "", routingKey: "q", encode });
  connection.ready = false;
  await managed.release(unlimited);
  assert.equal(connection.publisher.closed, 0);
});
