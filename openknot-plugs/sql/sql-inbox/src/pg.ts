import { postgres, sqlInboxOver } from "./index.ts";
import { postgresRows } from "@openknot-ts/sql-uow/pg";

/** The inbox writers over PostgreSQL, recording receipts in the Unit of Work's transaction. */
export const sqlInbox = sqlInboxOver(postgres, postgresRows);
