import type { CommittedChange, EntityIdentity, EntityKey } from "./wire/changes.ts";
import { managedIdentity, versionOf } from "@openknot-ts/behavior/internal/managed";

export interface JournalEntry {
  readonly entity: string;
  readonly id: EntityKey;
  readonly descriptor: object;
  readonly writer: object | undefined;
}

function receiptState(descriptor: unknown): unknown {
  if (typeof descriptor !== "object" || descriptor === null) {
    return undefined;
  }

  const { changeType, next, previous } = descriptor as {
    readonly changeType?: unknown;
    readonly next?: unknown;
    readonly previous?: unknown;
  };

  if (changeType === "upserted") {
    return next;
  }

  if (changeType === "deleted") {
    return previous;
  }

  return undefined;
}

/** The first versioned input for each entity and typed key, shared by every receipt of the write. */
function inputVersions(args: readonly unknown[]) {
  const versions = new Map<string, Map<EntityKey, number>>();
  for (const arg of args) {
    for (const value of Array.isArray(arg) ? arg : [arg]) {
      const identity = managedIdentity(value);
      if (!identity) {
        continue;
      }
      const version = versionOf(value);
      if (version === undefined) {
        continue;
      }
      let byId = versions.get(identity.entity);
      if (!byId) {
        byId = new Map();
        versions.set(identity.entity, byId);
      }
      if (!byId.has(identity.id)) {
        byId.set(identity.id, version);
      }
    }
  }
  return versions;
}

function isOlder(entry: JournalEntry, current: JournalEntry): boolean {
  const version = versionOf(receiptState(entry.descriptor));
  const latest = versionOf(receiptState(current.descriptor));
  return version !== undefined && latest !== undefined && version < latest;
}

export type EntryMap = Map<string, Map<EntityKey, JournalEntry>>;

/** Whether the Unit of Work's receipt of this entity carries a version. */
export function versionedEntry(entry: JournalEntry): boolean {
  return versionOf(receiptState(entry.descriptor)) !== undefined;
}

/**
 * Reads the managed receipts a write returned, in their original order, and checks each versioned one against the
 * version it was given. Whether the write returned any managed state is the answer; a receipt that `seen` knows is
 * checked no more, and the others are appended to `sink` when there is one to deliver them to.
 */
export function readReceipts(
  result: unknown,
  args: readonly unknown[],
  writer: object | undefined,
  seen?: { has(receipt: object): boolean },
  sink?: JournalEntry[],
): boolean {
  let versions: ReturnType<typeof inputVersions> | undefined;
  let managed = false;
  for (const descriptor of Array.isArray(result) ? result : [result]) {
    const state = receiptState(descriptor);
    const identity = managedIdentity(state);
    managed ||= identity !== undefined;
    if (identity === undefined || seen?.has(descriptor as object) === true) {
      continue;
    }
    const actual = versionOf(state);
    if (actual !== undefined) {
      versions ??= inputVersions(args);
      const input = versions.get(identity.entity)?.get(identity.id);
      if (input !== undefined) {
        const expected = descriptor.changeType === "deleted" ? input : input + 1;
        if (actual !== expected) {
          throw new TypeError(
            `Versioned ${identity.entity} ${String(identity.id)} returned version ${actual}; expected ${expected}`,
          );
        }
      }
    }
    sink?.push({ entity: identity.entity, id: identity.id, descriptor: descriptor as object, writer });
  }
  return managed;
}

/** Keep each entity's latest entry, preserving insertion order. */
export function addEntry(entries: EntryMap, entry: JournalEntry, first?: (identity: EntityIdentity) => void): void {
  let changes = entries.get(entry.entity);
  if (changes === undefined) {
    changes = new Map();
    entries.set(entry.entity, changes);
  }
  const current = changes.get(entry.id);
  if (current === undefined) {
    first?.({ entity: entry.entity, id: entry.id });
  }
  if (current === undefined || !isOlder(entry, current)) {
    changes.set(entry.id, entry);
  }
}

export function committedChanges(entries: EntryMap): CommittedChange[] {
  return [...entries.values()].flatMap((byId) =>
    [...byId.values()].map((entry): CommittedChange => {
      const deletion = (entry.descriptor as { readonly changeType: unknown }).changeType === "deleted";
      return Object.freeze({
        entity: entry.entity,
        id: entry.id,
        type: deletion ? "delete" : "set",
        state: receiptState(entry.descriptor),
        writer: entry.writer,
      });
    }),
  );
}

export function collapse(entries: readonly JournalEntry[]): CommittedChange[] {
  const collapsed: EntryMap = new Map();
  for (const entry of entries) {
    addEntry(collapsed, entry);
  }
  return committedChanges(collapsed);
}
