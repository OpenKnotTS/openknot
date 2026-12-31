import type { OutboxStore, StuckRecord } from "@openknot-ts/outbox";
import { outboxStore } from "@openknot-ts/outbox";
import type { RunStatement, SqlValues, StoreDialect, StoreTransaction, StoreTransactionOf } from "@openknot-ts/sql-uow";
import {
  postgresDialect,
  sqliteDialect,
  storeTables,
  storeTransaction,
  transactionSession,
} from "@openknot-ts/sql-uow";
import type { Requirement, Requirements, RequirementsOptions, ResolvedReferences } from "@openknot-ts/wire";
import { unit } from "@openknot-ts/wire";

/** What differs between drivers. */
export interface OutboxDriver<Session, Database> {
  readonly rows: RunStatement<Session>;
  /** Runs a statement as `rows` does, while no other claim of `lane` runs: each sees what the one before it claimed. */
  claim(database: Database, lane: string, text: string, values: SqlValues): ReturnType<RunStatement<Session>>;
}

export type SqlOutboxOptions<T extends Requirement, S, D, R extends Requirements = {}> = RequirementsOptions<R> & {
  /** The application's Unit of Work over the database, whose transaction the records join. */
  readonly transaction: StoreTransactionOf<T, S, D>;
  /** How long a claim lasts before another instance may take the records over. Defaults to 30 seconds. */
  readonly leaseMs?: number | ((dependencies: ResolvedReferences<R>) => number);
};

export const postgres = postgresDialect({
  openknot_outbox: [
    `create table openknot_outbox (
      sequence bigint primary key generated always as identity,
      id text not null unique,
      name text not null,
      lane integer not null default 0,
      message text not null,
      propagation text,
      attempts integer not null default 0,
      error text,
      claimed_by text,
      claimed_until bigint,
      set_aside_at bigint
    )`,
    "create index openknot_outbox_name_lane_sequence on openknot_outbox (name, lane, sequence)",
  ],
});

/**
 * Holds a lane, `$1`, until the transaction ends. It is a statement of its own: the claim after it then reads what the
 * claim that held the lock committed.
 */
export const postgresClaimLock = "select pg_advisory_xact_lock(hashtextextended('openknot_outbox:' || $1, 0))";

export const sqlite = sqliteDialect({
  openknot_outbox: [
    `create table if not exists openknot_outbox (
      sequence integer primary key autoincrement not null,
      id text not null unique,
      name text not null,
      lane integer not null default 0,
      message text not null,
      propagation text,
      attempts integer not null default 0,
      error text,
      claimed_by text,
      claimed_until integer,
      set_aside_at integer
    )`,
    "create index if not exists openknot_outbox_name_lane_sequence on openknot_outbox (name, lane, sequence)",
  ],
});

/** Who holds a lane that waits after a failure: an owner that no instance is, so that none can claim it meanwhile. */
const nobody = "";

/** `$from, $from+1, …`, one for each value. */
function list(values: readonly unknown[], from: number): string {
  return values.map((_, index) => `$${from + index}`).join(", ");
}

