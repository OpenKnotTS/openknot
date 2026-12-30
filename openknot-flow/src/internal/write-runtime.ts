import { InternalFlowError, PostCommitError, UnitOfWorkError } from "../errors.ts";
import type { createCommitListeners } from "./commit-listeners.ts";
import type { createExecutionContext } from "./execution-context.ts";
import type { Journal, WriteToken } from "./journal.ts";
import { collapse, readReceipts } from "./receipts.ts";
import type { JournalEntry } from "./receipts.ts";
import { executionError, plugFailure, unlessCancelled } from "./safety.ts";
import type { Work } from "./uow-runtime.ts";
import type { CommittedChange } from "./wire/changes.ts";
import { isThenable } from "@openknot-ts/wire/internal/synchronous";

/**
 * The runtime of one write call: what it records in its Unit of Work or delivers on its own, which writes it joins and
 * what it hands to the write it runs inside. `write-recording.ts` only wraps a binding so that its calls come here.
 */

/** The states writes delivered, each with the types of change it was delivered as: 1 for a set, 2 for a delete. */
type Delivered = Map<unknown, number>;

const typeOf = (change: CommittedChange): number => (change.type === "set" ? 1 : 2);

function remember(delivered: Delivered | undefined, state: unknown, types: number): Delivered {
  const known = delivered ?? new Map();
  known.set(state, (known.get(state) ?? 0) | types);
  return known;
}

/** Whether this very change, of this state as this type, was delivered already. */
const wasDelivered = (delivered: Delivered | undefined, change: CommittedChange): boolean =>
  ((delivered?.get(change.state) ?? 0) & typeOf(change)) !== 0;

const noChanges: readonly CommittedChange[] = Object.freeze([]);

/**
 * What a write checks of its arguments before it runs, given the states its parent has checked: it names every state
 * of the call, those it checked and those it skipped, and throws what the first state it checks that fails fails with.
 */
export type Check = (args: readonly unknown[], known: ReadonlySet<unknown> | undefined) => ReadonlySet<unknown>;

/** A running write, as the writes of its writer that run directly inside it see it. */
export interface Write {
  /** Binding and work identify writes belonging to the same chain. */
  readonly writer: object | undefined;
  readonly work: Work | undefined;
  /** Linked journal tokens distinguish a child from a concurrent sibling. */
  readonly token: WriteToken | undefined;
  /** The errors those writes threw: they are the plug's or the Unit of Work's already, and are not mapped again. */
  raised: Set<unknown> | undefined;
  /** What those writes delivered, themselves or through the writes inside them: it is not delivered again. */
  delivered: Delivered | undefined;
  /** The states it checked, by identity: those writes of its writer do not check them again. */
  checked: ReadonlySet<unknown> | undefined;
  /**
   * An ended write accepts nothing from the writes inside it, and its `raised`, `delivered` and `checked` are
   * released; only what names it, its writer, work and token, stays.
   */
  ended: boolean;
}

/** What the writes read from the Unit of Work executor that composes them. */
type WriteContext = Pick<ReturnType<typeof createExecutionContext<Work, Write>>, "snapshot" | "withWrite">;

/**
 * The executor's `write`, from its async context, its commit listeners, how it finds the work that is active, the
 * refusal of a write from work that did not commit, and the active work's journal.
 */
