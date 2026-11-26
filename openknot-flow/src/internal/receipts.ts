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

function versioned(state: unknown): boolean {
  return versionOf(state) !== undefined;
}

function requireNextVersion(
  descriptor: unknown,
  state: unknown,
  identity: { readonly entity: string; readonly id: EntityKey },
  args: readonly unknown[],
): void {
  const input = args
    .flatMap((arg) => (Array.isArray(arg) ? arg : [arg]))
    .find((candidate) => {
      const other = managedIdentity(candidate);
      return other?.entity === identity.entity && other.id === identity.id && versioned(candidate);
    }) as { readonly version: number } | undefined;

  if (input === undefined) {
    return;
  }

  const deletion = (descriptor as { readonly changeType: unknown }).changeType === "deleted";
  const expected = deletion ? input.version : input.version + 1;
  const actual = (state as { readonly version: number }).version;

  if (actual !== expected) {
    throw new TypeError(
      `Versioned ${identity.entity} ${String(identity.id)} returned version ${actual}; expected ${expected}`,
    );
  }
}

function isOlder(entry: JournalEntry, current: JournalEntry): boolean {
  const version = versionOf(receiptState(entry.descriptor));
  const latest = versionOf(receiptState(current.descriptor));
  return version !== undefined && latest !== undefined && version < latest;
}

export type EntryMap = Map<string, Map<EntityKey, JournalEntry>>;

/** Whether the Unit of Work's receipt of this entity carries a version. */
export function versionedEntry(entry: JournalEntry): boolean {
  return versioned(receiptState(entry.descriptor));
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
  let managed = false;
  for (const descriptor of Array.isArray(result) ? result : [result]) {
    const state = receiptState(descriptor);
    const identity = managedIdentity(state);
    managed ||= identity !== undefined;
    if (identity === undefined || seen?.has(descriptor as object) === true) {
      continue;
    }
    if (versioned(state)) {
      requireNextVersion(descriptor, state, identity, args);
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
