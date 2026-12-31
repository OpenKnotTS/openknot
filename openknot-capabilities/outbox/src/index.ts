import type { UnattendedFailures } from "@openknot-ts/error-reporting";
import { unattendedFailures } from "@openknot-ts/error-reporting/wire";
import type { Broker, PublishOptions } from "@openknot-ts/flow";
import { isBroker, isPublisher } from "@openknot-ts/flow";
import type { BrokerPlug } from "@openknot-ts/flow/wire";
import { transactional, unitOfWorkChanges } from "@openknot-ts/flow/wire";
import type { Logger } from "@openknot-ts/logging";
import { logger } from "@openknot-ts/logging/wire";
import type { PropagationCarrier, Tracing } from "@openknot-ts/tracing";
import { trace } from "@openknot-ts/tracing/wire";
import type { CancellationOptions, Requirements } from "@openknot-ts/wire";
import { optional, plug, resource, unit } from "@openknot-ts/wire";
import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";

/** A publication stored with its change: `id` is also the message identity consumers receive. */
export interface OutboxRecord {
  readonly id: string;
  readonly name: string;
  /** Records of one name and lane are delivered in order, one owner at a time; lanes do not wait for each other. */
  readonly lane?: number;
  readonly message: unknown;
  readonly propagation?: PropagationCarrier | undefined;
}

/** A record as its owner receives it. */
export interface ClaimedRecord extends OutboxRecord {
  /** How many deliveries have failed so far. */
  readonly attempts: number;
}

/** A record whose deliveries keep failing; unless it is set aside, it holds back the later records of its lane. */
export interface StuckRecord {
  readonly id: string;
  readonly name: string;
  readonly attempts: number;
  readonly error: string | undefined;
  /** Whether it is no longer delivered, and holds back nothing, until it is retried or discarded. */
  readonly setAside: boolean;
}

/** Durable storage for outbox records, implemented by a store plug over the application's database. */
export interface OutboxStore {
  /** Stores records in the current Unit of Work's native transaction, and rejects outside one. */
  save(records: readonly OutboxRecord[]): Promise<void>;
  /**
   * Claims up to `limit` of the oldest records of a name's lane, by default `0`, for an owner, in insertion order,
   * unless another owner holds an unexpired claim on that lane. Claims expire by the database's clock.
   */
  claim(name: string, owner: string, limit: number, lane?: number): Promise<readonly ClaimedRecord[]>;
  /**
   * Extends the owner's claim on these records by a full lease, by the database's clock. False when any of them is no
   * longer claimed by that owner, as when its lease ended and another owner took the lane over.
   */
  renew(ids: readonly string[], owner: string): Promise<boolean>;
  /**
   * Who holds a name's lane, answered by one atomic read of the database's clock: `undefined` when the lane has no
   * pending record, `0` when it has some that no other owner holds, so a claim can take them now, and otherwise the
   * milliseconds until the last claim of another owner, or the wait after a failure, ends and the lane can be claimed.
   * Never a value a claim could contradict without another owner or a new record having intervened.
   */
  heldFor(name: string, owner: string, lane?: number): Promise<number | undefined>;
  /** The lanes of a name that have pending records, held or not. */
  lanes(name: string): Promise<readonly number[]>;
  /** Removes delivered records. */
  complete(ids: readonly string[]): Promise<void>;
  /**
   * Records a failed delivery and releases the owner's claim; a record another owner took over is left untouched. With
   * `waitMs`, no owner can claim the record's lane for that long.
   */
  attempted(id: string, owner: string, error: string, waitMs?: number): Promise<void>;
  /** Records a failed delivery and sets the owner's record aside: no claim takes it until it is retried. */
  setAside(id: string, owner: string, error: string): Promise<void>;
  /** Releases the owner's claims without counting an attempt; claims of other owners are left untouched. */
  release(ids: readonly string[], owner: string): Promise<void>;
  /** Records with at least `attempts` failed deliveries, of one name or all, also those set aside. */
  stuck(attempts: number, name?: string): Promise<readonly StuckRecord[]>;
  /**
   * Makes a failed record pending in its old place, without its failures and the wait after them; answers its name, if
   * it still exists.
   */
  retry(id: string): Promise<string | undefined>;
  /** Removes a record without delivering it. */
  discard(id: string): Promise<void>;
}

export const outboxStore = unit.contract<OutboxStore>();

/** Operations on undelivered records: what is stuck, retrying or discarding one, and delivering a name again now. */
export interface OutboxControl {
  stuck(attempts: number, name?: string): Promise<readonly StuckRecord[]>;
  retry(id: string): Promise<void>;
  discard(id: string): Promise<void>;
  deliver(name: string): void;
}

export interface OutboxDispatchers {
  /** Fails when the application already delivers the name. */
  register(name: string, deliver: () => void): void;
  deliver(name: string): void;
}

