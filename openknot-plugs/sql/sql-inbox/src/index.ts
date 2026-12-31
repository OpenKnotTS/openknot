import type {} from "@openknot-ts/flow/wire";
import { inboxWriters } from "@openknot-ts/inbox";
import type { RunStatement, StoreDialect, StoreTransactionOf } from "@openknot-ts/sql-uow";
import {
  postgresDialect,
  sqliteDialect,
  storeTables,
  storeTransaction,
  transactionSession,
} from "@openknot-ts/sql-uow";
import type { Requirement } from "@openknot-ts/wire";
import { plug } from "@openknot-ts/wire";

export interface SqlInboxOptions<T extends Requirement, S> {
  /** The application's Unit of Work over the database, whose transaction the receipts join. */
  readonly transaction: StoreTransactionOf<T, S>;
}

export const postgres = postgresDialect({
  openknot_inbox: [
    `create table openknot_inbox (
      consumer text not null,
      message_id text not null,
      received_at bigint not null,
      primary key (consumer, message_id)
    )`,
    "create index openknot_inbox_received_at on openknot_inbox (received_at)",
  ],
});

export const sqlite = sqliteDialect({
  openknot_inbox: [
    `create table if not exists openknot_inbox (
      consumer text not null,
      message_id text not null,
      received_at integer not null,
      primary key (consumer, message_id)
    )`,
    "create index if not exists openknot_inbox_received_at on openknot_inbox (received_at)",
  ],
});

/** The inbox writers of a database, over a driver that runs its statements. */
export function sqlInboxOver<S>(dialect: StoreDialect, rows: RunStatement<S>) {
  return function sqlInbox<const T extends Requirement>(options: SqlInboxOptions<T, S>) {
    const transaction = options.transaction as T;
    return plug({
      port: inboxWriters,
      requirements: { transaction, tables: storeTables(transaction, dialect, rows) },
      bind: (dependencies) => {
        const transaction = storeTransaction<S>(dependencies);
        return {
          async recordReceived({ consumer, messageId }) {
            // The insert waits for a transaction that is recording the same receipt, so exactly one of them handles it.
            const recorded = await rows(
              await transactionSession(transaction, "Inbox receipts must be recorded"),
              `insert into openknot_inbox (consumer, message_id, received_at) values ($1, $2, ${dialect.now})
              on conflict (consumer, message_id) do nothing
              returning message_id`,
              [consumer, messageId],
            );
            return recorded.length > 0;
          },
          async forgetReceived(before) {
            await transaction.use((session) =>
              rows(session, "delete from openknot_inbox where received_at < $1", [before]),
            );
          },
        };
      },
    });
  };
}
