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
}

export type RabbitListenerBinding<
  I,
  R extends Requirements,
  O extends InputResult,
  C extends RabbitResource = RabbitResource,
  D extends Requirements = {},
> = Plug<Listener<I, R, O>, { readonly topology: RabbitTopologyResource<C, D> }>;

/** The declared queue the config names, or the only one when it names none. */
export function selectRabbitQueue(declarations: RabbitDeclarations, config: { readonly queue: string } | undefined) {
  const queue =
    config === undefined && declarations.queues.length === 1
      ? declarations.queues[0]
      : declarations.queues.find((entry) => entry.queue === config?.queue);

  if (queue === undefined) {
    throw new TypeError("Select a declared Rabbit queue when the topology has multiple queues");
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
      const { declarations, dependencies, connection, report } = context.topology;
      const config = configure(dependencies);
      const queue = selectRabbitQueue(declarations, config);
      const { schema, ...consumerOptions }: RabbitListenerConfig<unknown> = config ?? { queue: queue.queue };

      return rabbitmqListener(
        {
          connection,
          consumer: {
            ...consumerOptions,
            queueOptions: { ...queue },
            exchanges: [...declarations.exchanges],
            queueBindings: (declarations.queueBindings ?? []).filter((binding) => binding.queue === queue.queue),
            exchangeBindings: [...(declarations.exchangeBindings ?? [])],
            qos: { prefetchCount: 8, ...consumerOptions.qos },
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
          failurePolicy(failure) {
            // Flow logs every failure of an execution it ran; only a message it never received is reported here.
            if (failure.kind === "decode") {
              report(failure.error, {
                "messaging.destination.name": queue.queue,
                ...(failure.delivery.messageId === undefined
                  ? {}
                  : { "messaging.message.id": failure.delivery.messageId }),
              });
            }
            return failure.kind === "post-commit" ? "ack" : "reject";
          },
          onError: report,
        },
        context,
      );
    },
  });
}
