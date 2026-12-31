import type { UnitOfWorkOptions } from "@openknot-ts/flow";
import type { RunStatement, SqlUnitOfWork } from "@openknot-ts/sql-uow";
import { nativeUnitOfWork } from "@openknot-ts/sql-uow";
import type { SQL } from "drizzle-orm";
import { is, sql } from "drizzle-orm";
import type { MySqlAsyncDatabase, MySqlQueryResultHKT } from "drizzle-orm/mysql-core";
import type { PgQueryResultHKT } from "drizzle-orm/pg-core";
import { PgAsyncDatabase } from "drizzle-orm/pg-core";

type NativeDatabase =
  | Pick<PgAsyncDatabase<PgQueryResultHKT>, "transaction">
  | Pick<MySqlAsyncDatabase<MySqlQueryResultHKT>, "transaction">;

/** Keeps the callback/config correlation across Drizzle's different native transaction signatures. */
export type DrizzleDatabase<Session, Config = unknown> = NativeDatabase & {
  transaction<T>(work: (session: Session) => Promise<T>, config?: Config): Promise<T>;
};

export type DrizzleUnitOfWork<Session, Database> = SqlUnitOfWork<Session, Database>;

export interface DrizzleUnitOfWorkOptions<Session, Config> {
  readonly database: DrizzleDatabase<Session, Config>;
  readonly transactionConfig?: (options: UnitOfWorkOptions) => NoInfer<Config>;
}

/**
 * PostgreSQL answers the COMMIT of a transaction that a failed statement aborted with a rollback and no error, although
 * the work may have caught that failure. Such a transaction refuses any statement, so this one fails it instead.
 */
async function refuseAborted(session: unknown): Promise<void> {
  if (is(session, PgAsyncDatabase)) {
    await session.execute(sql`select 1`);
  }
}

/** The driver owns commit/rollback; Flow owns hooks, effects and publications. */
export function drizzleUnitOfWork<Session, Config, Database extends DrizzleDatabase<Session, Config>>(
  options: DrizzleUnitOfWorkOptions<Session, Config> & {
    readonly database: Database;
  },
): DrizzleUnitOfWork<Session, Database> {
  const { database, transactionConfig } = options;

  return nativeUnitOfWork<Session, Database>({
    database,
    async transaction(work, execution) {
      await database.transaction(async (session) => {
        await work(session);
        // Read-only work has nothing to lose to a rollback.
        if (execution.mode === "read-write") {
          await refuseAborted(session);
        }
      }, transactionConfig?.(execution));
    },
  });
}

/** A statement in plain SQL, with its values as `$1`, `$2` and so on, for the methods of Drizzle that run one. */
export function statement(text: string, values: readonly unknown[] = []): SQL {
  return sql.join(
    text.split(/\$(\d+)/).map((part, index) => (index % 2 === 0 ? sql.raw(part) : sql`${values[Number(part) - 1]}`)),
  );
}

/** Runs SQL: Drizzle's PostgreSQL transaction inside a Unit of Work, the database outside one. */
export interface PostgresSession {
  execute(query: SQL, mode: "objects"): PromiseLike<readonly Readonly<Record<string, unknown>>[]>;
}

export interface PostgresDatabase extends PostgresSession {
  transaction<T>(work: (session: PostgresSession) => Promise<T>): Promise<T>;
}

export const postgresRows: RunStatement<PostgresSession> = async (session, text, values) =>
  session.execute(statement(text, values), "objects");
