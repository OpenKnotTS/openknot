import { sqlite, sqlInboxOver } from "./index.ts";
import { sqliteRows } from "@openknot-ts/sql-uow/sqlite";

/** The inbox writers over SQLite, recording receipts in the Unit of Work's transaction. */
export const sqlInbox = sqlInboxOver(sqlite, sqliteRows);
