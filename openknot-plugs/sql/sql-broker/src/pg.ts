import { postgres, sqlBrokerOver } from "./index.ts";
import { postgresRows } from "@openknot-ts/sql-uow/pg";

/** The broker store over PostgreSQL. */
export const sqlBroker = sqlBrokerOver(postgres, postgresRows);
