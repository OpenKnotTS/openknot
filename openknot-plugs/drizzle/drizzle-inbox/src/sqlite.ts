import { drizzleInboxOf } from "./store.ts";
import type { SQL } from "drizzle-orm";
import { sql } from "drizzle-orm";
import { index, integer, primaryKey, sqliteTable, text } from "drizzle-orm/sqlite-core";

export type { DrizzleInboxOptions } from "./store.ts";

/** The inbox table; add it to the application's schema so its migrations create it. */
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

interface SQLiteDatabase {
  all(query: SQL): Promise<readonly unknown[]>;
}

/** The inbox writers over SQLite, recording receipts in the Drizzle Unit of Work's transaction. */
export const drizzleInbox = drizzleInboxOf<SQLiteDatabase>({
  now: sql`cast(unixepoch('subsec') * 1000 as integer)`,
  rows: (database, query) => database.all(query),
});
