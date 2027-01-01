import type {
  ReplicaChange,
  ReplicaMarker,
  ReplicaStore,
  ReplicationChannel,
  ReplicationHandlers,
  ReplicationMessage,
} from "./contracts.ts";
import { ReplicaFenced, replicaStore, replicationChannel } from "./contracts.ts";
import type { InstanceDeclaration, InstanceOptions, InstanceOwner, LayerReader } from "./instance.ts";
import {
  createInstance,
  decorations,
  instanceReader,
  memberNames,
  membersOf,
  readersOf,
  reportFailure,
  startupWork,
} from "./instance.ts";
import { localReplication } from "./local.ts";
import type { ReaderComposition, ReaderDefinition, ReaderFunction } from "@openknot-ts/behavior";
import { isReader, isReaderComposition } from "@openknot-ts/behavior";
import { isList, managedIdentity, versionOf } from "@openknot-ts/behavior/internal/managed";
import type {
  CacheMemberReads,
  CacheOrder,
  CacheResult,
  CompleteLoad,
  PortEntity,
  PortState,
} from "@openknot-ts/cache";
import type { LayerStop } from "@openknot-ts/cache/layers";
import { keyOf, layerStartup, pagesOf, storeWaits } from "@openknot-ts/cache/layers";
import { asCacheResult } from "@openknot-ts/cache/result";
import type { UnattendedFailures } from "@openknot-ts/error-reporting";
import { unattendedFailures } from "@openknot-ts/error-reporting/wire";
import type { CommittedChange, EntityKey, UnitOfWorkChanges } from "@openknot-ts/flow/wire";
import { unitOfWorkChanges } from "@openknot-ts/flow/wire";
import type { HealthCheckDefinition } from "@openknot-ts/health";
import { healthCheck } from "@openknot-ts/health";
import type { Lock } from "@openknot-ts/lock";
import { lock } from "@openknot-ts/lock/wire";
import type { Tracing } from "@openknot-ts/tracing";
import { trace } from "@openknot-ts/tracing/wire";
import type {
  ConnectionWatch,
  Decoration,
  Plug,
  PlugDefinition,
  Provider,
  Requirements,
  ResolvedReferences,
} from "@openknot-ts/wire";
import { isPlug, optional, resource, unit } from "@openknot-ts/wire";
import { randomUUID } from "node:crypto";

export {
  decodeReplicationMessage,
  encodeReplicationMessage,
  ReplicaFenced,
  replicaStore,
  replicationChannel,
} from "./contracts.ts";
export type {
  ReplicaChange,
  ReplicaMarker,
  ReplicaStore,
  ReplicationChannel,
  ReplicationHandlers,
  ReplicationMessage,
} from "./contracts.ts";
export type { InstanceOptions } from "./instance.ts";

/** The distributed layer's typed reads of its keyspace. */
export interface ReplicaView {
  get(id: EntityKey): Promise<unknown>;
  list(): Promise<readonly unknown[]>;
}

const SectionMarker = Symbol.for("@openknot-ts/replication/section");

export interface DistributedOptionsBase<P extends ReaderDefinition | ReaderComposition> {
  readonly entity: PortEntity<P>;
  readonly port: P;
  readonly namespace: string;
  /** Bump it by one when the stored shape, mapping or codec changes; instances on an older revision read the source. */
  readonly revision?: number;
  /** A reader of the source, called without arguments, that returns every state. */
  readonly load: ReaderDefinition;
  readonly startup?: "background" | "blocking";
  readonly include?: (state: unknown) => boolean;
  /** Reads per member; a `byId` member reads `store.get` by default. */
  readonly bind?: (view: { readonly store: ReplicaView }) => CacheMemberReads<P>;
  /** Bounds a hydration whose holder crashed; defaults to one minute. */
  readonly leaseMs?: number;
}

export type DistributedOptions<P extends ReaderDefinition | ReaderComposition> = DistributedOptionsBase<P> &
  ([PortState<P>] extends [{ readonly version: number }]
    ? { readonly order?: (state: PortState<P>) => CacheOrder }
    : { readonly order: (state: PortState<P>) => CacheOrder });

export interface InstanceSection {
  readonly [SectionMarker]: "instance";
  readonly options: InstanceDeclaration;
}

export interface DistributedSection {
  readonly [SectionMarker]: "distributed";
  readonly options: DistributedOptionsBase<ReaderDefinition | ReaderComposition> & {
    readonly order?: (state: unknown) => CacheOrder;
  };
}

/** What the application selects a plug for; an instance layer alone needs only the channel. */
type ReplicationContracts<T> = { readonly __replicationChannel: typeof replicationChannel } & ([
  Extract<T[keyof T], DistributedSection>,
] extends [never]
  ? {}
  : { readonly __replicaStore: typeof replicaStore; readonly __lock: typeof lock });

