import type { Journal } from "./journal.ts";
import type { CommitListener, CommittedChange, EntityIdentity } from "./wire/changes.ts";

/**
 * The read layers that follow managed writes: the listeners a Unit of Work tells what it recorded, what committed
 * and what it settled. It holds no state of a Unit of Work; each call is given what it reports.
 */
export function createCommitListeners() {
  const listeners = new Set<CommitListener>();

  function begin(transaction: object): void {
    for (const listener of listeners) {
      listener.began?.(transaction);
    }
  }

  function record(identity: EntityIdentity): void {
    for (const listener of listeners) {
      listener.recorded(identity);
    }
  }

  /** Ends what a Unit of Work started for the read layers; returns their failures. */
  function settle(
    journal: Journal | undefined,
    completions: readonly ((committed: boolean) => void)[],
    committed: boolean,
  ): unknown[] {
    const errors: unknown[] = [];

    for (const completion of completions) {
      try {
        completion(committed);
      } catch (error) {
        errors.push(error);
      }
    }

    if (journal === undefined) {
      return errors;
    }

    errors.push(...journal.recordFailures);

    settleIdentities(journal.identities(), errors);
    return errors;
  }

  function settleIdentities(identities: readonly EntityIdentity[], errors: unknown[]): void {
    if (identities.length === 0) {
      return;
    }
    for (const listener of listeners) {
      try {
        listener.settled(identities);
      } catch (error) {
        errors.push(error);
      }
    }
  }

  /** Tell listeners of a standalone write, isolating failures in each stage. */
  function announce(changes: readonly CommittedChange[]): Promise<unknown[]> {
    const recorded: unknown[] = [];
    const identities = changes.map(({ entity, id }) => ({ entity, id }));
    for (const identity of identities) {
      try {
        record(identity);
      } catch (error) {
        recorded.push(error);
      }
    }
    return deliver(changes).then((errors) => {
      errors.push(...recorded);
      settleIdentities(identities, errors);
      return errors;
    });
  }

  /** Delivers committed changes to every listener and returns their failures; one failure does not stop the others. */
  async function deliver(changes: readonly CommittedChange[]): Promise<unknown[]> {
    const errors: unknown[] = [];
    if (changes.length === 0) {
      return errors;
    }
    for (const listener of listeners) {
      try {
        await listener.committed(changes);
      } catch (error) {
        errors.push(error);
      }
    }
    return errors;
  }

  return {
    /** How many listeners follow writes; a Unit of Work with none has no one to deliver to. */
    get size(): number {
      return listeners.size;
    },
    subscribe(listener: CommitListener): () => void {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    begin,
    record,
    announce,
    settle,
    deliver,
  };
}