/** What delivers each name of the store in this application: `outbox()`, or a plug that reads the store itself. */
export const outboxDispatchers = unit({
  factory: (): OutboxDispatchers => {
    const names = new Map<string, () => void>();
    return Object.freeze({
      register(name: string, deliver: () => void) {
        if (names.has(name)) {
          throw new TypeError(`Outbox name '${name}' is declared more than once.`);
        }
        names.set(name, deliver);
      },
      deliver(name: string) {
        names.get(name)?.();
      },
    });
  },
});

export const outboxControl = unit({
  requirements: { store: outboxStore, dispatchers: outboxDispatchers },
  factory: ({ store, dispatchers }): OutboxControl =>
    Object.freeze({
      stuck: (attempts: number, name?: string) => store.stuck(attempts, name),
      async retry(id: string) {
        const name = await store.retry(id);
        if (name !== undefined) {
          dispatchers.deliver(name);
        }
      },
      discard: (id: string) => store.discard(id),
      deliver: (name: string) => dispatchers.deliver(name),
    }),
});

const reserved = ["outboxStore", "outboxTracing", "outboxLogger", "outboxFailures", "outboxDispatchers"];

/** The wait after a failed round doubles from the first to the second, until one ends well. */
const firstRetryMs = 2_000;
const lastRetryMs = 60_000;
/** How often a name without records is read, for what an instance that crashed left in it. */
const idleMs = 30_000;

export interface OutboxOptions<M, R extends Requirements> {
  /** Stable across deployments: a stored record finds its publisher by this name after a restart. */
  readonly name: string;
  /** The native plug, whose bind() returns a broker; the application lists `outbox()` in its place. */
  readonly plug: BrokerPlug<M, R>;
  /** Records claimed per round trip. Defaults to 100. */
  readonly batchSize?: number;
}

function jsonRoundTrip(message: unknown): unknown {
  // JSON.stringify writes NaN and Infinity as null, so the sent message would differ from the published one.
  const json = JSON.stringify(message, (_key, value: unknown) => {
    if (typeof value === "number" && !Number.isFinite(value)) {
      throw new TypeError("Outbox publications must be JSON values");
    }
    return value;
  });
  if (json === undefined) {
    throw new TypeError("Outbox publications must be JSON values");
  }
  return JSON.parse(json);
}

function describe(error: unknown): string {
  return error instanceof Error ? `${error.name}: ${error.message}` : String(error);
}

/**
 * Stores a port's publications with the change that published them and delivers them through the native plug after
 * commit, at least once and in order per name. The application lists `outbox()` in place of the native plug.
 */
