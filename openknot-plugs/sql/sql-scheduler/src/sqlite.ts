import { sqlite, sqlSchedulerOver } from "./index.ts";
import { sqliteRows } from "@openknot-ts/sql-uow/sqlite";

/** The scheduler's store over SQLite, for instances that share the database file. */
export const sqlScheduler = sqlSchedulerOver(sqlite, sqliteRows);