type SourceOf<T> = Extract<T[keyof T], Plug<object, Requirements>>;

/** The source plug, the decorations of its readers and the replication's own definitions; list it in a module. */
export type Replication<S, C extends Requirements> =
  S extends Plug<infer P, infer R>
    ? Readonly<Record<string, Decoration | PlugDefinition | Provider<unknown, never, "unit" | "resource">>> & {
        readonly source: Plug<P, R & C>;
        /** Loads the layers again from the source: the shared keyspace under the lock, or every instance its own. */
        readonly rebuild: Provider<() => Promise<void>, never, "unit">;
        readonly health: HealthCheckDefinition<Requirements>;
      }
    : never;

type Composed<T> = Replication<SourceOf<T>, ReplicationContracts<T>>;

interface Checked {
  /** The marker, when it shows the keyspace is current for this store run. */
  readonly current: ReplicaMarker | undefined;
  readonly runId: string;
  /** The instance reload that a verified readiness started. */
  readonly reload?: Promise<void> | undefined;
}

interface Replica extends InstanceOwner {
  /** The marker that made reads answer from the store, a new object per readiness; undefined while they go to the source. */
  ready: ReplicaMarker | undefined;
  superseded: boolean;
  suspended: boolean;
  healthy: boolean;
  readonly read: Readonly<Record<string, ((...args: never[]) => unknown) | undefined>>;
  generation(): number;
  confirm(verified: ReplicaMarker, started: number): Promise<boolean>;
  start(
    load: () => unknown,
    byId: ((id: EntityKey) => unknown) | undefined,
  ): Promise<{ first: Promise<void>; stop: LayerStop }>;
  rebuild(): Promise<void>;
  readonly storeOutages: Parameters<ConnectionWatch["watch"]>[0];
  flushBacklog(): void;
  untilLost<T>(work: Promise<T>): Promise<T | undefined>;
}

function isCurrent(marker: ReplicaMarker | undefined, runId: string): marker is ReplicaMarker {
  return marker !== undefined && marker.state === "complete" && !marker.dirty && marker.runId === runId;
}

function isReaderPlug(
  value: unknown,
): value is PlugDefinition & { readonly port: ReaderDefinition | ReaderComposition } {
  return isPlug(value) && (isReader(value.port) || isReaderComposition(value.port));
}

function section(value: unknown): "instance" | "distributed" | undefined {
  return typeof value === "object" && value !== null
    ? (Reflect.get(value, SectionMarker) as "instance" | "distributed" | undefined)
    : undefined;
}

function instanceSection<
  const P extends ReaderDefinition | ReaderComposition,
  const R extends Requirements = {},
  const L extends ReaderDefinition = ReaderDefinition,
>(options: InstanceOptions<P, R, L>): InstanceSection {
  return Object.freeze({ [SectionMarker]: "instance" as const, options: options as unknown as InstanceDeclaration });
}

function distributedSection<const P extends ReaderDefinition | ReaderComposition, const L extends ReaderDefinition>(
  options: DistributedOptions<P> & { readonly load: L & CompleteLoad<P, L> },
): DistributedSection {
  if (typeof options.namespace !== "string" || options.namespace.length === 0) {
    throw new TypeError("A distributed replication layer requires a namespace");
  }

  const entity: unknown = options.entity;

  if (typeof entity !== "string" || entity.length === 0) {
    throw new TypeError("A distributed replication layer names the entity it replicates");
  }

  const revision = options.revision ?? 1;

  if (!Number.isSafeInteger(revision) || revision < 1) {
    throw new TypeError("A replication revision is a positive integer");
  }

  if (!isReader(options.load)) {
    throw new TypeError("A replication loads through a reader of its source");
  }

  return Object.freeze({
    [SectionMarker]: "distributed" as const,
    options: options as unknown as DistributedSection["options"],
  });
}

