import type { RunStatement, SqlUnitOfWork } from "./index.ts";
import { nativeUnitOfWork } from "./index.ts";
import type { Pool, PoolClient } from "pg";

/** Runs SQL: the transaction's connection inside a Unit of Work, the pool outside one. */
export type PostgresSession = Pick<PoolClient, "query">;

export type PostgresDatabase = PostgresSession & Pick<Pool, "connect">;

/** Runs work in a transaction on a connection of its own: commits when it resolves, rolls back when it rejects. */
export async function postgresTransaction<T>(
  database: PostgresDatabase,
  work: (session: PostgresSession) => Promise<T>,
): Promise<T> {
  const client = await database.connect();
  let lost = false;
  try {
    await client.query("begin");
    const value = await work(client);
    // PostgreSQL answers the COMMIT of a transaction that a failed statement aborted with ROLLBACK and no error,
    // although the work may have caught that failure.
    const { command } = await client.query("commit");
    if (command === "ROLLBACK") {
      throw new Error("PostgreSQL rolled the transaction back, since one of its statements had failed.");
    }
    return value;
  } catch (error) {
    try {
      await client.query("rollback");
    } catch (cause) {
      lost = true;
      throw cause;
    }
    throw error;
  } finally {
    // A connection that cannot roll back does not return to the pool.
    client.release(lost);
  }
}

/** The Unit of Work over a node-postgres pool, one transaction and connection for each. */
export function sqlUnitOfWork({
  database,
}: {
  readonly database: PostgresDatabase;
}): SqlUnitOfWork<PostgresSession, PostgresDatabase> {
  return nativeUnitOfWork<PostgresSession, PostgresDatabase>({
    database,
    transaction: (work) => postgresTransaction(database, work),
  });
}

export const postgresRows: RunStatement<PostgresSession> = async (session, text, values) =>
  (await session.query<Record<string, unknown>>(text, [...values])).rows;
