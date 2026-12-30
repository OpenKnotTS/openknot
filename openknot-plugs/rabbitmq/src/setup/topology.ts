import type { RabbitErrors, RabbitRole } from "./connection.ts";
import { rabbitErrors } from "./connection.ts";
import type { RabbitExchange, RabbitExchangeBinding, RabbitQueue, RabbitQueueBinding } from "./native.ts";
import { rabbitConnectionOf } from "./watch.ts";
import { resource, unit } from "@openknot-ts/wire";
import type { ConnectionWatch, ManagedResource, Provider, Requirements, ResolvedReferences } from "@openknot-ts/wire";
import type { Connection } from "rabbitmq-client";

export interface RabbitRoute {
  readonly exchange: string;
  readonly routingKey: string;
}

export interface RabbitDeclarations {
  readonly exchanges: readonly RabbitExchange[];
  readonly queues: readonly (RabbitQueue & { readonly queue: string })[];
  readonly routes: readonly RabbitRoute[];
  readonly queueBindings?: readonly RabbitQueueBinding[];
  readonly exchangeBindings?: readonly RabbitExchangeBinding[];
}

/** Applies the durable default and rejects duplicate names and references to undeclared exchanges or queues. */
export function rabbitDeclarations(options: RabbitDeclarations): RabbitDeclarations {
  const declarations = {
    exchanges: options.exchanges.map((entry) => ({ durable: true, ...entry })),
    queues: options.queues.map((entry) => ({ durable: true, ...entry })),
    routes: options.routes.map((entry) => ({ ...entry })),
    queueBindings: (options.queueBindings ?? []).map((entry) => ({ ...entry })),
    exchangeBindings: (options.exchangeBindings ?? []).map((entry) => ({ ...entry })),
  };

  const exchanges = new Set(declarations.exchanges.map((entry) => entry.exchange));
  const queues = new Set(declarations.queues.map((entry) => entry.queue));

  if (
    exchanges.size !== declarations.exchanges.length ||
    queues.size !== declarations.queues.length ||
    [...exchanges, ...queues].some((name) => name.length === 0)
  ) {
    throw new TypeError("Rabbit topology requires distinct nonempty exchange and queue names");
  }

  for (const route of declarations.routes) {
    if (route.exchange === "" ? !queues.has(route.routingKey) : !exchanges.has(route.exchange)) {
      throw new TypeError("Rabbit route references an undeclared exchange or default-exchange queue");
    }
  }

  for (const binding of declarations.queueBindings) {
    if (!exchanges.has(binding.exchange) || binding.queue === undefined || !queues.has(binding.queue)) {
      throw new TypeError("Rabbit queue binding references an undeclared exchange or queue");
    }
  }

  for (const binding of declarations.exchangeBindings) {
    if (!exchanges.has(binding.source) || !exchanges.has(binding.destination)) {
      throw new TypeError("Rabbit exchange binding references an undeclared exchange");
    }
  }

  return declarations;
}

/** An exclusive queue belongs to the connection that declares it, which is the one that consumes it. */
function withoutExclusive(declarations: RabbitDeclarations): RabbitDeclarations {
  const exclusive = new Set(declarations.queues.filter((entry) => entry.exclusive).map((entry) => entry.queue));
  return {
    ...declarations,
    queues: declarations.queues.filter((entry) => !exclusive.has(entry.queue)),
    queueBindings: (declarations.queueBindings ?? []).filter((entry) => !exclusive.has(entry.queue ?? "")),
  };
}

export interface RegisteredRabbitTopology<R extends Requirements = {}> {
  readonly connection: Connection;
  readonly watch: ConnectionWatch;
  /** What the topology was declared from, for bindings that select by the same settings. */
  readonly dependencies: ResolvedReferences<R>;
  readonly declarations: RabbitDeclarations;
  /** Hands a failure no caller receives to `rabbitErrors`. */
  readonly report: RabbitErrors;
}

/** The native connections a topology's selected bindings opened, for its health check. */
export const openedConnections = () => unit({ factory: (): Set<Connection> => new Set() });
export type OpenedConnections = ReturnType<typeof openedConnections>;

export type RabbitResource = Provider<ManagedResource<Connection>, never, "resource">;
type TopologyRequirements<C extends RabbitResource, R extends Requirements> = R & {
  readonly __rabbit: C;
  readonly __report: typeof rabbitErrors;
  readonly __opened: OpenedConnections;
};

export type RabbitTopologyResource<C extends RabbitResource = RabbitResource, R extends Requirements = {}> = Provider<
  ManagedResource<RegisteredRabbitTopology<R>>,
  ResolvedReferences<TopologyRequirements<C, R>>,
  "resource",
  TopologyRequirements<C, R>
>;

/** Resource identity binds registration and cleanup to the topology's consumers. */
export function registerRabbitTopology<C extends RabbitResource, R extends Requirements>(options: {
  readonly connection: C;
  readonly role: RabbitRole;
  readonly opened: OpenedConnections;
  readonly requirements: R;
  readonly declarations: (dependencies: ResolvedReferences<R>) => RabbitDeclarations;
}): RabbitTopologyResource<C, R> {
  return resource({
    requirements: {
      ...options.requirements,
      __rabbit: options.connection,
      __report: rabbitErrors,
      __opened: options.opened,
    } as TopologyRequirements<C, R>,
    async initialize(dependencies, { signal }) {
      const rabbit = dependencies.__rabbit as Connection;
      const fail = dependencies.__report as RabbitErrors;
      const opened = dependencies.__opened as Set<Connection>;
      const declared = options.declarations(dependencies);
      const declarations = options.role === "publishing" ? withoutExclusive(declared) : declared;
      let closing = false;
      async function declare() {
        const channel = await rabbit.acquire();
        const abort = () => {
          void channel.close().catch(fail);
        };

        signal.addEventListener("abort", abort, { once: true });

        try {
          signal.throwIfAborted();

          for (const exchange of declarations.exchanges) {
            await channel.exchangeDeclare(exchange);
          }

          for (const queue of declarations.queues) {
            await channel.queueDeclare(queue);
          }

          for (const binding of declarations.exchangeBindings ?? []) {
            await channel.exchangeBind(binding);
          }

          for (const binding of declarations.queueBindings ?? []) {
            await channel.queueBind(binding);
          }

          signal.throwIfAborted();
        } finally {
          signal.removeEventListener("abort", abort);
          await channel.close();
        }
      }

      let pending = Promise.resolve();

      const recover = () => {
        if (!closing) {
          pending = pending.then(declare, declare);
          void pending.catch(fail);
        }
      };

      rabbit.on("connection", recover);

      try {
        await declare();
      } catch (error) {
        closing = true;
        rabbit.off("connection", recover);
        await Promise.allSettled([pending]);
        throw error;
      }

      opened.add(rabbit);
      return {
        value: { connection: rabbit, watch: rabbitConnectionOf(rabbit), dependencies, declarations, report: fail },
        async release() {
          opened.delete(rabbit);
          closing = true;
          rabbit.off("connection", recover);
          await Promise.allSettled([pending]);
        },
      };
    },
  });
}
