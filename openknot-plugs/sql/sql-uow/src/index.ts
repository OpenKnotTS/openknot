import type { UnitOfWorkImplementation, UnitOfWorkOptions } from "@openknot-ts/flow";
import { AsyncLocalStorage } from "node:async_hooks";

export {
  postgresDialect,
  sqliteDialect,
  storeTables,
  storeTransaction,
  transactionSession,
  type StoreDialect,
  type StoreTransaction,
  type StoreTransactionOf,
  type TableDefinitions,
} from "./store.ts";

// A native transaction may open a pooled connection that outlives the work: it opens in the context this module loaded
// in, so that connection keeps no execution alive, wherever a Unit of Work is created.
const outside = AsyncLocalStorage.snapshot();

export type SqlValues = readonly (string | number | null)[];

/** Runs a statement, whose values are `$1`, `$2` and so on by first appearance, and returns its rows. */
export type RunStatement<Session> = (
  session: Session,
  text: string,
  values: SqlValues,
) => Promise<readonly Readonly<Record<string, unknown>>[]>;

export interface SqlUnitOfWork<Session, Database> extends UnitOfWorkImplementation {
  /** The provided database, for work that must stay outside the current transaction. */
  readonly database: Database;
  /** The native transaction once the current Unit of Work has opened it; undefined before and outside it. */
  readonly session: Session | undefined;
  /**
   * The current Unit of Work's transaction, opened by the first call, or the provided database outside one; await it
   * on every IO call.
   */
  current(): Promise<Session | Database>;
  /**
   * Runs work that writes on what `current()` returns. Where the database takes one writer at a time, it waits for its
   * turn outside a Unit of Work, and in a read-only one, whose transaction ends for one that writes to begin.
   */
  use<T>(work: (session: Session | Database) => Promise<T>): Promise<T>;
  /** As `use`, on the provided database, also inside a Unit of Work; one that is writing cannot wait for it. */
  useDatabase<T>(work: (database: Database) => Promise<T>): Promise<T>;
}

export interface NativeTransactions<Session, Database> {
  readonly database: Database;
  /**
   * The database takes one write transaction at a time, and its driver does not wait for the turn without holding up
   * the process, as with SQLite: those of this Unit of Work, and what `use()` runs, then go one after the other.
   */
  readonly singleWriter?: boolean;
  /**
   * Opens a transaction and calls `work` once with its session. Resolves after the commit, and rejects with the
   * rejection of `work` only after the rollback.
   */
  transaction(work: (session: Session) => Promise<void>, options: UnitOfWorkOptions): Promise<void>;
}

interface Transaction<Session> {
  readonly mode: UnitOfWorkOptions["mode"];
  readonly opened: Promise<Session>;
  session: Session | undefined;
  /** Settles once the work has ended, which ends the native callback. */
  readonly ended: PromiseWithResolvers<void>;
  readonly native: Promise<void>;
}

interface Work<Session> {
  readonly execution: UnitOfWorkOptions;
  /** The work that this one runs within, whose transaction is not over before it. */
  readonly outer: Work<Session> | undefined;
  transaction: Transaction<Session> | undefined;
  /** After the work, IO uses the provided database, so effects and publications never open a transaction. */
  closed: boolean;
}

/** Runs work one at a time, in the order that it came; work that is cancelled gives up its turn. */
function inTurns() {
  let last: Promise<void> = Promise.resolve();
  return async <T>(work: () => Promise<T>, signal?: AbortSignal): Promise<T> => {
    const before = last;
    const over = Promise.withResolvers<void>();
    last = before.then(() => over.promise);
    const cancelled = Promise.withResolvers<never>();
    const cancel = () => cancelled.reject(signal?.reason);
    signal?.addEventListener("abort", cancel, { once: true });
    try {
      await Promise.race([before, cancelled.promise]);
      signal?.removeEventListener("abort", cancel);
      return await work();
    } finally {
      signal?.removeEventListener("abort", cancel);
      over.resolve();
    }
  };
}

/** Whether a write transaction is open here or around here: what waits for its end would hold it up. */
function writing(work: Work<unknown> | undefined): boolean {
  for (let outer = work; outer !== undefined; outer = outer.outer) {
    if (outer.transaction?.mode === "read-write" && !outer.closed) {
      return true;
    }
  }
  return false;
}

