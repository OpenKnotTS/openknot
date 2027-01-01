import { postgres, sqlSchedulerOver } from "./index.ts";
import { postgresRows } from "@openknot-ts/sql-uow/pg";

/** The scheduler's store over PostgreSQL. */
export const sqlScheduler = sqlSchedulerOver(postgres, postgresRows);
