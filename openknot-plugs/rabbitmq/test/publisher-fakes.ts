import type { RabbitEnvelope, RabbitNativePublisher, RabbitPublisherConnection } from "../src/index.ts";
import { EventEmitter } from "node:events";

type PublisherOptions = Parameters<RabbitPublisherConnection["createPublisher"]>[0];

export interface FakePublisher extends RabbitNativePublisher {
  readonly sent: { envelope: RabbitEnvelope; body: Buffer; confirm: ReturnType<typeof Promise.withResolvers<void>> }[];
  closed: number;
}
export function fakePublisher(): FakePublisher {
  const publisher: FakePublisher = Object.assign(new EventEmitter(), {
    sent: [],
    closed: 0,
    async send(envelope: RabbitEnvelope | string, body: unknown): Promise<void> {
      if (!Buffer.isBuffer(body)) {
        throw new TypeError("The adapter must publish encoded bytes");
      }
      const confirm = Promise.withResolvers<void>();
      publisher.sent.push({
        envelope: typeof envelope === "string" ? { routingKey: envelope } : envelope,
        body,
        confirm,
      });
      await confirm.promise;
    },
    async close(): Promise<void> {
      publisher.closed++;
    },
  });
  return publisher;
}

export interface FakePublisherConnection extends RabbitPublisherConnection {
  readonly publisher: FakePublisher;
  options: PublisherOptions | undefined;
  ready: boolean;
  emit(event: "connection" | "connection.blocked" | "connection.unblocked"): boolean;
}
export function fakePublisherConnection(): FakePublisherConnection {
  const connection: FakePublisherConnection = Object.assign(new EventEmitter(), {
    ready: true,
    publisher: fakePublisher(),
    options: undefined as PublisherOptions | undefined,
    createPublisher(options: PublisherOptions) {
      connection.options = options;
      return connection.publisher;
    },
  });
  return connection;
}