function compose<const T extends Readonly<Record<string, unknown>>>(parts: T): Composed<T> {
  const values = Object.values(parts);
  const sources = values.filter(isReaderPlug);
  const instances = values.filter((value): value is InstanceSection => section(value) === "instance");
  const shared = values.filter((value): value is DistributedSection => section(value) === "distributed");

  if (sources.length !== 1) {
    throw new TypeError("A replication has exactly one source reader plug");
  }

  if (shared.length > 1) {
    throw new TypeError("A replication has at most one distributed layer");
  }

  if (instances.length > 1) {
    throw new TypeError("A replication has at most one instance layer");
  }

  if (shared.length + instances.length === 0) {
    throw new TypeError("A replication has an instance layer, a distributed layer or both");
  }

  if (values.length !== sources.length + instances.length + shared.length) {
    throw new TypeError("A replication lists only its source plug, instance layer and distributed layer");
  }

  const source = sources[0]!;
  const distributed = shared[0]?.options;
  const local = instances[0]?.options;

  const sourceReaders = new Set(readersOf(source.port));

  for (const { port } of [distributed, local].filter((layer) => layer !== undefined)) {
    if (!readersOf(port).every((reader) => sourceReaders.has(reader))) {
      throw new TypeError("A replication layer only answers readers of its source");
    }
  }

  const load = (distributed ?? local)?.load;

  if (load !== undefined && !sourceReaders.has(load)) {
    throw new TypeError("A replication loads through a reader of its source");
  }

  if (distributed !== undefined) {
    return sharedReplication(source, distributed, local) as unknown as Composed<T>;
  }

  return localReplication(source, local!) as unknown as Composed<T>;
}

