import type { RunStatement, SqlUnitOfWork } from "./index.ts";
import { nativeUnitOfWork } from "./index.ts";
import type { DatabaseSync } from "node:sqlite";

export interface SQLiteUnitOfWorkOptions<Session> {
  /** The connection for what runs outside a transaction. The application closes it. */
  readonly database: Session;
  /** Opens another connection to the same file. Each transaction has one of its own, which is closed at its end. */
  readonly connect: () => Session;
}

/** The Unit of Work over sessions that each run on a connection of their own, as a query builder's do. */
export function sqliteUnitOfWork<Session>({
  database,
  connect,
  connectionOf,
}: SQLiteUnitOfWorkOptions<Session> & {
  readonly connectionOf: (session: Session) => DatabaseSync;
}): SqlUnitOfWork<Session, Session> {
  return nativeUnitOfWork<Session, Session>({
    database,
    singleWriter: true,
    async transaction(work, { mode }) {
      const session = connect();
      const connection = connectionOf(session);
      try {
        connection.exec(mode === "read-write" ? "begin immediate" : "begin");
        await work(session);
        connection.exec("commit");
      } finally {
        // It rolls back what is not committed.
        connection.close();
      }
    },
  });
}

/** The Unit of Work over `node:sqlite`. A command takes SQLite's write lock as its transaction opens. */
export function sqlUnitOfWork(
  options: SQLiteUnitOfWorkOptions<DatabaseSync>,
): SqlUnitOfWork<DatabaseSync, DatabaseSync> {
  return sqliteUnitOfWork({ ...options, connectionOf: (connection) => connection });
}

export const sqliteRows: RunStatement<DatabaseSync> = async (session, text, values) =>
  session.prepare(text).all(Object.fromEntries(values.map((value, index) => [`$${index + 1}`, value])));
