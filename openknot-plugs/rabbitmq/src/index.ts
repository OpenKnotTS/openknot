import "@openknot-ts/flow/wire";
import { bindRabbitListener, selectRabbitQueue } from "./listener/managed.ts";
import type { RabbitListenerBinding, RabbitListenerConfig } from "./listener/managed.ts";
import { bindRabbitPublisher, selectRabbitRoute } from "./publisher/managed.ts";
import type { RabbitPublisherBinding, RabbitPublisherConfig } from "./publisher/managed.ts";
import { rabbit } from "./setup/connection.ts";
import type { RabbitConnections } from "./setup/connection.ts";
import type { RabbitExchange, RabbitExchangeBinding, RabbitQueue, RabbitQueueBinding } from "./setup/native.ts";
import { openedConnections, rabbitDeclarations, registerRabbitTopology } from "./setup/topology.ts";
import type {
  OpenedConnections,
  RabbitDeclarations,
  RabbitRoute,
  RabbitTopologyResource,
  RabbitResource,
} from "./setup/topology.ts";
import type { InputResult, Listener, Publisher } from "@openknot-ts/flow";
import type { HealthCheckDefinition } from "@openknot-ts/health";
import { healthCheck } from "@openknot-ts/health";
import type { ConnectionWatch, Provider, Requirements, ResolvedReferences } from "@openknot-ts/wire";
import { unit } from "@openknot-ts/wire";

type NamedQueue = RabbitQueue & { readonly queue: string };

type QueueBinding<E extends string, Q extends string> = Omit<RabbitQueueBinding, "exchange" | "queue"> & {
  readonly exchange: E;
  readonly queue: Q;
};

type ExchangeBinding<E extends string> = Omit<RabbitExchangeBinding, "source" | "destination"> & {
  readonly source: E;
  readonly destination: E;
};

type Route<E extends string, Q extends string> =
  | { readonly exchange: E; readonly routingKey: string }
  | { readonly exchange: ""; readonly routingKey: Q };

/** One of the topology's connections as the neutral `{ watch }` shape, for what must act when the broker is back. */
export type RabbitConnectionUnit<C extends RabbitResource = RabbitResource, D extends Requirements = {}> = Provider<
  ConnectionWatch,
  ResolvedReferences<{ readonly topology: RabbitTopologyResource<C, D> }>,
  "unit",
  { readonly topology: RabbitTopologyResource<C, D> }
>;

type DefaultRabbit = typeof rabbit.consuming;

export interface RabbitHealthOptions {
  readonly name?: string;
  readonly timeoutMs?: number;
}

interface RabbitTopologyConnection<C extends RabbitResource, D extends Requirements> {
  readonly rabbitNativeConnection: RabbitConnections<C>;
  readonly rabbitConnection: RabbitConnections<RabbitConnectionUnit<C, D>>;
  /** Up while every connection that a selected binding opened is ready; down while one is lost or blocked. */
  rabbitHealthCheck(options?: RabbitHealthOptions): HealthCheckDefinition<{ readonly opened: OpenedConnections }>;
}

export interface RabbitTopology<
  Q extends string,
  P extends RabbitRoute,
  C extends RabbitResource = DefaultRabbit,
> extends RabbitTopologyConnection<C, {}> {
  rabbitListener<I, R extends Requirements, O extends InputResult>(
    config: (Omit<RabbitListenerConfig<NoInfer<I>>, "queue"> & { readonly queue: Q }) | undefined,
    port: Listener<I, R, O>,
  ): RabbitListenerBinding<I, R, O, C>;
  rabbitListener<I, R extends Requirements, O extends InputResult>(
    port: Listener<I, R, O>,
  ): RabbitListenerBinding<I, R, O, C>;
  rabbitPublisher<Message>(
    config: (P & Omit<RabbitPublisherConfig<NoInfer<Message>>, keyof RabbitRoute>) | undefined,
    port: Publisher<Message>,
  ): RabbitPublisherBinding<Message, C>;
  rabbitPublisher<Message>(port: Publisher<Message>): RabbitPublisherBinding<Message, C>;
}

/** A topology declared at startup: its bindings select by the dependencies it was declared from. */
export interface ConfiguredRabbitTopology<
  D extends Requirements,
  C extends RabbitResource = DefaultRabbit,
> extends RabbitTopologyConnection<C, D> {
  rabbitListener<I, R extends Requirements, O extends InputResult>(
    configure: (dependencies: ResolvedReferences<D>) => RabbitListenerConfig<NoInfer<I>>,
    port: Listener<I, R, O>,
  ): RabbitListenerBinding<I, R, O, C, D>;
  rabbitListener<I, R extends Requirements, O extends InputResult>(
    port: Listener<I, R, O>,
  ): RabbitListenerBinding<I, R, O, C, D>;
  rabbitPublisher<Message>(
    configure: (dependencies: ResolvedReferences<D>) => RabbitPublisherConfig<NoInfer<Message>>,
    port: Publisher<Message>,
  ): RabbitPublisherBinding<Message, C, D>;
  rabbitPublisher<Message>(port: Publisher<Message>): RabbitPublisherBinding<Message, C, D>;
}

interface ConfiguredOptions<D extends Requirements> {
  readonly requirements: D;
  readonly declare: (dependencies: ResolvedReferences<D>) => RabbitDeclarations;
}

