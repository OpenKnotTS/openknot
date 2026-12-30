import type { RabbitDeclarations, RabbitResource, RabbitRoute, RabbitTopologyResource } from "../setup/topology.ts";
import { rabbitmqPublisher } from "./publisher.ts";
import type { RabbitPublisher } from "./publisher.ts";
import type { Publisher, PublishOptions } from "@openknot-ts/flow";
import type { BrokerPlug } from "@openknot-ts/flow/wire";
import { plug, resource } from "@openknot-ts/wire";
import type { ManagedResource, Provider, Requirements, ResolvedReferences } from "@openknot-ts/wire";
import type { HeaderFields, PublisherProps, Publisher as NativePublisher } from "rabbitmq-client";

/** AMQP fields of a message; its id is given with it, as `publish(message, { messageId })`. */
type MessageProperties = Omit<HeaderFields, "messageId">;

export interface RabbitPublisherConfig<Message = unknown> extends RabbitRoute {
  /** How long a publication waits for the broker to accept and confirm it. 20 seconds by default. */
  readonly confirmTimeoutMs?: number;
  readonly properties?: MessageProperties | ((message: Message, options: PublishOptions) => MessageProperties);
  readonly publisher?: Omit<PublisherProps, "confirm" | "exchanges" | "queues" | "queueBindings" | "exchangeBindings">;
  readonly configure?: (publisher: NativePublisher) => void;
}

type Sending<Message, C extends RabbitResource, D extends Requirements> = Provider<
  ManagedResource<RabbitPublisher<Message>>,
  ResolvedReferences<{ readonly topology: RabbitTopologyResource<C, D> }>,
  "resource",
  { readonly topology: RabbitTopologyResource<C, D> }
>;
export type RabbitPublisherBinding<
  Message,
  C extends RabbitResource = RabbitResource,
  D extends Requirements = {},
> = BrokerPlug<Message, { readonly sending: Sending<Message, C, D>; readonly topology: RabbitTopologyResource<C, D> }>;

/** The declared route the config names, or the only one when it names none. */
export function selectRabbitRoute(declarations: RabbitDeclarations, config: RabbitRoute | undefined) {
  const route =
    config === undefined && declarations.routes.length === 1
      ? declarations.routes[0]
      : declarations.routes.find(
          (entry) => entry.exchange === config?.exchange && entry.routingKey === config.routingKey,
        );

  if (route === undefined) {
    throw new TypeError("Select a declared Rabbit publish route when the topology has multiple routes");
  }

  return route;
}

/** Internal binding constructor used by the topology-bound public API. */
export function bindRabbitPublisher<Message, C extends RabbitResource, D extends Requirements>(
  topology: RabbitTopologyResource<C, D>,
  configure: (dependencies: ResolvedReferences<D>) => RabbitPublisherConfig<Message> | undefined,
  port: Publisher<Message>,
): RabbitPublisherBinding<Message, C, D> {
  const sending = resource({
    requirements: { topology },
    initialize({ topology }) {
      const { connection, declarations, dependencies } = topology;
      const config = configure(dependencies);
      const route = selectRabbitRoute(declarations, config);
      return rabbitmqPublisher<Message>({
        connection,
        exchange: route.exchange,
        routingKey: route.routingKey,
        topology: {
          exchanges: [...declarations.exchanges],
          queues: [...declarations.queues],
          queueBindings: [...(declarations.queueBindings ?? [])],
          exchangeBindings: [...(declarations.exchangeBindings ?? [])],
        },
        encode(message) {
          const json = JSON.stringify(message);
          if (json === undefined) {
            throw new TypeError("Rabbit publications must be JSON values");
          }
          return Buffer.from(json);
        },
        properties: (message, execution) => ({
          durable: true,
          ...(typeof config?.properties === "function" ? config.properties(message, execution) : config?.properties),
          ...(execution.messageId === undefined ? {} : { messageId: execution.messageId }),
          contentType: "application/json",
        }),
        mandatory: true,
        ...(config?.confirmTimeoutMs === undefined ? {} : { confirmTimeoutMs: config.confirmTimeoutMs }),
        ...(config?.publisher === undefined ? {} : { publisher: config.publisher }),
        ...(config?.configure === undefined ? {} : { configure: config.configure }),
      });
    },
  });
  return plug({
    port,
    requirements: { sending, topology },
    bind: ({ sending, topology }) => ({ send: sending.publish, connection: topology.watch }),
  });
}
