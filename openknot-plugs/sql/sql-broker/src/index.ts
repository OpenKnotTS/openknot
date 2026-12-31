import type { BrokerStore } from "@openknot-ts/knot-broker";
import { brokerStore } from "@openknot-ts/knot-broker";
import type { RunStatement, StoreDialect, StoreTransactionOf } from "@openknot-ts/sql-uow";
import { postgresDialect, sqliteDialect, storeTables, storeTransaction } from "@openknot-ts/sql-uow";
import type { Requirement } from "@openknot-ts/wire";
import { unit } from "@openknot-ts/wire";

export interface SqlBrokerOptions<T extends Requirement, D> {
  /** The application's Unit of Work over the database; the broker works outside its transactions. */
  readonly transaction: StoreTransactionOf<T, D>;
}

export const postgres = postgresDialect({
  openknot_instances: [
    `create table openknot_instances (
      id text primary key,
      url text not null,
      token text not null,
      seen bigint not null
    )`,
  ],
  openknot_instance_messages: [
    `create table openknot_instance_messages (
      sequence bigint primary key generated always as identity,
      instance text not null,
      message text not null
    )`,
    `create index openknot_instance_messages_instance_sequence
      on openknot_instance_messages (instance, sequence)`,
  ],
});

export const sqlite = sqliteDialect({
  openknot_instances: [
    `create table if not exists openknot_instances (
      id text primary key not null,
      url text not null,
      token text not null,
      seen integer not null
    )`,
  ],
  openknot_instance_messages: [
    `create table if not exists openknot_instance_messages (
      sequence integer primary key autoincrement not null,
      instance text not null,
      message text not null
    )`,
    `create index if not exists openknot_instance_messages_instance_sequence
      on openknot_instance_messages (instance, sequence)`,
  ],
});

function storeOf(
  now: string,
  run: (text: string, ...values: (string | number)[]) => ReturnType<RunStatement<unknown>>,
): BrokerStore {
  return Object.freeze<BrokerStore>({
    async join({ id, url, token }) {
      await run(
        `insert into openknot_instances (id, url, token, seen) values ($1, $2, $3, ${now})
        on conflict (id) do update set seen = excluded.seen`,
        id,
        url,
        token,
      );
    },
    async renew(id) {
      const renewed = await run(`update openknot_instances set seen = ${now} where id = $1 returning id`, id);
      return renewed.length > 0;
    },
    async members() {
      const members = await run(`select id, url, token, ${now} - seen as silent from openknot_instances`);
      return members.map((row) => ({
        id: String(row.id),
        url: String(row.url),
        token: String(row.token),
        silentMs: Number(row.silent),
      }));
    },
    async leave(ids) {
      if (ids.length > 0) {
        const list = ids.map((_, index) => `$${index + 1}`).join(", ");
        await run(`delete from openknot_instances where id in (${list})`, ...ids);
      }
      // Also what another instance put for one that left at the same moment.
      await run("delete from openknot_instance_messages where instance not in (select id from openknot_instances)");
    },
    async put(instance, message) {
      // Not for an instance that has left, which the sender may not know yet.
      await run(
        `insert into openknot_instance_messages (instance, message)
        select $1, $2 where exists (select 1 from openknot_instances where id = $1)`,
        instance,
        message,
      );
    },
    async take(instance, limit) {
      const taken = await run(
        `delete from openknot_instance_messages where sequence in (
          select sequence from openknot_instance_messages where instance = $1 order by sequence limit $2
        )
        returning sequence, message`,
        instance,
        limit,
      );
      return taken
        .map((row) => ({ sequence: Number(row.sequence), message: String(row.message) }))
        .sort((a, b) => a.sequence - b.sequence)
        .map(({ message }) => message);
    },
  });
}

/** The broker store of a database, over a driver that runs its statements. */
export function sqlBrokerOver<D>(dialect: StoreDialect, rows: RunStatement<D>) {
  return function sqlBroker<const T extends Requirement>(options: SqlBrokerOptions<T, D>) {
    const transaction = options.transaction as T;
    return unit({
      provides: brokerStore,
      requirements: { transaction, tables: storeTables(transaction, dialect, rows) },
      factory: (dependencies) => {
        const transaction = storeTransaction<D>(dependencies);
        return storeOf(dialect.now, (text, ...values) => transaction.use((session) => rows(session, text, values)));
      },
    });
  };
}
