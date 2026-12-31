import { sqliteRows } from "@openknot-ts/drizzle-uow/sqlite";
import { sqlite, sqlInboxOver } from "@openknot-ts/sql-inbox";
import { index, integer, primaryKey, sqliteTable, text } from "drizzle-orm/sqlite-core";

export type { SqlInboxOptions as DrizzleInboxOptions } from "@openknot-ts/sql-inbox";

/** The inbox table. The store creates it; list it in a schema that Drizzle migrates. */
export const inboxTable = sqliteTable(
  "openknot_inbox",
  {
    consumer: text("consumer").notNull(),
    messageId: text("message_id").notNull(),
    receivedAt: integer("received_at").notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.consumer, table.messageId] }),
    index("openknot_inbox_received_at").on(table.receivedAt),
  ],
);

/** The inbox writers over SQLite, recording receipts in the Drizzle Unit of Work's transaction. */
export const drizzleInbox = sqlInboxOver(sqlite, sqliteRows);