function storeOf<S, D>(
  transaction: StoreTransaction<S, D>,
  { now }: StoreDialect,
  { rows, claim }: OutboxDriver<S, D>,
  leaseMs: number,
): OutboxStore {
  const run = (text: string, ...values: (string | number)[]) =>
    transaction.use((session) => rows(session, text, values));

  /**
   * Whether the row's claim belongs to an owner other than `$1` and has not ended: the one definition of "held". It is
   * never NULL, so its negation is exactly what a claim may take, whatever a column holds. A claim lasts through the
   * millisecond it ends in. The columns are the innermost table's.
   */
  const heldByOther = `(claimed_by is not null and claimed_by <> $1 and claimed_until is not null and claimed_until >= ${now})`;

  return Object.freeze<OutboxStore>({
    async save(records) {
      const session = await transactionSession(transaction, "Outbox records must be saved");
      if (records.length === 0) {
        return;
      }
      const values = records.map(({ id, name, lane = 0, message, propagation }) => [
        id,
        name,
        lane,
        JSON.stringify(message),
        propagation === undefined ? null : JSON.stringify(propagation),
      ]);
      await rows(
        session,
        `insert into openknot_outbox (id, name, lane, message, propagation)
        values ${values.map((record, index) => `(${list(record, index * record.length + 1)})`).join(", ")}`,
        values.flat(),
      );
    },
    async claim(name, owner, limit, lane = 0) {
      const claimed = await transaction.useDatabase((database) =>
        claim(
          database,
          `${name}:${lane}`,
          `update openknot_outbox set claimed_by = $1, claimed_until = ${now} + $2
        where sequence in (
          select sequence from openknot_outbox
          where name = $3 and lane = $4 and set_aside_at is null and not ${heldByOther}
          order by sequence limit $5
        )
        and not exists (
          select 1 from openknot_outbox other
          where other.name = $3 and other.lane = $4 and ${heldByOther}
        )
        returning sequence, id, name, message, propagation, attempts`,
          [owner, leaseMs, name, lane, limit],
        ),
      );
      return claimed
        .map((row) => ({ row, sequence: Number(row.sequence) }))
        .sort((a, b) => a.sequence - b.sequence)
        .map(({ row }) => ({
          id: String(row.id),
          name: String(row.name),
          message: JSON.parse(String(row.message)) as unknown,
          attempts: Number(row.attempts),
          ...(row.propagation === null ? {} : { propagation: JSON.parse(String(row.propagation)) as never }),
        }));
    },
    async renew(ids, owner) {
      if (ids.length === 0) {
        return true;
      }
      const renewed = await run(
        `update openknot_outbox set claimed_until = ${now} + $1
        where claimed_by = $2 and id in (${list(ids, 3)})
        returning id`,
        leaseMs,
        owner,
        ...ids,
      );
      return renewed.length === ids.length;
    },
    async heldFor(name, owner, lane = 0) {
      // One statement, one reading of the clock, the claim's own definition of held: no row means nothing is pending, 0
      // that nobody else holds the lane, and a held lane always answers at least 1.
      const [row] = await run(
        `select max(case when ${heldByOther} then claimed_until - ${now} + 1 else 0 end) as held
        from openknot_outbox
        where name = $2 and lane = $3 and set_aside_at is null`,
        owner,
        name,
        lane,
      );
      return row?.held === null || row?.held === undefined ? undefined : Number(row.held);
    },
    async lanes(name) {
      const pending = await run(
        "select distinct lane from openknot_outbox where name = $1 and set_aside_at is null",
        name,
      );
      return pending.map(({ lane }) => Number(lane));
    },
    async complete(ids) {
      if (ids.length > 0) {
        await run(`delete from openknot_outbox where id in (${list(ids, 1)})`, ...ids);
      }
    },
    async attempted(id, owner, error, waitMs = 0) {
      // A claim that ended a millisecond ago holds nothing.
      await run(
        `update openknot_outbox set attempts = attempts + 1, error = $1, claimed_by = $2,
          claimed_until = ${now} - 1 + $3
        where id = $4 and claimed_by = $5`,
        error,
        nobody,
        waitMs,
        id,
        owner,
      );
    },
    async setAside(id, owner, error) {
      await run(
        `update openknot_outbox set attempts = attempts + 1, error = $1, claimed_by = null, claimed_until = null,
          set_aside_at = ${now}
        where id = $2 and claimed_by = $3`,
        error,
        id,
        owner,
      );
    },
    async release(ids, owner) {
      if (ids.length > 0) {
        await run(
          `update openknot_outbox set claimed_by = null, claimed_until = null
          where claimed_by = $1 and id in (${list(ids, 2)})`,
          owner,
          ...ids,
        );
      }
    },
    async stuck(attempts, name): Promise<readonly StuckRecord[]> {
      const stuck = await run(
        `select id, name, attempts, error, set_aside_at from openknot_outbox
        where attempts >= $1${name === undefined ? "" : " and name = $2"}
        order by sequence`,
        attempts,
        ...(name === undefined ? [] : [name]),
      );
      return stuck.map((row) => ({
        id: String(row.id),
        name: String(row.name),
        attempts: Number(row.attempts),
        error: row.error === null ? undefined : String(row.error),
        setAside: row.set_aside_at !== null,
      }));
    },
    async retry(id) {
      const [retried] = await run(
        `update openknot_outbox set attempts = 0, error = null, set_aside_at = null,
          claimed_until = case when claimed_by = $1 then null else claimed_until end
        where id = $2
        returning name`,
        nobody,
        id,
      );
      return retried === undefined ? undefined : String(retried.name);
    },
    async discard(id) {
      await run("delete from openknot_outbox where id = $1", id);
    },
  });
}

/** The outbox store of a database, over a driver that runs its statements. */
export function sqlOutboxOver<S, D extends S>(dialect: StoreDialect, driver: OutboxDriver<S, D>) {
  return function sqlOutbox<const T extends Requirement, const R extends Requirements = {}>(
    options: SqlOutboxOptions<T, S, D, R>,
  ) {
    const { leaseMs = 30_000 } = options;
    const transaction = options.transaction as T;
    const tables = storeTables(transaction, dialect, driver.rows);
    return unit({
      provides: outboxStore,
      requirements: { ...options.requirements, transaction, tables } as R & {
        readonly transaction: T;
        readonly tables: typeof tables;
      },
      factory: (dependencies) => {
        const duration = typeof leaseMs === "function" ? leaseMs(dependencies) : leaseMs;
        if (!Number.isSafeInteger(duration) || duration < 1) {
          throw new TypeError("The outbox store's leaseMs must be a positive integer.");
        }
        return storeOf(storeTransaction<S, D>(dependencies), dialect, driver, duration);
      },
    });
  };
}