export function rabbitTopology<const D extends Requirements, const C extends RabbitResource = DefaultRabbit>(
  options: ConfiguredOptions<D> & { readonly connection?: RabbitConnections<C> },
): ConfiguredRabbitTopology<D, C>;

export function rabbitTopology<
  const E extends readonly RabbitExchange[],
  const Q extends readonly NamedQueue[],
  const P extends readonly RabbitRoute[],
  const C extends RabbitResource = DefaultRabbit,
>(options: {
  readonly exchanges: E;
  readonly queues: Q;
  readonly routes: P & readonly Route<NoInfer<E[number]["exchange"]>, NoInfer<Q[number]["queue"]>>[];
  readonly queueBindings?: readonly QueueBinding<NoInfer<E[number]["exchange"]>, NoInfer<Q[number]["queue"]>>[];
  readonly exchangeBindings?: readonly ExchangeBinding<NoInfer<E[number]["exchange"]>>[];
  readonly connection?: RabbitConnections<C>;
}): RabbitTopology<Q[number]["queue"], P[number], C>;

export function rabbitTopology(
  options: (ConfiguredOptions<Requirements> | RabbitDeclarations) & {
    readonly connection?: RabbitConnections<RabbitResource>;
  },
): unknown {
  const connection = options.connection ?? rabbit;
  const opened = openedConnections();
  const registered = <D extends Requirements>(
    requirements: D,
    declarations: (dependencies: ResolvedReferences<D>) => RabbitDeclarations,
  ) => ({
    consuming: registerRabbitTopology({
      connection: connection.consuming,
      role: "consuming",
      opened,
      requirements,
      declarations,
    }),
    publishing: registerRabbitTopology({
      connection: connection.publishing,
      role: "publishing",
      opened,
      requirements,
      declarations,
    }),
  });

  if ("declare" in options) {
    const topology = registered(options.requirements, (dependencies) =>
      rabbitDeclarations(options.declare(dependencies)),
    );

    return Object.freeze({
      ...connectionMembers(connection, topology, opened),
      rabbitListener: (...args: BindingArguments<Configure<RabbitListenerConfig<unknown>>, AnyListener>) => {
        const [configure, port] = bindingArguments(args);
        return bindRabbitListener(topology.consuming, configure ?? (() => undefined), port);
      },
      rabbitPublisher: (...args: BindingArguments<Configure<RabbitPublisherConfig>, Publisher<unknown>>) => {
        const [configure, port] = bindingArguments(args);
        return bindRabbitPublisher(topology.publishing, configure ?? (() => undefined), port);
      },
    });
  }

  const declarations = rabbitDeclarations(options);
  const topology = registered({}, () => declarations);

  // The names are known here, so a wrong selection fails where it is written instead of at startup.
  return Object.freeze({
    ...connectionMembers(connection, topology, opened),
    rabbitListener: (...args: BindingArguments<RabbitListenerConfig<unknown>, AnyListener>) => {
      const [config, port] = bindingArguments(args);
      selectRabbitQueue(declarations, config);
      return bindRabbitListener(topology.consuming, () => config, port);
    },
    rabbitPublisher: (...args: BindingArguments<RabbitPublisherConfig, Publisher<unknown>>) => {
      const [config, port] = bindingArguments(args);
      selectRabbitRoute(declarations, config);
      return bindRabbitPublisher(topology.publishing, () => config, port);
    },
  });
}

type AnyListener = Listener<unknown, Requirements, InputResult>;
type Configure<Config> = (dependencies: ResolvedReferences<Requirements>) => Config;
type BindingArguments<Config, Port> = [port: Port] | [config: Config | undefined, port: Port];

function bindingArguments<Config, Port>(args: BindingArguments<Config, Port>): [Config | undefined, Port] {
  return args.length === 1 ? [undefined, args[0]] : args;
}

function connectionMembers<C extends RabbitResource, D extends Requirements>(
  connection: RabbitConnections<C>,
  registered: RabbitConnections<RabbitTopologyResource<C, D>>,
  opened: OpenedConnections,
): RabbitTopologyConnection<C, D> {
  const watched = (topology: RabbitTopologyResource<C, D>): RabbitConnectionUnit<C, D> =>
    unit({
      requirements: { topology },
      factory: ({ topology }) => topology.watch,
    });
  return {
    rabbitNativeConnection: connection,
    rabbitConnection: Object.freeze({
      consuming: watched(registered.consuming),
      publishing: watched(registered.publishing),
    }),
    rabbitHealthCheck: (options = {}) =>
      healthCheck({
        name: options.name ?? "rabbitmq",
        requirements: { opened },
        ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
        check: async ({ opened }) => ([...opened].every((connection) => connection.ready) ? "up" : "down"),
      }),
  };
}

export type { RabbitListenerBinding, RabbitListenerConfig } from "./listener/managed.ts";
export type { RabbitConsumerConnection, RabbitDelivery, RabbitNativeConsumer } from "./listener/native.ts";
export type { RabbitPublisherBinding, RabbitPublisherConfig } from "./publisher/managed.ts";
export type { RabbitEnvelope, RabbitNativePublisher, RabbitPublisherConnection } from "./publisher/native.ts";
export { rabbit, rabbitClient, rabbitErrors } from "./setup/connection.ts";
export type { RabbitConnections, RabbitErrors } from "./setup/connection.ts";
export type { RabbitDeclarations, RabbitResource, RabbitRoute, RabbitTopologyResource } from "./setup/topology.ts";
export { rabbitConnectionOf } from "./setup/watch.ts";