function sharedReplication(
  source: PlugDefinition,
  distributed: DistributedSection["options"],
  local: InstanceDeclaration | undefined,
) {
  if (local?.load !== undefined) {
    throw new TypeError("With a distributed layer, the instance layer loads from it and names no entity or load");
  }

  const entity = distributed.entity as string;
  const namespace = distributed.namespace;
  const revision = distributed.revision ?? 1;
  const keyspace = `${namespace}:v${revision}`;

  const revisionOf = (other: string): number | undefined => {
    const match = other.startsWith(`${namespace}:v`) ? /^(\d+)$/.exec(other.slice(namespace.length + 2)) : null;
    return match === null ? undefined : Number(match[1]);
  };

  const order: (state: unknown) => CacheOrder | undefined = distributed.order ?? versionOf;
  const includeShared = distributed.include ?? (() => true);

  const leaseMs = distributed.leaseMs ?? 60_000;
  const sharedMembers = membersOf(distributed.port);
  // The instance layer loads from the shared layer, so an include on either leaves it with a subset.
  const partialInstance = local?.include !== undefined || distributed.include !== undefined;

  function createReplica(
    context: UnitOfWorkChanges,
    store: ReplicaStore,
    channel: ReplicationChannel,
    locks: Lock,
    tracing: Tracing | undefined,
    failures: UnattendedFailures,
    dependencies: ResolvedReferences<Requirements>,
  ): Replica {
    const origin = randomUUID();
    const { outside, pending, background } = startupWork();

    const view: ReplicaView = {
      get: (id) => store.get(keyspace, entity, id),
      list: () => store.list(keyspace, entity),
    };

    /** The keyspace needs another load, and the store does not know it yet. */
    let dirty = false;
    /** Counts what outdates a marker reply: a clear, a ready, a lost or restored connection, an own hydration. */
    let generation = 0;
    let stopped = false;
    let disabled = false;
    let publishing = false;
    let publishAgain = false;
    /** The highest newer revision seen while the replica is suspended. */
    let newer: number | undefined;
    let reviewing: Promise<void> | undefined;
    let reviewAgain = false;
    let storeLost = false;
    let channelLost = false;
    const waits = storeWaits(undefined);
    const reads = storeWaits(undefined);
    const channelWaits = storeWaits(undefined);
    /** The attempt in flight must be followed by a readiness check. */
    let checkAgain = false;
    let checking = false;
    let reported = false;
    let hydrating: Promise<void> | undefined;
    let source: { readonly load: () => unknown; readonly byId: ((id: EntityKey) => unknown) | undefined } | undefined;
    /** The keys to publish, newest change per entity and id; a failed publish keeps them for the next attempt. */
    const backlog = new Map<string, Omit<ReplicaChange, "value">>();
    const halted = () => stopped || storeLost || disabled;
    const idle = () => halted() || replica.superseded || replica.suspended;
    /** A stop that no longer waits: nothing new reaches the store or the channel. */
    const abandoned = () => stopped && storeLost;

    /**
     * The work's result, or undefined once the store is lost: a native client may hold a call until it reconnects, so
     * nothing that shuts down or answers a request waits for it beyond that.
     */
    function untilLost<T>(work: Promise<T>): Promise<T | undefined> {
      return waits.until(work, storeLost);
    }

    /** The source's answer, or undefined once the instance stops: a late result or failure goes nowhere. */
    async function untilStopped<T>(read: () => Promise<T>): Promise<T | undefined> {
      return stopped ? undefined : reads.until(read(), false);
    }

    /** A stop does not wait for a lost channel, whose native client may hold a call until it reconnects. */
    async function publish(message: ReplicationMessage): Promise<void> {
      await channelWaits.until(channel.publish(message), stopped && channelLost);
    }

    function report(error: unknown): void {
      replica.healthy = false;

      if (reported) {
        return;
      }

      reported = true;
      reportFailure(tracing, failures, namespace, error);
    }

    /** Reads go to the source, and a marker reply already in flight no longer counts. */
    function unready(): void {
      generation++;
      replica.ready = undefined;
      replica.instance?.clear();
    }

    /**
     * Whether absence or a list read from the store holds: the verified marker was read before that read and this one
     * after its reply. Each hydration generates its own holder, so matching complete markers exclude a clear between them.
     */
    async function confirm(verified: ReplicaMarker, started: number): Promise<boolean> {
      try {
        if (idle() || channelLost || generation !== started) {
          return false;
        }

        const marker = await untilLost(store.marker(keyspace));

        if (idle() || channelLost || generation !== started || replica.ready !== verified) {
          return false;
        }

        if (isCurrent(marker, verified.runId) && marker.holder === verified.holder) {
          return true;
        }

        unready();
      } catch (error) {
        lose(error);
      }
      return false;
    }

    /** The shared layer may be stale for this instance: read the source until the next readiness check. */
    function lose(error: unknown): void {
      report(error);
      unready();
    }
    /** A change may be missing from the shared layer: the next event of any instance rebuilds it. */
    function fail(error: unknown): void {
      lose(error);
      dirty = true;

      if (!halted()) {
        void background(invalidate, lose);
      }
    }
    /** Hands the rebuild over to the store and every instance, so that it no longer depends on this one. */
    async function invalidate(): Promise<void> {
      dirty = false;

      try {
        await store.invalidate(keyspace);
        // A marker read before the store knew may have made this instance ready meanwhile.
        unready();
        await publish({ type: "clear", origin, keyspace });
      } catch (error) {
        dirty = true;
        throw error;
      }
    }
    /** No later event of a stopped instance tells the store what it misses. */
    async function handOver(): Promise<void> {
      if (dirty && !storeLost && !disabled && !replica.superseded) {
        await untilLost(invalidate()).catch(report);
      }
    }

    /** Final: reads go to the source, and store writes, publishing, hydrations and rebuilds stop. */
    function disable(error: unknown): void {
      if (disabled) {
        return;
      }

      disabled = true;
      reported = false;

      report(error);
      unready();
    }
    /** Undefined when the state has no order, which disables the replication. */
    function changeOf(state: unknown, type: "set" | "delete", id: EntityKey): ReplicaChange | undefined {
      const ordered = order(state);

      if (ordered === undefined) {
        disable(new TypeError(`A replicated ${entity} has no order; give it a version or an order`));
        return undefined;
      }

      return type === "set" && includeShared(state)
        ? { entity, id, order: ordered, type: "set", value: state }
        : { entity, id, order: ordered, type: "delete" };
    }

    /** Final: a newer revision completed. Commits stop applying and keep publishing keys, so it adopts them. */
    function supersede(): void {
      replica.superseded = true;
      replica.suspended = false;
      // Removes keys this instance recreated after the newer revision dropped this keyspace.
      background(() => store.drop(keyspace), report);
    }

    /** The rollout looks gone and commits from newer instances may be missed, so a check that finds no other rollout rebuilds. */
    function resume(): void {
      replica.suspended = false;
      newer = undefined;
      dirty = true;
      void ensure(false);
    }

    /** A newer revision is rolling out: reads go to the source while own commits keep reaching this keyspace. */
    function suspend(other: number): void {
      if (replica.superseded) {
        return;
      }

      newer = Math.max(newer ?? other, other);

      if (!replica.suspended) {
        replica.suspended = true;
        unready();
      }

      void reviewSuccession();
    }

    /** Only a complete marker supersedes; a missing or abandoned rollout resumes unless a higher one appeared. */
    async function review(target: number): Promise<void> {
      const targetKeyspace = `${namespace}:v${target}`;
      let state = (await store.marker(targetKeyspace))?.state;

      if (state === "loading" && !halted()) {
        const result = await locks.tryRun(`${targetKeyspace}:hydration`, { leaseMs }, async () => {
          if (storeLost) {
            return state;
          }

          const current = (await store.marker(targetKeyspace))?.state;

          if (current !== "loading" || storeLost) {
            return current;
          }

          await store.drop(targetKeyspace);
          return undefined;
        });

        if (result.acquired) {
          state = result.value;
        }
      }
      reported = false;

      if (halted()) {
        return;
      }

      // The store answered, and a suspended replica has no readiness to wait for.
      if (!channelLost && backlog.size === 0) {
        replica.healthy = true;
      }

      if (state === "loading") {
        return;
      }

      if (state === "complete") {
        supersede();
      } else if (newer === target) {
        resume();
      }
    }

    /** One review at a time; a request during a review runs another after it, of the highest revision seen. */
    function reviewSuccession(): Promise<void> {
      if (reviewing !== undefined) {
        reviewAgain = true;
        return reviewing;
      }

      if (halted()) {
        return Promise.resolve();
      }

      reviewing = background(async () => {
        do {
          reviewAgain = false;
          const target = newer;
          if (target === undefined) {
            break;
          }
          await review(target).catch(lose);
        } while (reviewAgain && replica.suspended && !halted());
        reviewing = undefined;
      }, lose);

      return reviewing;
    }

    function markReady(marker: ReplicaMarker): Promise<void> | undefined {
      if (idle() || channelLost || (replica.ready && !replica.instance?.failed)) {
        return undefined;
      }

      replica.ready = { ...marker };
      replica.healthy = true;

      const { instance } = replica;
      return instance === undefined ? undefined : background(() => instance.reload(), report);
    }

    /** Whether the keyspace is current for this store run; the store first learns what it does not know yet. */
    async function check(): Promise<Checked> {
      const runId = await store.runId();
      let current: ReplicaMarker | undefined;

      if (halted()) {
        return { current, runId };
      }

      if ((await store.marker(`${namespace}:v${revision + 1}`)) !== undefined) {
        suspend(revision + 1);
      } else {
        if (halted()) {
          return { current, runId };
        }

        if (dirty) {
          await invalidate();

          if (halted()) {
            return { current, runId };
          }
        }

        const marker = await store.marker(keyspace);

        if (halted()) {
          return { current, runId };
        }

        current = isCurrent(marker, runId) ? marker : undefined;
      }

      reported = false;

      return { current, runId };
    }

    /** The only way to readiness: a current marker read that started after the latest change of generation. */
    async function verify(): Promise<Checked> {
      let started: number;
      let checked: Checked;
      do {
        started = generation;
        checked = await check();
      } while (started !== generation && !idle());
      return checked.current ? { ...checked, reload: markReady(checked.current) } : checked;
    }

    async function hydrate(force: boolean, checked?: Checked): Promise<void> {
      if (idle() || source === undefined) {
        return;
      }

      const load = source.load;

      if (!force) {
        checked ??= await verify();
        if (checked.current) {
          return checked.reload;
        }
      }

      const runId = checked?.runId ?? (await store.runId());

      if (idle()) {
        return;
      }

      const outcome = await locks
        .tryRun(`${keyspace}:hydration`, { leaseMs }, async () => {
          if (halted()) {
            return false;
          }

          // The store fence is the replica's own: it identifies this load by equality, whichever lock serializes it.
          const holder = randomUUID();
          unready();
          await store.begin(keyspace, { runId, holder });
          // The load reads the source from here on, so it holds every change missed until now.
          dirty = false;

          if (halted()) {
            return false;
          }

          await publish({ type: "clear", origin, keyspace });

          if (halted()) {
            return false;
          }

          await store.clear(keyspace, holder);

          if (halted()) {
            return false;
          }

          const loaded = await untilStopped(async () => load());

          for await (const page of pagesOf(loaded, untilStopped, undefined)) {
            if (halted()) {
              return false;
            }

            const changes: ReplicaChange[] = [];

            for (const state of page) {
              const own = managedIdentity(state);

              if (own === undefined || own.entity !== entity || !includeShared(state)) {
                continue;
              }

              const changed = changeOf(state, "set", own.id);

              if (changed === undefined) {
                return false;
              }

              changes.push(changed);
            }

            if (changes.length > 0) {
              await store.apply(keyspace, changes, holder);
            }
          }

          // A change this load may have missed keeps the keyspace from being announced as complete.
          if (halted() || dirty) {
            return false;
          }

          if (!(await store.complete(keyspace, holder))) {
            checkAgain = true;
            return false;
          }

          if (revision > 1 && !halted()) {
            await store.drop(`${namespace}:v${revision - 1}`);
          }

          if (halted() || dirty) {
            return false;
          }

          await publish({ type: "ready", origin, keyspace });
          return true;
        })
        .catch((error: unknown) => {
          if (!ReplicaFenced.is(error)) {
            throw error;
          }
        });

      if (!outcome?.acquired) {
        return;
      }

      if (dirty) {
        checkAgain = true;
      }

      // The lease may have expired after the completing mark, so a marker read decides this as for any other instance.
      else if (outcome.value) {
        await (
          await verify()
        ).reload;
      }
    }

    function run(force: boolean, checked?: Checked): Promise<void> {
      // Both callers, ensure() and readiness(), run inside the startup context, including these continuations.
      // The hydration that takes the lock clears it, so a rebuild outlives an attempt interrupted before that.
      if (force) {
        dirty = true;
      }

      const attempt = hydrate(force, checked).then(undefined, lose);

      hydrating = attempt;

      pending.add(attempt);

      attempt.then(() => {
        if (hydrating === attempt) {
          hydrating = undefined;
        }

        pending.delete(attempt);

        const again = checkAgain;
        checkAgain = false;

        if (again && forced === undefined) {
          void ensure(false);
        }
      });
      return attempt;
    }

    /** Waits only for the marker check; a needed hydration starts in the background and reports through `lose`. */
    async function readiness(): Promise<void> {
      if (halted() || replica.superseded) {
        return;
      }

      if (replica.suspended) {
        void reviewSuccession();
        return;
      }

      if (hydrating !== undefined || checking) {
        return;
      }

      checking = true;

      try {
        const checked = await verify();

        if (!checked.current && hydrating === undefined && (!replica.ready || dirty)) {
          void run(false, checked);
        }

        flushBacklog();
      } finally {
        checking = false;
      }
    }

    /** Something only a check can start; a ready and clean instance owes nothing and makes no store call. */
    const owed = () => !replica.ready || dirty || replica.instance?.failed;

    /** Tracked, unlike a commit's check, because a read's check is work stop drains. */
    function recheck(): void {
      if (owed()) {
        void background(readiness, lose);
      }
    }

    let forced: Promise<void> | undefined;

    function ensure(force = false): Promise<void> {
      return outside(() => {
        if (stopped || disabled || replica.superseded) {
          return Promise.resolve();
        }
        if (storeLost) {
          // `restored` performs it.
          if (force) {
            dirty = true;
          }

          return Promise.resolve();
        }

        if (replica.suspended) {
          return reviewSuccession();
        }

        if (hydrating === undefined) {
          return run(force);
        }

        if (!force) {
          return hydrating;
        }

        if (forced === undefined) {
          forced = hydrating.then(() => {
            forced = undefined;
            return ensure(true);
          });
        }

        return forced;
      });
    }
    /** A restored connection checks the keyspace; an attempt in flight may have lost its calls, so it checks after it. */
    function recover(): void {
      // A superseded replica serves nothing from the store and has no readiness to wait for.
      if (replica.superseded && !disabled && !storeLost && !channelLost) {
        replica.healthy = true;
      }

      if (hydrating !== undefined) {
        checkAgain = true;
      } else {
        void ensure(false);
      }
    }

    /** Changes an older revision published reach this keyspace through the source. */
    async function adopt(changes: readonly Omit<ReplicaChange, "value">[]): Promise<void> {
      const byId = source?.byId;
      if (byId === undefined) {
        dirty = true;
        return ensure(true);
      }

      const adopted: ReplicaChange[] = [];

      for (const change of changes) {
        if (change.entity !== entity) {
          continue;
        }

        const state = change.type === "delete" ? undefined : await byId(change.id);

        if (state === undefined) {
          adopted.push({ ...change, type: "delete" });
          continue;
        }

        const changed = changeOf(state, "set", change.id);

        if (changed === undefined) {
          return;
        }

        adopted.push(changed);
      }

      if (disabled || replica.superseded) {
        return;
      }

      const applied = halted() ? undefined : await untilLost(store.apply(keyspace, adopted));

      if (applied === undefined) {
        // As for a commit: a rebuild brings the changes into this keyspace.
        dirty = true;
        recordChanges(adopted);
        return;
      }

      publishChanges(applied);

      if (replica.ready) {
        replica.instance?.refresh(applied.map((change) => change.id));
      }
    }
    /** One publish at a time; a failure is only reported, because the stored changes are not in doubt. */
    async function drainBacklog(): Promise<void> {
      publishing = true;
      do {
        publishAgain = false;
        const sent = [...backlog];

        try {
          await publish({ type: "changes", origin, keyspace, changes: sent.map(([, change]) => change) });

          // Only what was sent leaves the backlog; a change merged during the publish is still owed.
          for (const [key, change] of sent) {
            if (backlog.get(key) === change) {
              backlog.delete(key);
            }
          }

          const serving = replica.superseded || (replica.ready && !replica.instance?.failed);

          if (serving && !disabled && !storeLost && !channelLost) {
            replica.healthy = true;
            reported = false;
          }
        } catch (error) {
          report(error);
        }
      } while (publishAgain && backlog.size > 0 && !disabled && !abandoned());
      publishing = false;
    }
    function recordChanges(changes: readonly ReplicaChange[]): void {
      for (const { entity: owner, id, order: ordered, type } of changes) {
        const key = `${owner}\u0000${keyOf(id)}`;
        const held = backlog.get(key);

        if (held === undefined || ordered >= held.order) {
          backlog.set(key, { entity: owner, id, order: ordered, type });
        }
      }

      if (publishing) {
        publishAgain = true;
      }
    }

    function publishChanges(changes: readonly ReplicaChange[]): void {
      if (disabled || abandoned()) {
        return;
      }

      recordChanges(changes);

      if (!publishing && backlog.size > 0) {
        void background(drainBacklog, report);
      }
    }
    /** On-demand retry: it never starts a publish beside one in flight. */
    function flushBacklog(): void {
      if (!publishing && !stopped) {
        publishChanges([]);
      }
    }

    const handlers: ReplicationHandlers = {
      message(message) {
        if (stopped || disabled || message.origin === origin) {
          return;
        }

        const other = message.keyspace === keyspace ? undefined : revisionOf(message.keyspace);
        const adoptable = other !== undefined && other < revision && message.type === "changes";

        if (storeLost) {
          // It cannot be adopted now, and the check after `restored` would find a current marker.
          if (adoptable && !replica.superseded) {
            dirty = true;
          }
          return;
        }

        if (message.keyspace !== keyspace) {
          if (other !== undefined && other > revision) {
            suspend(other);
          } else if (adoptable && !replica.superseded) {
            background(() => adopt(message.changes), fail);
          }

          return;
        }

        if (message.type === "clear") {
          unready();
        } else if (message.type === "ready") {
          generation++;

          if (dirty) {
            background(() => ensure(true), lose);
          } else if (hydrating !== undefined) {
            checkAgain = true;
          } else {
            recheck();
          }
        } else if (message.type === "changes" && replica.ready) {
          replica.instance?.refresh(
            message.changes.filter((change) => change.entity === entity).map((change) => change.id),
          );
        }
      },
      lost() {
        channelLost = true;
        replica.healthy = false;
        unready();
        if (stopped) {
          channelWaits.release();
        }
      },
      restored() {
        channelLost = false;
        if (stopped) {
          return;
        }
        generation++;
        publishChanges([]);
        recover();
      },
    };
    context.subscribe({
      recorded: () => undefined,
      settled: () => undefined,
      async committed(committed: readonly CommittedChange[]) {
        const mine = committed.filter((change) => change.entity === entity);

        if (mine.length === 0 || disabled) {
          return;
        }

        const ids = mine.map((change) => change.id);
        const mapped: ReplicaChange[] = [];
        let changes: readonly ReplicaChange[] | undefined = mapped;

        try {
          for (const change of mine) {
            const changed = changeOf(change.state, change.type, change.id);

            if (changed === undefined) {
              return;
            }

            mapped.push(changed);
          }

          if (storeLost) {
            changes = undefined;
          } else if (!replica.superseded) {
            changes = await untilLost(store.apply(keyspace, mapped));
          }
        } catch (error) {
          fail(error);

          if (stopped) {
            await handOver();
          }

          return;
        }

        if (changes === undefined) {
          // A rebuild brings the change into this keyspace, and `restored` publishes its key for a newer revision.
          dirty = true;
          recordChanges(mapped);
          return;
        }

        publishChanges(changes);

        if (stopped) {
          return;
        }

        // Untracked, so stop never waits for a marker reply that a restored store need not send.
        const check = () => outside(() => readiness().then(undefined, lose));

        if (replica.ready) {
          replica.instance?.refresh(ids);
          if (owed()) {
            void check();
          }
        } else if (!replica.superseded) {
          await untilLost(check());
        }
      },
    });

    const replica: Replica = {
      ready: undefined,
      superseded: false,
      suspended: false,
      healthy: true,
      instance:
        local === undefined
          ? undefined
          : createInstance(
              entity,
              local,
              dependencies,
              {
                get: view.get,
                async *pages() {
                  yield await view.list();
                },
              },
              report,
              outside,
            ),
      read: (distributed.bind?.({ store: view }) ??
        ("byId" in sharedMembers ? { byId: (id: EntityKey) => view.get(id) } : {})) as Replica["read"],
      lose,
      generation: () => generation,
      confirm,
      recheck,
      flushBacklog,
      untilLost,

      async start(load, byId) {
        source = { load, byId };
        const subscription = await channel.subscribe(handlers);
        const first = ensure(false);
        return {
          first,
          /** Commands may still run and commit afterwards; the store and the other instances are told of those too. */
          async stop() {
            stopped = true;
            replica.instance?.halt();
            reads.release();
            if (channelLost) {
              channelWaits.release();
            }
            const drained = (async () => {
              await channelWaits.until(subscription.close(), channelLost);
              await Promise.allSettled(pending);
              await handOver();
            })();
            // The work a lost store leaves over issues nothing new: it checks `halted` before its next call.
            await untilLost(drained);
          },
        };
      },
      rebuild: () => ensure(true),
      storeOutages: {
        lost() {
          storeLost = true;
          replica.healthy = false;
          unready();
          waits.release();
        },
        restored() {
          storeLost = false;
          flushBacklog();
          recover();
        },
      },
    };

    return replica;
  }

  /**
   * Built at startup, so the replication follows every commit from the first one. It watches the store until the last
   * command has ended, so that none waits for a lost one.
   */
  const replica = resource({
    requirements: {
      ...local?.requirements,
      __changes: unitOfWorkChanges,
      __store: replicaStore,
      __channel: replicationChannel,
      __lock: lock,
      __trace: optional(trace),
      __failures: unattendedFailures,
    } as Requirements,
    async initialize({
      __changes,
      __store,
      __channel,
      __lock,
      __trace,
      __failures,
      ...dependencies
    }: Record<string, unknown>) {
      const store = __store as ReplicaStore;
      const value = createReplica(
        __changes as UnitOfWorkChanges,
        store,
        __channel as ReplicationChannel,
        __lock as Lock,
        __trace as Tracing | undefined,
        __failures as UnattendedFailures,
        dependencies as ResolvedReferences<Requirements>,
      );
      const unwatch = store.connection?.watch(value.storeOutages);
      return { value, release: () => unwatch?.() };
    },
  });

  const localMemberNames = local === undefined ? new Map<ReaderDefinition, string>() : memberNames(local.port);
  const sharedMemberNames = memberNames(distributed.port);

  const distributedRead: LayerReader<Replica> = (reader, next, state, context) => {
    const name = sharedMemberNames.get(reader);
    const read = name === undefined ? undefined : state.read[name];

    if (read === undefined) {
      return undefined;
    }

    const source = next as (...args: never[]) => unknown;
    const partial = distributed.include !== undefined;

    return (async (...args: never[]) => {
      state.flushBacklog();
      state.recheck();
      const verified = state.ready;

      if (verified === undefined) {
        return source(...args);
      }

      const started = state.generation();
      let result: CacheResult<unknown>;

      try {
        const answered = await state.untilLost(Promise.resolve(read(...args)));
        // A whole ready/unready/ready cycle also outdates an asynchronous store's earlier reply.
        if (!state.ready || state.generation() !== started) {
          return source(...args);
        }

        result = asCacheResult(answered);
      } catch (error) {
        state.lose(error);
        return source(...args);
      }

      if (result.kind === "unsupported") {
        return source(...args);
      }

      const value = result.kind === "completed" ? result.value : undefined;

      if (context.touched(value)) {
        return source(...args);
      }
      // Without an include the shared layer holds the complete set: absence and lists are answered unless this work
      // wrote the entity.
      if (value === undefined || isList(value)) {
        if (partial || context.wrote(entity)) {
          return source(...args);
        }

        if (!(await state.confirm(verified, started))) {
          return source(...args);
        }
      }

      return value;
    }) as ReaderFunction;
  };

  const distributedLayer = Object.freeze({});
  const instanceLayer = Object.freeze({});

  const byIdReader = sharedMembers.byId;

  const startup = layerStartup({
    layer: distributedLayer,
    requirements: { replica } as Requirements,
    reads: byIdReader === undefined ? [distributed.load] : [distributed.load, byIdReader],
    start: async ({ replica: state }, below) => {
      const load = below(distributed.load) as () => unknown;
      const byId = byIdReader === undefined ? undefined : (below(byIdReader) as (id: EntityKey) => unknown);
      const { first, stop } = await (state as Replica).start(load, byId);
      if (distributed.startup === "blocking") {
        await first;
      }
      return stop;
    },
  });

  const rebuild = unit({
    requirements: { replica },
    factory:
      ({ replica: state }) =>
      () =>
        (state as Replica).rebuild(),
  });

  const health = healthCheck({
    name: `${namespace}-replication`,
    requirements: { replica } as Requirements,
    check: async ({ replica: state }) => ((state as Replica).healthy ? "up" : "down"),
  });

  // The distributed layer is listed first, so it is the closer one to the source.
  return Object.freeze({
    source,
    ...decorations(
      replica,
      new Set([...sharedMemberNames.keys(), distributed.load]),
      "distributed",
      distributedLayer,
      distributedRead,
    ),
    ...decorations(
      replica,
      localMemberNames.keys(),
      "instance",
      instanceLayer,
      instanceReader(localMemberNames, entity, partialInstance),
    ),
    startup,
    rebuild,
    health,
  });
}

/** Keeps a per-instance layer, a shared store or both coherent with managed writes across instances. */
export const replication: typeof compose & {
  readonly instance: typeof instanceSection;
  readonly distributed: typeof distributedSection;
} = Object.assign(compose, { instance: instanceSection, distributed: distributedSection });
