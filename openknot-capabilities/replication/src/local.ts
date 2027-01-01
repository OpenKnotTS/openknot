import type { ReplicationChannel, ReplicationMessage } from "./contracts.ts";
import { replicationChannel } from "./contracts.ts";
import type { InstanceDeclaration, InstanceOwner } from "./instance.ts";
import {
  createInstance,
  decorations,
  instanceReader,
  memberNames,
  membersOf,
  reportFailure,
  startupWork,
} from "./instance.ts";
import type { ReaderDefinition } from "@openknot-ts/behavior";
import type { LayerStop } from "@openknot-ts/cache/layers";
import { keyOf, layerStartup, pagesOf, storeWaits } from "@openknot-ts/cache/layers";
import type { UnattendedFailures } from "@openknot-ts/error-reporting";
import { unattendedFailures } from "@openknot-ts/error-reporting/wire";
import type { CommittedChange, EntityKey, UnitOfWorkChanges } from "@openknot-ts/flow/wire";
import { unitOfWorkChanges } from "@openknot-ts/flow/wire";
import { healthCheck } from "@openknot-ts/health";
import type { Tracing } from "@openknot-ts/tracing";
import { trace } from "@openknot-ts/tracing/wire";
import type { PlugDefinition, Requirements, ResolvedReferences } from "@openknot-ts/wire";
import { optional, unit } from "@openknot-ts/wire";
import { randomUUID } from "node:crypto";

interface Source {
  readonly load: () => unknown;
  readonly byId: (id: EntityKey) => unknown;
}

interface LocalReplica extends InstanceOwner {
  healthy(): boolean;
  start(source: Source): Promise<{ readonly first: Promise<void>; readonly stop: LayerStop }>;
  rebuild(): Promise<void>;
}

/** How many changed states an instance reads at once, so that a large commit leaves its database pool to the requests. */
const refreshesAtOnce = 4;

/** Runs at most `size` pieces of work at once, the others in the order that they came. */
function inTurns(size: number) {
  const waiting: (() => void)[] = [];
  let free = size;

  return async <T>(work: () => T | PromiseLike<T>): Promise<T> => {
    if (free > 0) {
      free--;
    } else {
      await new Promise<void>((resolve) => waiting.push(resolve));
    }

    try {
      return await work();
    } finally {
      const next = waiting.shift();

      if (next === undefined) {
        free++;
      } else {
        next();
      }
    }
  };
}

/**
 * A replication of an instance layer alone: it loads from the source, and each commit tells the other instances which
 * states to read from there again.
 */
