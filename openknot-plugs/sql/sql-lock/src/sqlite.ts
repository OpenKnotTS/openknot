import { sqlite, sqlLockOver } from "./index.ts";
import { sqliteRows } from "@openknot-ts/sql-uow/sqlite";

/** The lock over SQLite, for instances that share the database file. */
export const sqlLock = sqlLockOver(sqlite, sqliteRows);
