import { postgresRows } from "@openknot-ts/drizzle-uow";
import { postgres, sqlLockOver } from "@openknot-ts/sql-lock";
import { bigint, pgTable, text } from "drizzle-orm/pg-core";

export type { SqlLockOptions as DrizzleLockOptions } from "@openknot-ts/sql-lock";

/** The locks. The plug creates the table; list it in a schema that Drizzle migrates. */
export const locksTable = pgTable("openknot_locks", {
  name: text("name").primaryKey(),
  token: bigint("token", { mode: "number" }).notNull(),
  expires: bigint("expires", { mode: "number" }).notNull(),
});

/** The lock over PostgreSQL. */
export const drizzleLock = sqlLockOver(postgres, postgresRows);
