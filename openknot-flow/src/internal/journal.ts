import { UnitOfWorkError } from "../errors.ts";
import type { CommitContext } from "../unit-of-work.ts";
import { addEntry, committedChanges, readReceipts, versionedEntry } from "./receipts.ts";
import type { EntryMap, JournalEntry } from "./receipts.ts";
import type { EntityIdentity } from "./wire/changes.ts";
import { itemsOf, managedIdentity } from "@openknot-ts/behavior/internal/managed";

/** A running write's place among the writes of its Unit of Work: where it began and the write it runs inside. */
export interface WriteToken {
  readonly start: number;
  /** The nearest ancestor that was still compared when this write was last relinked; see `compared` in the journal. */
  parent: WriteToken | undefined;
}

/** Whether the candidate is the token itself or one of its ancestors. */
function ancestorOrSelf(candidate: WriteToken, token: WriteToken | undefined): boolean {
  for (let current = token; current !== undefined; current = current.parent) {
    if (current === candidate) {
      return true;
    }
  }
  return false;
}

/** Whether one write is the other or an ancestor of it: such writes are one write and never overlap. */
function related(first: WriteToken, second: WriteToken): boolean {
  return ancestorOrSelf(first, second) || ancestorOrSelf(second, first);
}

const none: readonly string[] = Object.freeze([]);

/** The keys of the entities a write recorded without a version, which overlapping writes cannot order. */
function unversionedKeys(recorded: readonly JournalEntry[]): string[] {
  return recorded
    .filter((entry) => !versionedEntry(entry))
    .map((entry) => JSON.stringify([entry.entity, typeof entry.id, String(entry.id)]));
}

/** Receipts of managed entities, keyed by `entity` + `id`; the last receipt per key is the Unit of Work's latest. */
export function createJournal(record?: (identity: EntityIdentity) => void) {
  const entries: EntryMap = new Map();
  const receipts = new WeakMap<object, JournalEntry>();
  const failures: unknown[] = [];
  const recordFailures: unknown[] = [];
  const inflight = new Set<Promise<unknown>>();
  let sequence = 0;
  const running = new Set<WriteToken>();
  /**
   * What a later write can conflict with, in the order the writes ended: the unversioned keys of a write that ended
   * while an unrelated write ran, until no write that began before it ended runs any more.
   */
  const finished = new Map<WriteToken, { readonly end: number; readonly keys: readonly string[] }>();

  const committed: CommitContext = Object.freeze({
    latest(receipt: object): never {
      const original = receipts.get(receipt);
      if (original === undefined) {
        throw UnitOfWorkError("latest() requires a persistence receipt from this Unit of Work");
      }
      return entries.get(original.entity)!.get(original.id)!.descriptor as never;
    },
  });

  /** Tells the read layers of an entity's first receipt; a failure of theirs does not fail the write. */
  function recordFirst(identity: EntityIdentity): void {
    try {
      record?.(identity);
    } catch (error) {
      recordFailures.push(error);
    }
  }

  /**
   * A write is compared with others while it runs and while its record is in `finished`. One that is compared no more
   * is left out of the chain of the writes that began inside it, so a write that continues itself holds no chain of
   * the ones before it. What a chain still reaches is bounded by what is compared and by the depth of what ran at once.
   */
  const compared = (token: WriteToken): boolean => running.has(token) || finished.has(token);

  function relink(token: WriteToken): void {
    while (token.parent !== undefined && !compared(token.parent)) {
      token.parent = token.parent.parent;
    }
  }

  function begin(parent?: WriteToken): WriteToken {
    const token = { start: ++sequence, parent };
    running.add(token);
    return token;
  }

  function settle(token: WriteToken): void {
    running.delete(token);
    if (!finished.has(token)) {
      relink(token);
    }
    if (finished.size === 0) {
      return;
    }
    // Tokens are inserted in start order and never reinserted.
    const oldest = running.values().next().value?.start ?? Infinity;
    for (const [other, entry] of finished) {
      if (entry.end >= oldest) {
        break;
      }
      finished.delete(other);
      relink(other);
    }
  }

  /** Whether a write runs that is not part of this write's chain. */
  function unrelatedRunning(token: WriteToken): boolean {
    for (const other of running) {
      if (!related(other, token)) {
        return true;
      }
    }
    return false;
  }

  /** Whether a write of another chain, which ended after this one began, recorded one of these keys. */
  function conflicts(token: WriteToken, keys: ReadonlySet<string>): boolean {
    for (const [other, entry] of finished) {
      if (entry.end > token.start && entry.keys.some((key) => keys.has(key)) && !related(other, token)) {
        return true;
      }
    }
    return false;
  }

  /** Records the receipts of one write; unversioned entities written by overlapping writes fail the Unit of Work. */
  function finish(token: WriteToken, result: unknown, args: readonly unknown[], writer?: object): boolean {
    const recorded: JournalEntry[] = [];
    // Keys matter to a write that others can conflict with, or that could conflict with others.
    const concurrent = unrelatedRunning(token);
    const overlaps = finished.size > 0 || concurrent;
    const managed = readReceipts(result, args, writer, receipts, recorded);
    const keys = overlaps ? unversionedKeys(recorded) : none;
    const conflict = keys.length > 0 && finished.size > 0 && conflicts(token, new Set(keys));

    // A later write can only conflict with one that ended while it ran, and a write without keys conflicts with none.
    if (keys.length > 0 && concurrent) {
      finished.set(token, { end: ++sequence, keys });
    }

    settle(token);

    if (conflict) {
      throw UnitOfWorkError("Overlapping writes produced the same unversioned entity");
    }

    for (const entry of recorded) {
      addEntry(entries, entry, recordFirst);
      receipts.set(entry.descriptor, entry);
    }

    return managed;
  }

  const changes = () => committedChanges(entries);

  function touched(result: unknown): boolean {
    const items = itemsOf(result);
    return items.some((item) => {
      const identity = managedIdentity(item);
      return identity !== undefined && (entries.get(identity.entity)?.has(identity.id) ?? false);
    });
  }

  const wrote = (entity: string) => (entries.get(entity)?.size ?? 0) > 0;
  const identities = (): EntityIdentity[] =>
    [...entries.values()].flatMap((byId) => [...byId.values()].map(({ entity, id }) => ({ entity, id })));

  return {
    entries,
    failures,
    recordFailures,
    inflight,
    committed,
    begin,
    finish,
    settle,
    changes,
    touched,
    wrote,
    identities,
  };
}
export type Journal = ReturnType<typeof createJournal>;
