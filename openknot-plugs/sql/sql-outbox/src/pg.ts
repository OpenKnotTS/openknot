import { postgres, postgresClaimLock, sqlOutboxOver } from "./index.ts";
import type { PostgresDatabase, PostgresSession } from "@openknot-ts/sql-uow/pg";
import { postgresRows, postgresTransaction } from "@openknot-ts/sql-uow/pg";

/** The outbox store over PostgreSQL, saving records in the Unit of Work's transaction. */
export const sqlOutbox = sqlOutboxOver<PostgresSession, PostgresDatabase>(postgres, {
  rows: postgresRows,
  claim: (database, lane, text, values) =>
    postgresTransaction(database, async (session) => {
      await postgresRows(session, postgresClaimLock, [lane]);
      return postgresRows(session, text, values);
    }),
});
