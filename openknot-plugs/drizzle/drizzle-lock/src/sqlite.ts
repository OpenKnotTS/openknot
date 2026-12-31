import { sqliteRows } from "@openknot-ts/drizzle-uow/sqlite";
import { sqlite, sqlLockOver } from "@openknot-ts/sql-lock";
import { integer, sqliteTable, text } from "drizzle-orm/sqlite-core";

export type { SqlLockOptions as DrizzleLockOptions } from "@openknot-ts/sql-lock";

/** The locks. The plug creates the table; list it in a schema that Drizzle migrates. */
export const locksTable = sqliteTable("openknot_locks", {
  name: text("name").primaryKey(),
  token: integer("token").notNull(),
  expires: integer("expires").notNull(),
});

/** The lock over SQLite, for instances that share the database file. */
export const drizzleLock = sqlLockOver(sqlite, sqliteRows);
