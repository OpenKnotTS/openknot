import type {
  RabbitDeclarations,
  RabbitResource,
  RabbitTopologyResource,
  RegisteredRabbitTopology,
} from "../setup/topology.ts";
import { rabbitmqListener } from "./listener.ts";
import type { InputPortDefinition, InputResult, Listener } from "@openknot-ts/flow";
import { plug } from "@openknot-ts/wire";
import type { Plug, Requirements, ResolvedReferences } from "@openknot-ts/wire";
import type { StandardSchemaV1 } from "@standard-schema/spec";
import type { ConsumerProps } from "rabbitmq-client";

export interface RabbitListenerConfig<Message> extends Omit<
  ConsumerProps,
  "queue" | "queueOptions" | "exchanges" | "queueBindings" | "exchangeBindings" | "lazy" | "noAck" | "requeue"
> {
  readonly queue: string;
  readonly schema?: StandardSchemaV1<unknown, Message>;
  /**
   * The wait before each retry of a failed execution, 1, 2, 4, 8 and 16 seconds by default; `[]` retries nothing. The
   * delivery keeps its place in the prefetch meanwhile.
   */
  readonly retryDelaysMs?: readonly number[];
  /**
   * `false` accepts a queue declared without `x-dead-letter-exchange`: a message that cannot be processed is discarded,
   * unless a policy of the broker dead-letters it.
   */
  readonly deadLetter?: false;
}

const defaultRetryDelaysMs = [1_000, 2_000, 4_000, 8_000, 16_000];

export type RabbitListenerBinding<
  I,
  R extends Requirements,
  O extends InputResult,
  C extends RabbitResource = RabbitResource,
  D extends Requirements = {},
> = Plug<Listener<I, R, O>, { readonly topology: RabbitTopologyResource<C, D> }>;

/** The declared queue the config names, or the only one when it names none; it says where failed messages go. */
export function selectRabbitQueue(
  declarations: RabbitDeclarations,
  config: Pick<RabbitListenerConfig<unknown>, "queue" | "deadLetter"> | undefined,
) {
  const queue =
    config === undefined && declarations.queues.length === 1
      ? declarations.queues[0]
      : declarations.queues.find((entry) => entry.queue === config?.queue);

  if (queue === undefined) {
    throw new TypeError("Select a declared Rabbit queue when the topology has multiple queues");
  }

  if (queue.arguments?.["x-dead-letter-exchange"] === undefined && config?.deadLetter !== false) {
    throw new TypeError(
      `Rabbit queue "${queue.queue}" would lose the messages its listener cannot process: declare its "x-dead-letter-exchange", or accept it with deadLetter: false`,
    );
  }

  return queue;
}

/** Internal binding constructor used by the topology-bound public API. */
export function bindRabbitListener<
  I,
  R extends Requirements,
  O extends InputResult,
  C extends RabbitResource,
  D extends Requirements,
>(
  topology: RabbitTopologyResource<C, D>,
  configure: (dependencies: ResolvedReferences<D>) => RabbitListenerConfig<NoInfer<I>> | undefined,
  port: Listener<I, R, O>,
): RabbitListenerBinding<I, R, O, C, D>;

export function bindRabbitListener(
  topology: RabbitTopologyResource,
  configure: (dependencies: RegisteredRabbitTopology["dependencies"]) => RabbitListenerConfig<unknown> | undefined,
  port: InputPortDefinition,
): Plug<InputPortDefinition, { readonly topology: RabbitTopologyResource }> {
  return plug({
    port,
    requirements: { topology },
    bind: (context) => {
      const { declarations, dependencies, connection, watch, report } = context.topology;
      const config = configure(dependencies);
      const queue = selectRabbitQueue(declarations, config);
      const {
        schema,
        retryDelaysMs = defaultRetryDelaysMs,
        deadLetter: _,
        ...consumerOptions
      }: RabbitListenerConfig<unknown> = config ?? { queue: queue.queue };

      // Node timers accept at most a signed 32-bit number of milliseconds.
      if (retryDelaysMs.some((delay) => !Number.isSafeInteger(delay) || delay < 0 || delay > 2_147_483_647)) {
        throw new TypeError("Rabbit retry delays must be nonnegative signed 32-bit integers");
      }

      return rabbitmqListener(
        {
          connection,
          watch,
          consumer: {
            ...consumerOptions,
            queueOptions: { ...queue },
            exchanges: [...declarations.exchanges],
            queueBindings: (declarations.queueBindings ?? []).filter((binding) => binding.queue === queue.queue),
            exchangeBindings: [...(declarations.exchangeBindings ?? [])],
            // Fewer deliveries than the listener's concurrency would leave some of it idle.
            qos: { prefetchCount: Math.max(8, consumerOptions.concurrency ?? 0), ...consumerOptions.qos },
          },
          async decode({ body }) {
            const value: unknown = Buffer.isBuffer(body) ? JSON.parse(body.toString("utf8")) : body;

            if (schema === undefined) {
              return value;
            }

            const result = await schema["~standard"].validate(value);

            if (result.issues !== undefined) {
              throw new TypeError("Rabbit message failed schema validation", { cause: result.issues });
            }

            return result.value;
          },
          retryDelaysMs,
          // Flow logs every failure of an execution it ran; only a message it never received is reported here.
          onError: (error, delivery) =>
            report(
              error,
              delivery && {
                "messaging.destination.name": queue.queue,
                ...(delivery.messageId === undefined ? {} : { "messaging.message.id": delivery.messageId }),
              },
            ),
        },
        context,
      );
    },
  });
}
