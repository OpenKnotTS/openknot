import type { SQLiteSession } from "@openknot-ts/drizzle-uow/sqlite";
import { sqliteRows } from "@openknot-ts/drizzle-uow/sqlite";
import { sqlite, sqlOutboxOver } from "@openknot-ts/sql-outbox";
import { index, integer, sqliteTable, text } from "drizzle-orm/sqlite-core";

export type { SqlOutboxOptions as DrizzleOutboxOptions } from "@openknot-ts/sql-outbox";

/** The outbox table. The store creates it; list it in a schema that Drizzle migrates. */
export const outboxTable = sqliteTable(
  "openknot_outbox",
  {
    sequence: integer("sequence").primaryKey({ autoIncrement: true }),
    id: text("id").notNull().unique(),
    name: text("name").notNull(),
    lane: integer("lane").notNull().default(0),
    message: text("message").notNull(),
    propagation: text("propagation"),
    attempts: integer("attempts").notNull().default(0),
    error: text("error"),
    claimedBy: text("claimed_by"),
    claimedUntil: integer("claimed_until"),
    setAsideAt: integer("set_aside_at"),
  },
  (table) => [index("openknot_outbox_name_lane_sequence").on(table.name, table.lane, table.sequence)],
);

/** The outbox store over SQLite, saving records in the Drizzle Unit of Work's transaction. */
export const drizzleOutbox = sqlOutboxOver<SQLiteSession, SQLiteSession>(sqlite, {
  rows: sqliteRows,
  // SQLite runs one write at a time.
  claim: (database, _lane, text, values) => sqliteRows(database, text, values),
});
