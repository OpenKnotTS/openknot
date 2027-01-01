import { postgresRows } from "@openknot-ts/drizzle-uow";
import { postgres, sqlSchedulerOver } from "@openknot-ts/sql-scheduler";
import { bigint, pgTable, text } from "drizzle-orm/pg-core";

export type { SqlSchedulerOptions as DrizzleSchedulerOptions } from "@openknot-ts/sql-scheduler";

/** The schedules. The store creates the table; list it in a schema that Drizzle migrates. */
export const schedulesTable = pgTable("openknot_schedules", {
  name: text("name").primaryKey(),
  lastTick: bigint("last_tick", { mode: "number" }).notNull(),
  owner: text("owner").notNull(),
  expires: bigint("expires", { mode: "number" }).notNull(),
});

/** The scheduler's store over PostgreSQL. */
export const drizzleScheduler = sqlSchedulerOver(postgres, postgresRows);
