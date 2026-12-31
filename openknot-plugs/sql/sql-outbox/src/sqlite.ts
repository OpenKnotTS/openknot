import { sqlite, sqlOutboxOver } from "./index.ts";
import { sqliteRows } from "@openknot-ts/sql-uow/sqlite";
import type { DatabaseSync } from "node:sqlite";

/** The outbox store over SQLite, saving records in the Unit of Work's transaction. */
export const sqlOutbox = sqlOutboxOver<DatabaseSync, DatabaseSync>(sqlite, {
  rows: sqliteRows,
  // SQLite runs one write at a time.
  claim: (database, _lane, text, values) => sqliteRows(database, text, values),
});
