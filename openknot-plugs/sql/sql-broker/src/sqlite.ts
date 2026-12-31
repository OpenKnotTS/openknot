import { sqlBrokerOver, sqlite } from "./index.ts";
import { sqliteRows } from "@openknot-ts/sql-uow/sqlite";

/** The broker store over SQLite, for instances that share the database file. */
export const sqlBroker = sqlBrokerOver(sqlite, sqliteRows);