/** A Unit of Work over a driver's transactions. The driver owns commit and rollback; Flow owns hooks and effects. */
export function nativeUnitOfWork<Session, Database>(
  driver: NativeTransactions<Session, Database>,
): SqlUnitOfWork<Session, Database> {
  const works = new AsyncLocalStorage<Work<Session>>();
  const turn = inTurns();

  /** Runs what writes, from within `around`, once the database is free for it. */
  function write<T>(run: () => Promise<T>, around: Work<Session> | undefined, signal?: AbortSignal): Promise<T> {
    if (driver.singleWriter !== true) {
      return run();
    }
    if (writing(around)) {
      throw new Error("The database takes one writer at a time, and a transaction around this one is writing.");
    }
    return turn(run, signal);
  }

  async function useDatabase<T>(work: (database: Database) => Promise<T>): Promise<T> {
    return write(() => work(driver.database), works.getStore());
  }

  function open(work: Work<Session>, mode: UnitOfWorkOptions["mode"]): Promise<Session> {
    const { signal } = work.execution;
    signal.throwIfAborted();
    const before = work.transaction;
    const opened = Promise.withResolvers<Session>();
    const ended = Promise.withResolvers<void>();
    const run = async () => {
      await before?.native;
      await driver.transaction(
        async (session) => {
          signal.throwIfAborted();
          transaction.session = session;
          opened.resolve(session);
          await ended.promise;
        },
        { ...work.execution, mode },
      );
    };
    const transaction: Transaction<Session> = {
      mode,
      opened: opened.promise,
      session: undefined,
      ended,
      native: outside(() => (mode === "read-write" ? write(run, work.outer, signal) : run())),
    };
    before?.ended.resolve();
    // A transaction that fails to open fails the access that opened it; its outcome is awaited when the work ends.
    transaction.native.catch(opened.reject);
    // Only a callback that runs awaits the end; a transaction that never opened leaves a failed end unobserved.
    ended.promise.catch(() => undefined);
    work.transaction = transaction;
    return opened.promise;
  }

  /** The transaction of the work. One that only read has nothing to commit, so one that writes takes its place. */
  function sessionOf(work: Work<Session>, mode: UnitOfWorkOptions["mode"]): Promise<Session> {
    const { transaction } = work;
    return transaction === undefined || (transaction.mode === "read-only" && mode === "read-write")
      ? open(work, mode)
      : transaction.opened;
  }

  async function current(): Promise<Session | Database> {
    const work = works.getStore();
    return work === undefined || work.closed ? driver.database : sessionOf(work, work.execution.mode);
  }

  return Object.freeze({
    database: driver.database,
    get session() {
      const work = works.getStore();
      return work === undefined || work.closed ? undefined : work.transaction?.session;
    },
    current,
    async use<T>(run: (session: Session | Database) => Promise<T>): Promise<T> {
      const work = works.getStore();
      if (work === undefined || work.closed) {
        return useDatabase(run);
      }
      return run(await sessionOf(work, driver.singleWriter === true ? "read-write" : work.execution.mode));
    },
    useDatabase,
    async transaction<T>(run: () => Promise<T>, execution: UnitOfWorkOptions): Promise<T> {
      execution.signal.throwIfAborted();
      // Work that ended is not kept alive by what it left running.
      let outer = works.getStore();
      while (outer?.closed) {
        outer = outer.outer;
      }
      const work: Work<Session> = {
        execution,
        outer,
        transaction: undefined,
        closed: false,
      };
      let value: T;

      try {
        value = await works.run(work, run);
      } catch (error) {
        work.closed = true;

        if (work.transaction !== undefined) {
          work.transaction.ended.reject(error);
          // Once the callback ran, the driver reports the rollback; a transaction that never opened has nothing to undo.
          const nativeFailure = await work.transaction.native.then(
            () => undefined,
            (cause: unknown) => ({ cause }),
          );

          if (nativeFailure !== undefined && work.transaction.session !== undefined) {
            throw nativeFailure.cause;
          }
        }

        throw error;
      }

      work.closed = true;

      if (work.transaction !== undefined) {
        work.transaction.ended.resolve();
        await work.transaction.native;
      }

      return value;
    },
  });
}
