import type { RabbitProperties, RabbitQueue, RabbitTopology } from "../setup/native.ts";
import { messagingAttributes } from "../setup/native.ts";
import type { RabbitPublisherConnection } from "./native.ts";
import type { PublishOptions } from "@openknot-ts/flow";
import { capturePropagation, propagationFields, withTrace } from "@openknot-ts/tracing";
import type { ResourceHandle } from "@openknot-ts/wire";
import { randomUUID } from "node:crypto";
import { setImmediate } from "node:timers/promises";
import type { Publisher, PublisherProps, ReturnedMessage } from "rabbitmq-client";

export interface RabbitPublisher<Message> {
  readonly native: Publisher;
  publish(message: Message, options?: PublishOptions): Promise<void>;
}

export interface RabbitPublisherOptions<Message> {
  readonly connection: RabbitPublisherConnection;
  readonly exchange: string;
  readonly routingKey: string | ((message: Message) => string);
  readonly encode: (message: Message) => Buffer;
  readonly properties?: (message: Message, options: PublishOptions) => RabbitProperties;
  /** What the connection already declared; the native publisher declares it again on each channel it opens. */
  readonly topology?: RabbitTopology & { queues?: RabbitQueue[] };
  /** Native send attempts. Defaults to one; retries can duplicate a publication. */
  readonly maxAttempts?: number;
  readonly publisher?: Omit<PublisherProps, keyof RabbitTopology | "queues" | "confirm">;
  readonly configure?: (publisher: Publisher) => void;
  readonly mandatory?: boolean;
  /** How long a publication waits for the broker to accept and confirm it. 20 seconds by default. */
  readonly confirmTimeoutMs?: number;
}

/** A Wire resource initializer: closes its native publisher, never the supplied connection. */
export function rabbitmqPublisher<Message>(
  options: RabbitPublisherOptions<Message>,
): Promise<ResourceHandle<RabbitPublisher<Message>>> {
  const { connection, exchange, routingKey, encode, properties, topology } = options;
  const maxAttempts = options.publisher?.maxAttempts ?? options.maxAttempts ?? 1;

  if (!Number.isSafeInteger(maxAttempts) || maxAttempts < 1) {
    throw new TypeError("Publisher maxAttempts must be a positive safe integer");
  }

  const confirmTimeoutMs = options.confirmTimeoutMs ?? 20_000;

  if (!Number.isSafeInteger(confirmTimeoutMs) || confirmTimeoutMs < 1 || confirmTimeoutMs > 2_147_483_647) {
    throw new TypeError("Publisher confirmTimeoutMs must be a positive signed 32-bit integer");
  }

  // The client keeps what is written to a blocked connection and sends it once unblocked, even after its publication
  // was given up; so nothing is written until then.
  let blocked: PromiseWithResolvers<void> | undefined;
  const onBlocked = () => {
    blocked ??= Promise.withResolvers<void>();
  };
  const onUnblocked = () => {
    blocked?.resolve();
    blocked = undefined;
  };

  /**
   * Runs send once the broker accepts publications; both share one limit, and only past the first is the outcome open.
   * Cancellation ends the wait when no answer can come: before anything is written, or on a lost connection.
   */
  async function confirmed(send: () => Promise<void>, signal: AbortSignal | undefined): Promise<void> {
    const overdue = Promise.withResolvers<never>();
    let sent = false;
    const cancel = () => {
      if (!sent || !connection.ready) {
        overdue.reject(signal?.reason);
      }
    };
    signal?.addEventListener("abort", cancel, { once: true });
    const timer = setTimeout(
      () =>
        overdue.reject(
          new Error(
            sent
              ? `RabbitMQ did not confirm the publication within ${confirmTimeoutMs} ms; it may still be delivered`
              : `RabbitMQ blocked publications for ${confirmTimeoutMs} ms; the message was not sent`,
          ),
        ),
      confirmTimeoutMs,
    );
    try {
      while (blocked !== undefined) {
        await Promise.race([blocked.promise, overdue.promise]);
      }
      sent = true;
      await Promise.race([send(), overdue.promise]);
    } finally {
      signal?.removeEventListener("abort", cancel);
      clearTimeout(timer);
    }
  }

  async function open(): Promise<ResourceHandle<RabbitPublisher<Message>>> {
    const publisher = connection.createPublisher({ ...topology, ...options.publisher, confirm: true, maxAttempts });
    const returned = new Map<string, ReturnedMessage>();

    publisher.on("basic.return", (message) => {
      if (message.messageId !== undefined) {
        returned.set(message.messageId, message);
      }
    });
    connection.on("connection.blocked", onBlocked);
    connection.on("connection.unblocked", onUnblocked);
    connection.on("connection", onUnblocked);
    const unwatch = () => {
      connection.off("connection.blocked", onBlocked);
      connection.off("connection.unblocked", onUnblocked);
      connection.off("connection", onUnblocked);
    };
    try {
      options.configure?.(publisher);
    } catch (error) {
      unwatch();
      await publisher.close();
      throw error;
    }

    const active = new Set<Promise<void>>();
    let closing = false;
    let release: Promise<void> | undefined;

    async function send(message: Message, execution: PublishOptions): Promise<void> {
      const tracing = execution.tracing;

      execution.signal?.throwIfAborted();

      const supplied = properties?.(message, execution) ?? {};
      const headers = { ...supplied.headers };

      if (tracing !== undefined || execution.propagation !== undefined) {
        const fields = new Set(propagationFields(tracing).map((key) => key.toLowerCase()));
        for (const key of Object.keys(headers)) {
          if (fields.has(key.toLowerCase())) {
            delete headers[key];
          }
        }
      }

      const key = typeof routingKey === "string" ? routingKey : routingKey(message);
      const messageId = supplied.messageId ?? randomUUID();
      const attributes = messagingAttributes("send", exchange, key, messageId, undefined, supplied.correlationId);

      await withTrace(
        tracing,
        {
          name: `send ${attributes["messaging.destination.name"]}`,
          kind: "producer",
          reference: options,
          propagation: execution.propagation,
          attributes,
        },
        async () => {
          const propagation = capturePropagation(tracing) ?? execution.propagation;
          // The confirm settles the send: the broker took the message, and its topology decides where it goes.
          try {
            const body = encode(message);
            await confirmed(
              () =>
                publisher.send(
                  {
                    ...supplied,
                    messageId,
                    headers: { ...headers, ...propagation },
                    exchange,
                    routingKey: key,
                    ...(options.mandatory === undefined ? {} : { mandatory: options.mandatory }),
                  },
                  body,
                ),
              execution.signal,
            );
            if (options.mandatory === true) {
              // The SDK dispatches basic.return with setImmediate, after resolving the native confirm.
              await setImmediate();
            }
            const rejection = returned.get(messageId);
            if (rejection !== undefined) {
              throw new Error("RabbitMQ publication was unroutable", { cause: rejection });
            }
          } finally {
            returned.delete(messageId);
          }
        },
      );
    }
    return {
      value: Object.freeze({
        native: publisher,
        async publish(message: Message, execution: PublishOptions = {}): Promise<void> {
          if (closing) {
            throw new Error("RabbitMQ publisher is closing");
          }

          const work = send(message, execution);

          active.add(work);

          try {
            await work;
          } finally {
            active.delete(work);
          }
        },
      }),
      release(): Promise<void> {
        return (release ??= (async () => {
          closing = true;
          await Promise.allSettled(active);
          unwatch();
          // On a connection that is lost or blocked nothing answers the close; releasing the connection ends it.
          if (connection.ready) {
            await publisher.close();
          }
        })());
      },
    };
  }
  return open();
}
