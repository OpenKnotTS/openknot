import type { ScheduleStore } from "@openknot-ts/knot-scheduler";
import { scheduleStore } from "@openknot-ts/knot-scheduler";
import type { RunStatement, StoreDialect, StoreTransactionOf } from "@openknot-ts/sql-uow";
import { postgresDialect, sqliteDialect, storeTables, storeTransaction } from "@openknot-ts/sql-uow";
import type { Requirement } from "@openknot-ts/wire";
import { unit } from "@openknot-ts/wire";

export interface SqlSchedulerOptions<T extends Requirement, D> {
  /** The application's Unit of Work over the database; the scheduler works outside its transactions. */
  readonly transaction: StoreTransactionOf<T, D>;
}

export const postgres = postgresDialect({
  openknot_schedules: [
    `create table openknot_schedules (
      name text primary key,
      last_tick bigint not null,
      owner text not null,
      expires bigint not null
    )`,
  ],
});

export const sqlite = sqliteDialect({
  openknot_schedules: [
    `create table if not exists openknot_schedules (
      name text primary key not null,
      last_tick integer not null,
      owner text not null,
      expires integer not null
    )`,
  ],
});

/** How long a claim lasts without a renewal, and so how long a tick waits when its instance died. */
const leaseMs = 30_000;

function storeOf(
  now: string,
  run: (text: string, ...values: (string | number)[]) => ReturnType<RunStatement<unknown>>,
): ScheduleStore {
  return Object.freeze<ScheduleStore>({
    async read(name) {
      const known = () => run(`select last_tick, expires, ${now} as now from openknot_schedules where name = $1`, name);
      let [row] = await known();
      if (row === undefined) {
        await run(
          `insert into openknot_schedules (name, last_tick, owner, expires) values ($1, ${now}, '', 0)
          on conflict (name) do nothing`,
          name,
        );
        [row] = await known();
      }
      if (row === undefined) {
        throw new Error(`The schedule '${name}' was removed while it was read.`);
      }
      const moment = Number(row.now);
      return { now: moment, lastTick: Number(row.last_tick), heldMs: Math.max(0, Number(row.expires) - moment) };
    },
    async claim(name, tick, owner) {
      // One statement, so one of several instances takes the tick, and none takes one that ran.
      const claimed = await run(
        `update openknot_schedules set owner = $2, expires = ${now} + ${leaseMs}
        where name = $1 and last_tick < $3 and expires <= ${now} returning name`,
        name,
        owner,
        tick,
      );
      return claimed.length > 0 ? leaseMs : undefined;
    },
    async renew(name, owner) {
      const renewed = await run(
        `update openknot_schedules set expires = ${now} + ${leaseMs} where name = $1 and owner = $2 returning name`,
        name,
        owner,
      );
      return renewed.length > 0;
    },
    async finish(name, tick, owner) {
      await run(
        "update openknot_schedules set last_tick = $3, expires = 0 where name = $1 and owner = $2",
        name,
        owner,
        tick,
      );
    },
    async release(name, owner) {
      await run("update openknot_schedules set expires = 0 where name = $1 and owner = $2", name, owner);
    },
  });
}

/** The scheduler's store of a database, over a driver that runs its statements. */
export function sqlSchedulerOver<D>(dialect: StoreDialect, rows: RunStatement<D>) {
  return function sqlScheduler<const T extends Requirement>(options: SqlSchedulerOptions<T, D>) {
    const transaction = options.transaction as T;
    return unit({
      provides: scheduleStore,
      requirements: { transaction, tables: storeTables(transaction, dialect, rows) },
      factory: (dependencies) => {
        const transaction = storeTransaction<D>(dependencies);
        return storeOf(dialect.now, (text, ...values) =>
          transaction.useDatabase((database) => rows(database, text, values)),
        );
      },
    });
  };
}
