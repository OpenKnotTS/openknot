import { messagingAttributes } from "../setup/native.ts";
import { deliveryPropagation, deliveryTrigger } from "./metadata.ts";
import type { RabbitConsumerConnection, RabbitDelivery } from "./native.ts";
import { InputUnavailableError, PostCommitError } from "@openknot-ts/flow";
import type { ExecutionInvoker, ListenerRequest } from "@openknot-ts/flow";
import { propagationFields } from "@openknot-ts/tracing";
import type { ConnectionWatch, PlugHandle } from "@openknot-ts/wire";
import { setTimeout } from "node:timers/promises";
import { ConsumerStatus } from "rabbitmq-client";
import type { ConsumerProps } from "rabbitmq-client";

export interface RabbitListenerOptions<Message> {
  readonly connection: RabbitConsumerConnection;
  /** Says when the connection is lost, which the native consumer does not. */
  readonly watch: ConnectionWatch;
  readonly consumer: Omit<ConsumerProps, "lazy" | "noAck" | "requeue">;
  readonly decode: (delivery: RabbitDelivery) => Message | PromiseLike<Message>;
  /** The wait before each retry of a failed execution; there are as many retries as waits. */
  readonly retryDelaysMs: readonly number[];
  /** Receives the consumer's errors, and the failure of a delivery that could not be decoded. */
  readonly onError: (error: unknown, delivery?: RabbitDelivery) => void;
}

/** Native consumer startup/cleanup for an ordinary Wire input plug. */
export async function rabbitmqListener<Message>(
  options: RabbitListenerOptions<Message>,
  {
    invoke,
    signal,
  }: {
    readonly invoke: ExecutionInvoker<ListenerRequest<Message>, unknown>;
    readonly signal: AbortSignal;
  },
): Promise<PlugHandle> {
  const { connection, watch, consumer: consumerOptions, decode, retryDelaysMs, onError } = options;

  signal.throwIfAborted();

  // Aborts once the deliveries in hand are no longer worth a retry here: the source stops, or their channel is lost and
  // the queue redelivers them. The native consumer starts again only after they have settled.
  let held = new AbortController();

  const lost = () => {
    held.abort();
    held = new AbortController();
  };

  // Resolves while the connection is lost.
  let outage = Promise.withResolvers<void>();
  const active = new Set<Promise<ConsumerStatus>>();

  const consume = async (delivery: RabbitDelivery): Promise<ConsumerStatus> => {
    const { signal: holding } = held;
    let input: Message;

    try {
      input = await decode(delivery);
    } catch (error) {
      onError(error, delivery);
      return ConsumerStatus.DROP;
    }

    // Source lifetime stops intake. Admitted work has its own Flow execution lifetime.
    const request: ListenerRequest<Message> = {
      input,
      propagation: deliveryPropagation(delivery, propagationFields(invoke.tracing)),
      traceAttributes: messagingAttributes(
        "process",
        delivery.exchange,
        delivery.routingKey,
        delivery.messageId,
        consumerOptions.queue,
        delivery.correlationId,
      ),
      trigger: deliveryTrigger(delivery),
    };

    for (let retries = 0; ; retries++) {
      try {
        await invoke(request);
        return ConsumerStatus.ACK;
      } catch (error) {
        // The work is committed: running it again would repeat it.
        if (PostCommitError.is(error)) {
          return ConsumerStatus.ACK;
        }
        // An input that no longer admits work, as once intake stops, processed nothing: the queue keeps the delivery.
        if (InputUnavailableError.is(error)) {
          return ConsumerStatus.REQUEUE;
        }
      }

      const delayMs = retryDelaysMs[retries];

      if (delayMs === undefined) {
        return ConsumerStatus.DROP;
      }

      try {
        await setTimeout(delayMs, undefined, { signal: holding });
      } catch {
        return ConsumerStatus.REQUEUE;
      }
    }
  };

  const consumer = connection.createConsumer(
    {
      ...consumerOptions,
      lazy: true,
      noAck: false,
      requeue: false,
    },
    (delivery) => {
      const work = consume(delivery);
      active.add(work);
      return work.finally(() => active.delete(work));
    },
  );

  let releasing: Promise<void> | undefined;
  let starting = true;
  const ready = Promise.withResolvers<void>();

  const onReady = () => {
    starting = false;
    ready.resolve();
  };

  const onConsumerError = (error: unknown) => {
    if (starting) {
      ready.reject(error);
    } else {
      onError(error);
    }
  };

  const release = (): Promise<void> => {
    if (releasing === undefined) {
      signal.removeEventListener("abort", onAbort);
      consumer.off("error", lost);
      held.abort();
      const closing = consumer.close();
      // The native consumer may wait for a channel that only a new connection would give it. Once the connection is lost
      // only the admitted work is waited for; releasing the connection ends the consumer.
      const { promise: disconnected } = outage;
      releasing = Promise.race([
        closing,
        disconnected.then(async () => void (await Promise.allSettled(active))),
      ]).finally(unwatch);
    }
    return releasing;
  };

  const onAbort = () => {
    ready.reject(signal.reason);
    void release().catch(onError);
  };

  consumer.on("ready", onReady);
  consumer.on("error", onConsumerError);
  consumer.on("error", lost);
  const unwatch = watch.watch({
    lost() {
      lost();
      outage.resolve();
    },
    restored() {
      outage = Promise.withResolvers<void>();
    },
  });

  signal.addEventListener("abort", onAbort, { once: true });

  try {
    consumer.start();

    if (signal.aborted) {
      onAbort();
    }

    await ready.promise;
    signal.throwIfAborted();

    return { release };
  } catch (error) {
    try {
      await release();
    } catch (cleanup) {
      throw new AggregateError([error, cleanup], "RabbitMQ consumer startup and cleanup failed");
    }

    throw error;
  } finally {
    consumer.off("ready", onReady);
  }
}
