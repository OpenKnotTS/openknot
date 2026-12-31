import { drizzleInboxOf } from "./store.ts";
import type { SQL } from "drizzle-orm";
import { sql } from "drizzle-orm";
import { bigint, index, pgTable, primaryKey, text } from "drizzle-orm/pg-core";

export type { DrizzleInboxOptions } from "./store.ts";

/** The inbox table; add it to the application's schema so its migrations create it. */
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

interface PostgresDatabase {
  execute(query: SQL, mode: "objects"): PromiseLike<readonly unknown[]>;
}

/** The inbox writers over PostgreSQL, recording receipts in the Drizzle Unit of Work's transaction. */
export const drizzleInbox = drizzleInboxOf<PostgresDatabase>({
  now: sql`(extract(epoch from statement_timestamp()) * 1000)::bigint`,
  rows: async (database, query) => database.execute(query, "objects"),
});