export function createWrites(
  current: WriteContext,
  commits: Pick<ReturnType<typeof createCommitListeners>, "size" | "announce">,
  activeWork: (work: Work | undefined) => Work | undefined,
  abandoned: () => Error | undefined,
  journalOf: (work: Work) => Journal,
) {
  /** Records each write in its Unit of Work or delivers its own standalone changes. */
  function write(run: () => unknown, args: readonly unknown[] = [], writer?: object, check?: Check): unknown {
    const snapshot = current.snapshot();
    const work = activeWork(snapshot?.work);
    const outer = writer === undefined ? undefined : snapshot?.write;
    const signal = snapshot?.execution?.signal;
    // A direct call of the same binding joins only while its parent and Unit of Work are still active.
    const parent = outer?.ended === false && outer.writer === writer && outer.work === work ? outer : undefined;
    const raise = (error: unknown): unknown => {
      const failure = unlessCancelled(error, signal);
      if (parent?.ended === false) {
        (parent.raised ??= new Set()).add(failure);
      }
      return failure;
    };
    const refusal = abandoned();
    if (refusal !== undefined) {
      throw raise(refusal);
    }
    // Whatever a check throws, returned by an invariant or thrown, is an internal failure of the execution that made the
    // state: the write never starts and nothing of it is recorded. A caller that catches it sees it, unless cancelled.
    let checked: ReadonlySet<unknown> | undefined;
    try {
      checked = check?.(args, parent?.checked);
    } catch (error) {
      throw unlessCancelled(InternalFlowError(error), signal);
    }
    // Each standalone write records independently and delivers its newest states when it settles.
    const journal = work === undefined ? undefined : journalOf(work);
    const token = journal?.begin(parent?.token);
    const own: Write = {
      writer,
      work,
      token,
      raised: undefined,
      delivered: undefined,
      checked,
      ended: false,
    };

    const plugged = (error: unknown): unknown => {
      // Joined failures are already classified; raise applies cancellation.
      if (own.raised?.has(error)) {
        return error;
      }
      // Only the plug failure enters the journal; its own write errors are raised by `fail` instead.
      // The work later classifies the raw failure under its signal; this caller uses its own signal.
      if (journal !== undefined && !journal.failures.includes(error)) {
        journal.failures.push(error);
      }
      return plugFailure(error, signal);
    };
    /** The write ends: it keeps nothing, and its parent learns what was delivered inside it and by it. */
    const end = (delivering: readonly CommittedChange[] = noChanges): void => {
      const inner = own.delivered;
      own.ended = true;
      own.raised = own.delivered = own.checked = undefined;
      if (parent?.ended === false) {
        for (const [state, types] of inner ?? []) {
          parent.delivered = remember(parent.delivered, state, types);
        }
        for (const change of delivering) {
          parent.delivered = remember(parent.delivered, change.state, typeOf(change));
        }
      }
    };
    /** A write that failed ends with the error its caller sees. */
    const fail = (error: unknown): never => {
      end();
      if (token !== undefined) {
        journal!.settle(token);
      }
      throw raise(error);
    };
    /** A write in a Unit of Work records its receipts in the journal; a read-only one refuses them. */
    const recorded = (work: Work, journal: Journal, token: WriteToken, value: unknown): unknown => {
      try {
        if (journal.finish(token, value, args, writer) && work.mode === "read-only") {
          throw UnitOfWorkError("A read-only Unit of Work cannot persist changes");
        }
      } catch (error) {
        work.failed ??= executionError(error, work.context.signal);
        return fail(error);
      }
      end();
      return value;
    };
    /** A standalone write checks its receipts and tells the listeners that are present when it settles. */
    const announced = (value: unknown): unknown => {
      const entries: JournalEntry[] | undefined = commits.size > 0 ? [] : undefined;
      try {
        readReceipts(value, args, writer, undefined, entries);
      } catch (error) {
        return fail(error);
      }
      const changes = entries === undefined ? noChanges : collapse(entries);
      const delivering =
        changes.length === 0 ? noChanges : changes.filter((change) => !wasDelivered(own.delivered, change));
      end(delivering);
      if (delivering.length === 0) {
        return value;
      }
      return commits.announce(delivering).then((errors) => {
        if (errors.length > 0) {
          throw raise(
            PostCommitError(
              "changes",
              errors.length === 1
                ? errors[0]
                : new AggregateError(errors, "Unit of Work listeners failed after the write"),
            ),
          );
        }
        return value;
      });
    };
    const conclude = (value: unknown): unknown =>
      work !== undefined && journal !== undefined && token !== undefined
        ? recorded(work, journal, token, value)
        : announced(value);

    let source: unknown;
    try {
      source = current.withWrite(own, run, snapshot);
    } catch (error) {
      return fail(plugged(error));
    }
    if (!isThenable(source)) {
      return conclude(source);
    }
    const promise = Promise.resolve(source).then(conclude, (error) => fail(plugged(error)));
    if (journal !== undefined) {
      journal.inflight.add(promise);
      const done = () => journal.inflight.delete(promise);
      void promise.then(done, done);
    }
    return promise;
  }

  return write;
}
