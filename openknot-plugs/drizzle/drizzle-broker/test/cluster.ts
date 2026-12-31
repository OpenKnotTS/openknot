import { success } from "@openknot-ts/behavior";
import { command, defaultUnitOfWork, listener, publisher, topic } from "@openknot-ts/flow";
import { brokerQueues, topicPlug } from "@openknot-ts/knot-broker";
import type { Definition, Requirement } from "@openknot-ts/wire";
import { composeModule, defineApplication, plug, runApplication } from "@openknot-ts/wire";

export const leaseMs = 700;
export const heartbeatMs = 200;

const { queuePublisher, queueListener } = brokerQueues({ roles: ["roles.audit"] });

/** What a database supplies to an instance: its Unit of Work and the stores over it. */
export interface Storage {
  readonly transaction: Requirement;
  readonly definitions: readonly Definition[];
}

/** One application instance: `create` publishes to the queue and the topic; `audit` handles the queue when given. */
export function application(
  { transaction, definitions }: Storage,
  audit?: (name: string, messageId: string | undefined) => unknown,
) {
  const events = publisher<{ readonly name: string }>();
  const changes = topic<string, { readonly name: string }>()({});
  const create = command<string>()({
    requirements: { events, changes },
    run: async (name, ctx) => {
      await ctx.events.publish({ name });
      await ctx.changes.publish("all", { name });
      return success();
    },
  });
  const onCreated = listener<{ readonly name: string }>()({
    requirements: {},
    run: async ({ name }, { trigger }) => {
      await audit?.(name, trigger.messageId);
      return success();
    },
  });
  const providers: Definition[] = [
    changes,
    create,
    ...definitions,
    plug({
      port: defaultUnitOfWork,
      requirements: { transaction },
      bind: ({ transaction }) => transaction as never,
    }),
    // A name is its key, or starts with it: "key:rest".
    queuePublisher({ topic: "roles", key: ({ name }) => name.split(":")[0]! }, events),
    topicPlug({ channel: (key) => key }, changes),
    ...(audit === undefined ? [] : [queueListener({ queue: "roles.audit" }, onCreated)]),
  ];
  return {
    changes,
    create,
    start: () =>
      runApplication(
        defineApplication({ modules: [composeModule({ providers: providers.map((source) => ({ source })) })] }),
        {
          stopOn: [],
          env: { BROKER_HOST: "127.0.0.1", BROKER_HEARTBEAT_MS: String(heartbeatMs), LOG_LEVEL: "error" },
        },
      ),
  };
}
