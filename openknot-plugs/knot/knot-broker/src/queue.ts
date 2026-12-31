import { broker } from "./broker.ts";
import { consumeQueue } from "./consumer.ts";
import { encode } from "./message.ts";
import { unattendedFailures } from "@openknot-ts/error-reporting/wire";
import type {
  InputPortDefinition,
  InputResult,
  Listener,
  Publisher,
  PublishOptions,
  Requirements,
} from "@openknot-ts/flow";
import { transactional, unitOfWorkChanges } from "@openknot-ts/flow/wire";
import { logger } from "@openknot-ts/logging/wire";
import type { OutboxRecord } from "@openknot-ts/outbox";
import { outboxDispatchers, outboxStore } from "@openknot-ts/outbox";
import type { Plug } from "@openknot-ts/wire";
import { plug } from "@openknot-ts/wire";
import { createHash, randomUUID } from "node:crypto";

/** Lanes of a queue, and so the most events it runs at once. Another number would move the keys of stored events. */
const laneCount = 16;

const laneOf = (key: string): number => createHash("sha256").update(key).digest().readUInt32BE() % laneCount;

/** Stores a publication in every queue of its topic, in the transaction of the change that published it. */
export function bindQueuePublisher<Message>(
  topic: string,
  queues: readonly string[],
  key: ((message: Message) => string) | undefined,
  port: Publisher<Message>,
) {
  return plug({
    port,
    requirements: { broker, store: outboxStore, changes: unitOfWorkChanges },
    bind: ({ broker, store, changes }) =>
      transactional(async (message: Message, { propagation }: PublishOptions) => {
        if (changes.transaction() === undefined) {
          throw new TypeError(`Publications of broker topic '${topic}' require a Unit of Work.`);
        }
        const stored: unknown = JSON.parse(encode(message));
        const lane = key === undefined ? 0 : laneOf(key(message));
        await store.save(
          queues.map((queue): OutboxRecord => ({
            id: randomUUID(),
            name: queue,
            lane,
            message: stored,
            ...(propagation === undefined ? {} : { propagation }),
          })),
        );
        changes.afterCompletion((committed) => {
          if (committed) {
            for (const queue of queues) {
              broker.wake(queue, lane);
            }
          }
        });
      }),
  });
}

const listening = { broker, store: outboxStore, dispatchers: outboxDispatchers, logger, failures: unattendedFailures };

export type QueueListenerPlug<I, R extends Requirements, O extends InputResult> = Plug<
  Listener<I, R, O>,
  typeof listening
>;

/** Runs a queue's records through a listener; one of the instances that have it runs each record. */
export function bindQueueListener<I, R extends Requirements, O extends InputResult>(
  queue: string,
  port: Listener<I, R, O>,
): QueueListenerPlug<I, R, O>;

export function bindQueueListener(
  queue: string,
  port: InputPortDefinition,
): Plug<InputPortDefinition, typeof listening> {
  return plug({
    port,
    requirements: listening,
    bind: ({ broker, store, dispatchers, logger, failures, invoke }) => {
      const consumer = consumeQueue({ queue, store, invoke, logger, failures });
      dispatchers.register(queue, consumer.wake);
      const stop = broker.consume(queue, consumer.wake);
      // What a previous run left behind runs now.
      consumer.wake();
      return {
        release(options) {
          stop();
          return consumer.release(options);
        },
      };
    },
  });
}
