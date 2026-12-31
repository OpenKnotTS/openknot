import type { PostgresDatabase, PostgresSession } from "@openknot-ts/drizzle-uow";
import { postgresRows } from "@openknot-ts/drizzle-uow";
import { postgres, postgresClaimLock, sqlOutboxOver } from "@openknot-ts/sql-outbox";
import { bigint, index, integer, pgTable, text } from "drizzle-orm/pg-core";

export type { SqlOutboxOptions as DrizzleOutboxOptions } from "@openknot-ts/sql-outbox";

/** The outbox table. The store creates it; list it in a schema that Drizzle migrates. */
export const outboxTable = pgTable(
  "openknot_outbox",
  {
    sequence: bigint("sequence", { mode: "number" }).primaryKey().generatedAlwaysAsIdentity(),
    id: text("id").notNull().unique(),
    name: text("name").notNull(),
    lane: integer("lane").notNull().default(0),
    message: text("message").notNull(),
    propagation: text("propagation"),
    attempts: integer("attempts").notNull().default(0),
    error: text("error"),
    claimedBy: text("claimed_by"),
    claimedUntil: bigint("claimed_until", { mode: "number" }),
    setAsideAt: bigint("set_aside_at", { mode: "number" }),
  },
  (table) => [index("openknot_outbox_name_lane_sequence").on(table.name, table.lane, table.sequence)],
);

/** The outbox store over PostgreSQL, saving records in the Drizzle Unit of Work's transaction. */
export const drizzleOutbox = sqlOutboxOver<PostgresSession, PostgresDatabase>(postgres, {
  rows: postgresRows,
  claim: (database, lane, text, values) =>
    database.transaction(async (session) => {
      await postgresRows(session, postgresClaimLock, [lane]);
      return postgresRows(session, text, values);
    }),
});