export function localReplication(source: PlugDefinition, options: InstanceDeclaration) {
  const { entity, load } = options;
  const byIdReader = membersOf(options.port).byId;

  if (typeof entity !== "string" || entity.length === 0 || load === undefined) {
    throw new TypeError(
      "A replication without a distributed layer names the entity and the load of its instance layer",
    );
  }

  if (byIdReader === undefined) {
    throw new TypeError("An instance layer without a distributed one reads a changed state through a byId reader");
  }

  function createReplica(
    context: UnitOfWorkChanges,
    channel: ReplicationChannel,
    tracing: Tracing | undefined,
    failures: UnattendedFailures,
    dependencies: ResolvedReferences<Requirements>,
  ): LocalReplica {
    const origin = randomUUID();
    const { outside, pending, background } = startupWork();
    const refreshes = inTurns(refreshesAtOnce);
    const reads = storeWaits(undefined);
    const channelWaits = storeWaits(undefined);

    let below: Source | undefined;
    let stopped = false;
    let channelLost = false;
    let publishing = false;
    /** A failure was reported and nothing has made up for it yet. */
    let failing = false;
    /** What the other instances were not told yet: the ids to read again, or that everything is. */
    let stale = new Map<string, EntityKey>();
    let everything = false;

    const serving = () => below !== undefined && !stopped && !channelLost;
    const owed = () => everything || stale.size > 0;

    /** The source's answer, or undefined once the instance stops: a late result or failure goes nowhere. */
    async function untilStopped<T>(read: () => Promise<T>): Promise<T | undefined> {
      return stopped ? undefined : reads.until(read(), false);
    }

    const instance = createInstance(
      entity!,
      options,
      dependencies,
      {
        get: (id, wanted) => refreshes(() => (wanted() ? below?.byId(id) : undefined)),
        async *pages() {
          yield* pagesOf(await untilStopped(async () => below?.load()), untilStopped, undefined);
        },
      },
      report,
      outside,
    );

    function report(error: unknown): void {
      if (!failing) {
        failing = true;
        reportFailure(tracing, failures, entity!, error);
      }
    }

    function settle(): void {
      if (serving() && !instance.failed && !instance.disabledAll && !owed()) {
        failing = false;
      }
    }

    async function reload(): Promise<void> {
      if (serving()) {
        await instance.reload();
        settle();
      }
    }

    /** One publish at a time; a failed one leaves its ids owed to the next event. */
    async function tell(): Promise<void> {
      if (publishing) {
        return;
      }

      publishing = true;

      try {
        while (owed()) {
          const all = everything;
          const sent = stale;
          everything = false;
          stale = new Map();

          try {
            await channel.publish(
              all
                ? { type: "clear", origin, keyspace: entity! }
                : { type: "stale", origin, keyspace: entity!, ids: [...sent.values()] },
            );
          } catch (error) {
            everything ||= all;
            stale = new Map([...sent, ...stale]);
            throw error;
          }
        }

        settle();
      } finally {
        publishing = false;
      }
    }

    function flush(): void {
      if (owed() && !publishing) {
        void background(tell, report);
      }
    }

    function recheck(): void {
      flush();

      if (instance.failed && serving()) {
        void background(reload, report);
      }
    }

    function receive(message: ReplicationMessage): void {
      if (!serving() || message.origin === origin || message.keyspace !== entity) {
        return;
      }

      if (message.type === "stale") {
        instance.refresh(message.ids);
      } else if (message.type === "clear") {
        void background(reload, report);
      }
    }

    context.subscribe({
      recorded: () => undefined,
      settled: () => undefined,
      committed(committed: readonly CommittedChange[]) {
        const ids = committed.filter((change) => change.entity === entity).map((change) => change.id);

        if (ids.length === 0) {
          return;
        }

        if (serving()) {
          instance.refresh(ids);
        }

        for (const id of ids) {
          stale.set(keyOf(id), id);
        }

        recheck();
      },
    });

    return {
      instance,
      recheck,
      healthy: () => !failing && !channelLost,
      lose(error) {
        report(error);
        instance.clear();
        instance.failed = true;
      },
      async start(source) {
        // Subscribed before the load, so a change that the load misses is heard.
        const subscription = await channel.subscribe({
          message: receive,
          lost() {
            channelLost = true;
            instance.clear();

            if (stopped) {
              channelWaits.release();
            }
          },
          restored() {
            channelLost = false;
            flush();
            void background(reload, report);
          },
        });
        below = source;

        return {
          first: background(reload, report),
          /** Commands may still run and commit afterwards; the other instances are told of those too. */
          async stop() {
            flush();
            stopped = true;
            instance.halt();
            reads.release();

            // A native client may hold a call on a lost channel until it reconnects.
            await channelWaits.until(
              subscription.close().then(() => Promise.allSettled(pending)),
              channelLost,
            );
          },
        };
      },
      rebuild() {
        everything = true;
        flush();
        return background(reload, report);
      },
    };
  }

  /** Built at startup, so the layer follows every commit from the first one. */
  const replica = unit({
    requirements: {
      ...options.requirements,
      __changes: unitOfWorkChanges,
      __channel: replicationChannel,
      __trace: optional(trace),
      __failures: unattendedFailures,
    } as Requirements,
    factory: ({ __changes, __channel, __trace, __failures, ...dependencies }: Record<string, unknown>) =>
      createReplica(
        __changes as UnitOfWorkChanges,
        __channel as ReplicationChannel,
        __trace as Tracing | undefined,
        __failures as UnattendedFailures,
        dependencies as ResolvedReferences<Requirements>,
      ),
  });

  const layer = Object.freeze({});
  const names = memberNames(options.port);
  const readers = new Set<ReaderDefinition>([...names.keys(), load]);

  return Object.freeze({
    source,
    ...decorations(replica, readers, "instance", layer, instanceReader(names, entity, options.include !== undefined)),
    startup: layerStartup({
      layer,
      requirements: { replica } as Requirements,
      reads: [load, byIdReader],
      start: async ({ replica: state }, below) => {
        const { first, stop } = await (state as LocalReplica).start({
          load: below(load) as () => unknown,
          byId: below(byIdReader) as (id: EntityKey) => unknown,
        });

        if (options.startup === "blocking") {
          await first;
        }

        return stop;
      },
    }),
    rebuild: unit({
      requirements: { replica },
      factory:
        ({ replica: state }) =>
        () =>
          state.rebuild(),
    }),
    health: healthCheck({
      name: `${entity}-replication`,
      requirements: { replica } as Requirements,
      check: async ({ replica: state }) => ((state as LocalReplica).healthy() ? "up" : "down"),
    }),
  });
}
