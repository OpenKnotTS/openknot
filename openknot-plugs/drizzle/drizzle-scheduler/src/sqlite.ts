import { sqliteRows } from "@openknot-ts/drizzle-uow/sqlite";
import { sqlite, sqlSchedulerOver } from "@openknot-ts/sql-scheduler";
import { integer, sqliteTable, text } from "drizzle-orm/sqlite-core";

export type { SqlSchedulerOptions as DrizzleSchedulerOptions } from "@openknot-ts/sql-scheduler";

/** The schedules. The store creates the table; list it in a schema that Drizzle migrates. */
export const schedulesTable = sqliteTable("openknot_schedules", {
  name: text("name").primaryKey(),
  lastTick: integer("last_tick").notNull(),
  owner: text("owner").notNull(),
  expires: integer("expires").notNull(),
});

/** The scheduler's store over SQLite, for instances that share the database file. */
export const drizzleScheduler = sqlSchedulerOver(sqlite, sqliteRows);