export function outbox<M, R extends Requirements>(options: OutboxOptions<M, R>) {
  const { name, plug: native, batchSize = 100 } = options;

  if (typeof name !== "string" || name.length === 0) {
    throw new TypeError("outbox() requires a name.");
  }
  if (!isPublisher(native?.port)) {
    throw new TypeError("outbox() requires a publisher plug.");
  }
  if (!Number.isSafeInteger(batchSize) || batchSize < 1) {
    throw new TypeError("outbox() batchSize must be a positive integer.");
  }
  for (const key of reserved) {
    if (key in native.requirements) {
      throw new TypeError(`outbox() plug requirement '${key}' is reserved.`);
    }
  }

  const dispatcher = resource({
    requirements: {
      ...native.requirements,
      outboxStore,
      outboxTracing: optional(trace),
      outboxLogger: logger,
      outboxFailures: unattendedFailures,
      outboxDispatchers,
    } as Requirements,
    async initialize(dependencies) {
      const {
        outboxStore: store,
        outboxTracing: tracing,
        outboxLogger: log,
        outboxFailures: failures,
        outboxDispatchers: registry,
        ...requirements
      } = dependencies as Readonly<Record<string, unknown>> & {
        readonly outboxStore: OutboxStore;
        readonly outboxTracing: Tracing | undefined;
        readonly outboxLogger: Logger;
        readonly outboxFailures: UnattendedFailures;
        readonly outboxDispatchers: OutboxDispatchers;
      };
      const implementation = (native.bind as (context: object) => unknown)(Object.freeze(requirements));
      if (!isBroker(implementation)) {
        throw new TypeError(
          `outbox() '${name}' requires a plug whose bind() returns a broker's send() and connection.`,
        );
      }
      const broker: Broker<unknown> = implementation;
      const owner = randomUUID();
      // Deliveries start from commits; they run in the dispatcher's own context, not in the request that committed.
      const detached = AsyncLocalStorage.snapshot();
      let running: Promise<void> | undefined;
      let requested = false;
      let stopping = false;
      let connected = true;
      let timer: ReturnType<typeof setTimeout> | undefined;
      let failed = 0;
      let leaseMs: number | undefined;
      let inHand: AbortController | undefined;

      /** Sends a record, and gives it up once `limitMs` have passed or nothing is to wait for it any longer. */
      async function send(record: OutboxRecord, limitMs: number): Promise<void> {
        const sending = new AbortController();
        const { signal } = sending;
        const abandoned = Promise.withResolvers<never>();
        signal.addEventListener("abort", () => abandoned.reject(signal.reason), { once: true });
        const limit = setTimeout(
          () => sending.abort(new Error("The broker did not confirm the message while its claim lasted")),
          limitMs,
        );
        inHand = sending;
        try {
          await Promise.race([
            broker.send(
              record.message,
              Object.freeze({
                messageId: record.id,
                signal,
                ...(record.propagation === undefined ? {} : { propagation: record.propagation }),
                ...(tracing === undefined ? {} : { tracing }),
              }),
            ),
            abandoned.promise,
          ]);
        } finally {
          inHand = undefined;
          clearTimeout(limit);
        }
      }

      /** Stops waiting for the message in hand: its record stays, and leaves again under the same id. */
      const abandon = () => inHand?.abort(new Error("The application stopped before the broker confirmed the message"));

      const retryMs = () => Math.min(firstRetryMs * 2 ** failed++, lastRetryMs);

      /**
       * Sends the name's records in order until none is left, a send fails or the application stops, and answers how
       * long to wait before the name is read again. An empty claim asks the store who holds the name: nobody, so claim
       * again; another owner, so wait until its lease ends; no pending record, so the round is over.
       */
      async function drain(): Promise<number> {
        while (!stopping) {
          let heldSince = performance.now();
          const records = await store.claim(name, owner, batchSize);
          if (records.length === 0) {
            const held = await store.heldFor(name, owner);
            if (held === 0) {
              continue;
            }
            failed = 0;
            return held ?? idleMs;
          }
          // To any other owner, the store tells how long a claim lasts.
          leaseMs ||= await store.heldFor(name, `${owner}:lease`);
          for (const [index, record] of records.entries()) {
            const rest = records.slice(index + 1).map((each) => each.id);
            if (stopping) {
              await store.release([record.id, ...rest], owner);
              return idleMs;
            }
            try {
              await send(record, heldSince + (leaseMs ?? 0) - performance.now());
            } catch (error) {
              log.warn("openknot.outbox send failed", {
                "openknot.outbox.name": name,
                "openknot.outbox.record.id": record.id,
                error,
              });
              await store.attempted(record.id, owner, describe(error));
              await store.release(rest, owner);
              return retryMs();
            }
            failed = 0;
            // The next record's claim is renewed before this one is removed, so the name is held without a gap. Once
            // another owner took it over its records are no longer ours to send; claiming finds out who holds them.
            heldSince = performance.now();
            const ours = rest.length === 0 || (await store.renew(rest.slice(0, 1), owner));
            await store.complete([record.id]);
            if (!ours) {
              break;
            }
          }
        }
        return idleMs;
      }

      /**
       * Runs one round after the other while deliveries are requested, then sets the timer for the next one. A request
       * that arrives during a round, a failed one included, gets one more; no request can arrive between the last check
       * and the end, which are one step.
       */
      async function rounds(): Promise<void> {
        let waitMs = idleMs;
        while (requested && !stopping) {
          requested = false;
          try {
            waitMs = await drain();
          } catch (error) {
            failures({ error, source: "openknot.outbox", attributes: { "openknot.outbox.name": name } });
            waitMs = retryMs();
          }
        }
        running = undefined;
        if (!stopping) {
          timer = setTimeout(deliver, waitMs);
        }
      }

      function deliver(): void {
        if (stopping) {
          return;
        }
        clearTimeout(timer);
        requested = true;
        running ??= detached(rounds);
      }

      registry.register(name, deliver);
      const unwatch = broker.connection?.watch({
        lost: () => {
          connected = false;
          if (stopping) {
            abandon();
          }
        },
        restored: () => {
          connected = true;
          deliver();
        },
      });
      // Records a previous run left undelivered leave now, without waiting for new traffic.
      deliver();

      return {
        value: Object.freeze({ deliver }),
        async release({ signal }: CancellationOptions) {
          stopping = true;
          clearTimeout(timer);
          // A message in hand may still be confirmed, unless its connection is lost or the shutdown's limit has passed.
          signal.addEventListener("abort", abandon, { once: true });
          if (!connected || signal.aborted) {
            abandon();
          }
          await running;
          signal.removeEventListener("abort", abandon);
          unwatch?.();
        },
      };
    },
  });

  return plug({
    port: native.port,
    requirements: { dispatcher, store: outboxStore, changes: unitOfWorkChanges },
    bind: ({ dispatcher, store, changes }) =>
      transactional(async (message: M, options: PublishOptions) => {
        if (changes.transaction() === undefined) {
          throw new TypeError(`outbox() '${name}' publications require a Unit of Work.`);
        }
        await store.save([
          Object.freeze({
            id: randomUUID(),
            name,
            message: jsonRoundTrip(message),
            ...(options.propagation === undefined ? {} : { propagation: options.propagation }),
          }),
        ]);
        changes.afterCompletion((committed) => {
          if (committed) {
            dispatcher.deliver();
          }
        });
      }),
  });
}
