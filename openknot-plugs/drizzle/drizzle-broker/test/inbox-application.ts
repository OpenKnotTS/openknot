import type { Storage } from "./cluster.ts";
import { heartbeatMs } from "./cluster.ts";
import { success } from "@openknot-ts/behavior";
import type { UowCommitted } from "@openknot-ts/flow";
import { command, defaultUnitOfWork, hook, listener, publisher, unitOfWork } from "@openknot-ts/flow";
import type {} from "@openknot-ts/flow/wire";
import { inbox } from "@openknot-ts/inbox";
import { brokerQueues } from "@openknot-ts/knot-broker";
import type { Definition } from "@openknot-ts/wire";
import { composeModule, defineApplication, plug, runApplication } from "@openknot-ts/wire";

interface Named {
  readonly name: string;
}

const { queuePublisher, queueListener } = brokerQueues({ roles: ["roles.audit"], audits: ["audits.count"] });

export interface Roles {
  /** Handles the queue's events through an inbox; its work is an event of its own, stored in the same transaction. */
  readonly audit?: { readonly working: (name: string) => void; readonly committed?: () => void };
  /** Receives what the audits of all instances stored. */
  readonly count?: (name: string) => void;
}

/** One application instance: `create` publishes an event, which an inbox handles where `audit` is given. */
export function inboxApplication({ transaction, definitions }: Storage, { audit, count }: Roles) {
  const events = publisher<Named>();
  const audits = publisher<Named>();
  const create = command<string>()({
    requirements: { events },
    run: async (name, ctx) => {
      await ctx.events.publish({ name });
      return success();
    },
  });
  const afterCommit = hook<UowCommitted>()({
    run: () => {
      audit?.committed?.();
      return success();
    },
  });
  const work = unitOfWork({ hooks: { afterCommit: [afterCommit] } });
  const record = command<Named>()({
    unitOfWork: work,
    requirements: { audits },
    run: async (event, ctx) => {
      await ctx.audits.publish(event);
      audit?.working(event.name);
      return success();
    },
  });
  const onCreated = inbox({ name: "audit", handler: record });
  const onAudited = listener<Named>()({
    requirements: {},
    run: ({ name }) => {
      count?.(name);
      return success();
    },
  });
  const providers: Definition[] = [
    create,
    ...definitions,
    ...[defaultUnitOfWork, work].map((port) =>
      plug({ port, requirements: { transaction }, bind: ({ transaction }) => transaction as never }),
    ),
    queuePublisher({ topic: "roles" }, events),
    queuePublisher({ topic: "audits" }, audits),
    ...(audit === undefined ? [] : [queueListener({ queue: "roles.audit" }, onCreated)]),
    ...(count === undefined ? [] : [queueListener({ queue: "audits.count" }, onAudited)]),
  ];
  return {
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
