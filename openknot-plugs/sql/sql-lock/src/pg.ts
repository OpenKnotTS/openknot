import { postgres, sqlLockOver } from "./index.ts";
import { postgresRows } from "@openknot-ts/sql-uow/pg";

/** The lock over PostgreSQL. */
export const sqlLock = sqlLockOver(postgres, postgresRows);
