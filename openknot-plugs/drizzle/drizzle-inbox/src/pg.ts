import { postgresRows } from "@openknot-ts/drizzle-uow";
import { postgres, sqlInboxOver } from "@openknot-ts/sql-inbox";
import { bigint, index, pgTable, primaryKey, text } from "drizzle-orm/pg-core";

export type { SqlInboxOptions as DrizzleInboxOptions } from "@openknot-ts/sql-inbox";

/** The inbox table. The store creates it; list it in a schema that Drizzle migrates. */
export const inboxTable = pgTable(
  "openknot_inbox",
  {
    consumer: text("consumer").notNull(),
    messageId: text("message_id").notNull(),
    receivedAt: bigint("received_at", { mode: "number" }).notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.consumer, table.messageId] }),
    index("openknot_inbox_received_at").on(table.receivedAt),
  ],
);

/** The inbox writers over PostgreSQL, recording receipts in the Drizzle Unit of Work's transaction. */
export const drizzleInbox = sqlInboxOver(postgres, postgresRows);
