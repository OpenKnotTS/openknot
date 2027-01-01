import { error } from "@openknot-ts/behavior";
import type { CacheOrder } from "@openknot-ts/cache";
import type { EntityKey } from "@openknot-ts/flow/wire";
import type { ConnectionWatch } from "@openknot-ts/wire";
import { unit } from "@openknot-ts/wire";

/** One state or tombstone of the shared store; a `delete` keeps its order as a tombstone. */
export interface ReplicaChange {
  readonly entity: string;
  readonly id: EntityKey;
  readonly order: CacheOrder;
  readonly type: "set" | "delete";
  readonly value?: unknown;
}

export interface ReplicaMarker {
  readonly state: "loading" | "complete";
  /** The states miss a committed change, so the keyspace needs another load whatever its state. */
  readonly dirty: boolean;
  readonly runId: string;
  /** The load that wrote the states. */
  readonly holder: string;
}

export const ReplicaFenced = error("ReplicaFenced", (keyspace: string) => ({
  message: `Keyspace ${keyspace} has a newer hydration holder`,
  keyspace,
}));
export interface ReplicaFenced extends ReturnType<typeof ReplicaFenced> {}

/** The shared store of replications; a plug implements each operation atomically. */
export interface ReplicaStore {
  readonly connection?: ConnectionWatch;
  /** Identifies the store's current run; it changes when the store restarts without its contents. */
  runId(): Promise<string>;
  marker(keyspace: string): Promise<ReplicaMarker | undefined>;
  /** Starts a load: the marker is `loading`, clean and the holder's, whatever it was. */
  begin(keyspace: string, load: Pick<ReplicaMarker, "runId" | "holder">): Promise<void>;
  /**
   * Ends the holder's load: the marker is `complete`. False, leaving it as it is, when it became dirty during the load.
   * Writes only while the stored marker's holder equals the fence, otherwise rejects with ReplicaFenced.
   */
  complete(keyspace: string, fence: string): Promise<boolean>;
  /** Makes the marker dirty until the next `begin`; a keyspace without one stays without. */
  invalidate(keyspace: string): Promise<void>;
  /**
   * Stores each change whose order is newer than the stored state or tombstone, and a delete of the stored state's own
   * order; returns the stored ones. With a fence, writes only while the stored marker's holder equals it,
   * otherwise rejects with ReplicaFenced.
   */
  apply(keyspace: string, changes: readonly ReplicaChange[], fence?: string): Promise<readonly ReplicaChange[]>;
  /**
   * Removes states and tombstones but keeps the marker. Writes only while the stored marker's holder equals
   * the fence, otherwise rejects with ReplicaFenced.
   */
  clear(keyspace: string, fence: string): Promise<void>;
  /** The stored state, or undefined for a missing or deleted entity. */
  get(keyspace: string, entity: string, id: EntityKey): Promise<unknown>;
  list(keyspace: string, entity: string): Promise<readonly unknown[]>;
  /** Removes a keyspace with its marker and tombstones. */
  drop(keyspace: string): Promise<void>;
}

export type ReplicationMessage =
  | {
      readonly type: "changes";
      readonly origin: string;
      readonly keyspace: string;
      readonly changes: readonly Omit<ReplicaChange, "value">[];
    }
  /** Tells instance layers without a shared one which states to read again. */
  | {
      readonly type: "stale";
      readonly origin: string;
      readonly keyspace: string;
      readonly ids: readonly EntityKey[];
    }
  | { readonly type: "clear" | "ready"; readonly origin: string; readonly keyspace: string };

export interface ReplicationHandlers {
  message(message: ReplicationMessage): void;
  /** Messages may be missed, or were, until `restored`. */
  lost(): void;
  restored(): void;
}

export interface ReplicationChannel {
  /** Resolves once the subscription receives messages. */
  subscribe(handlers: ReplicationHandlers): Promise<{ close(): Promise<void> }>;
  publish(message: ReplicationMessage): Promise<void>;
}

export const replicaStore = unit.contract<ReplicaStore>();
export const replicationChannel = unit.contract<ReplicationChannel>();

/** The text a channel carries; bigint ids and orders keep their type. */
export function encodeReplicationMessage(message: ReplicationMessage): string {
  return JSON.stringify(message, (_key, value: unknown) =>
    typeof value === "bigint" ? { $bigint: value.toString() } : value,
  );
}

const isKey = (value: unknown): value is EntityKey =>
  typeof value === "string" || typeof value === "bigint" || (typeof value === "number" && Number.isFinite(value));

function isChange(value: unknown): boolean {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }

  const { entity, id, order, type } = value as Partial<Record<string, unknown>>;
  return typeof entity === "string" && isKey(id) && isKey(order) && (type === "set" || type === "delete");
}

/** Undefined for a text that is no replication message. */
export function decodeReplicationMessage(text: string): ReplicationMessage | undefined {
  let value: unknown;

  try {
    value = JSON.parse(text, (_key, item: unknown) =>
      typeof item === "object" && item !== null && typeof (item as { $bigint?: unknown }).$bigint === "string"
        ? BigInt((item as { readonly $bigint: string }).$bigint)
        : item,
    );
  } catch {
    return undefined;
  }

  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return undefined;
  }

  const { type, origin, keyspace, changes, ids } = value as Partial<Record<string, unknown>>;

  if (typeof origin !== "string" || typeof keyspace !== "string") {
    return undefined;
  }

  const valid =
    type === "clear" ||
    type === "ready" ||
    (type === "changes" && Array.isArray(changes) && changes.every(isChange)) ||
    (type === "stale" && Array.isArray(ids) && ids.every(isKey));

  return valid ? (value as ReplicationMessage) : undefined;
}
