import type { UnattendedFailures } from "@openknot-ts/error-reporting";
import { unattendedFailures } from "@openknot-ts/error-reporting/wire";
import type { Lease, Lock, LockResult } from "@openknot-ts/lock";
import { requireLease } from "@openknot-ts/lock";
import { lock } from "@openknot-ts/lock/wire";
import type { RunStatement, StoreDialect, StoreTransaction, StoreTransactionOf } from "@openknot-ts/sql-uow";
import { postgresDialect, sqliteDialect, storeTables, storeTransaction } from "@openknot-ts/sql-uow";
import type { Requirement } from "@openknot-ts/wire";
import { resource, unit } from "@openknot-ts/wire";

/** What differs between databases. */
export interface LockDialect extends StoreDialect {
  /** The function that returns the greater of two numbers. */
  readonly greatest: string;
}

export interface SqlLockOptions<T extends Requirement, D> {
  /** The application's Unit of Work over the database; the lock works outside its transactions. */
  readonly transaction: StoreTransactionOf<T, D>;
}

export const postgres: LockDialect = {
  ...postgresDialect({
    openknot_locks: [
      `create table openknot_locks (
        name text primary key,
        token bigint not null,
        expires bigint not null
      )`,
    ],
  }),
  greatest: "greatest",
};

export const sqlite: LockDialect = {
  ...sqliteDialect({
    openknot_locks: [
      `create table if not exists openknot_locks (
        name text primary key not null,
        token integer not null,
        expires integer not null
      )`,
    ],
  }),
  greatest: "max",
};

const dayMs = 86_400_000;

function lockOf<D>(
  transaction: StoreTransaction<D>,
  { now, greatest }: LockDialect,
  rows: RunStatement<D>,
  failures: UnattendedFailures,
): Lock {
  // A lock is seen by the others at once, whatever becomes of the caller's transaction.
  const run = (text: string, ...values: (string | number)[]) =>
    transaction.useDatabase((database) => rows(database, text, values));
  return Object.freeze({
    async tryRun<T>(
      name: string,
      { leaseMs }: { readonly leaseMs: number },
      work: (lease: Lease) => Promise<T>,
    ): Promise<LockResult<T>> {
      requireLease(leaseMs);

      // One statement, so one of several attempts takes an ended lease. A released row stays, for the next token to be
      // greater; the clock is the token's floor, so tokens also grow after the row is gone.
      const [row] = await run(
        `insert into openknot_locks (name, token, expires) values ($1, ${now}, ${now} + $2)
        on conflict (name) do update
        set token = ${greatest}(openknot_locks.token + 1, excluded.token), expires = excluded.expires
        where openknot_locks.expires <= ${now}
        returning token`,
        name,
        leaseMs,
      );

      if (row === undefined) {
        return { acquired: false };
      }

      const token = Number(row.token);

      try {
        return { acquired: true, value: await work({ token }) };
      } finally {
        try {
          await run(
            `update openknot_locks set expires = ${now} where name = $1 and token = $2 and expires > ${now}`,
            name,
            token,
          );
        } catch (error) {
          failures({ error, source: "openknot.sql-lock", attributes: { "openknot.lock.name": name } });
        }
      }
    },
  });
}

/** The lock over a database, with a driver that runs its statements. */
export function sqlLockOver<D>(dialect: LockDialect, rows: RunStatement<D>) {
  return function sqlLock<const T extends Requirement>(options: SqlLockOptions<T, D>) {
    const transaction = options.transaction as T;
    /** Removes the names of locks that are not used any more, once the table is there. */
    const unused = resource({
      requirements: { transaction, tables: storeTables(transaction, dialect, rows) },
      initialize: async (dependencies) => {
        await storeTransaction<D>(dependencies).useDatabase((database) =>
          rows(database, `delete from openknot_locks where expires < ${dialect.now} - ${dayMs}`, []),
        );
        return { value: undefined, release() {} };
      },
    });
    return unit({
      provides: lock,
      requirements: { transaction, unused, failures: unattendedFailures },
      factory: (dependencies) =>
        lockOf(
          storeTransaction<D>(dependencies),
          dialect,
          rows,
          (dependencies as unknown as { readonly failures: UnattendedFailures }).failures,
        ),
    });
  };
}
