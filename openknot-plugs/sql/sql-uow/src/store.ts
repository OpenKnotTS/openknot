import type { RunStatement } from "./index.ts";
import type { Requirement, ResolvedReferences } from "@openknot-ts/wire";
import { resource } from "@openknot-ts/wire";

/** What a store with tables of its own uses of the application's Unit of Work over the database. */
export interface StoreTransaction<Session, Database = Session> {
  readonly session: unknown;
  readonly current: () => Promise<Session>;
  readonly use: <T>(work: (session: Session) => Promise<T>) => Promise<T>;
  readonly useDatabase: <T>(work: (database: Database) => Promise<T>) => Promise<T>;
}

/** A definition of the application's Unit of Work, when its database is one that the store can use. */
export type StoreTransactionOf<T extends Requirement, Session, Database = Session> =
  ResolvedReferences<{ readonly transaction: T }>["transaction"] extends StoreTransaction<Session, Database>
    ? T
    : never;

/** What differs between databases. */
export interface StoreDialect {
  /** The database's clock, in milliseconds. It reads the same instant everywhere within one statement. */
  readonly now: string;
  /** Creates the store's tables unless they exist, for instances that start at the same time as well. */
  readonly tables: readonly string[];
}

/** The name of each table, with the statements that create it and its indexes. */
export type TableDefinitions = Readonly<Record<string, readonly string[]>>;

/** A role without the right to create tables can still use those that a migration made. */
export function postgresDialect(definitions: TableDefinitions): StoreDialect {
  const tables = Object.entries(definitions);
  return {
    now: "(extract(epoch from statement_timestamp()) * 1000)::bigint",
    tables: [
      `do $$ begin
        perform pg_advisory_xact_lock(hashtextextended('${tables[0]?.[0]}', 0));
        ${tables
          .map(([name, statements]) => `if to_regclass('${name}') is null then ${statements.join("; ")}; end if;`)
          .join("\n")}
      end $$`,
    ],
  };
}

/** The statements create what does not exist yet, with `if not exists`. */
export function sqliteDialect(definitions: TableDefinitions): StoreDialect {
  return { now: "cast(unixepoch('subsec') * 1000 as integer)", tables: Object.values(definitions).flat() };
}

/** The Unit of Work among a store's dependencies, whose type the store's options have checked. */
export function storeTransaction<Session, Database = Session>(
  dependencies: unknown,
): StoreTransaction<Session, Database> {
  return (dependencies as { readonly transaction: StoreTransaction<Session, Database> }).transaction;
}

/** Creates a store's tables as the application starts; the store requires it. */
export function storeTables<T extends Requirement, Session>(
  transaction: T,
  { tables }: StoreDialect,
  rows: RunStatement<Session>,
) {
  return resource({
    requirements: { transaction },
    initialize: async (dependencies) => {
      const transaction = storeTransaction<Session>(dependencies);
      for (const table of tables) {
        await transaction.useDatabase((database) => rows(database, table, []));
      }
      return { value: undefined, release() {} };
    },
  });
}

/** The session, to write on, of the current Unit of Work's transaction. Outside one it rejects: `what` had to be in it. */
export function transactionSession<Session>(
  transaction: StoreTransaction<Session, unknown>,
  what: string,
): Promise<Session> {
  return transaction.use(async (session) => {
    if (transaction.session === undefined) {
      throw new TypeError(`${what} in the Unit of Work's transaction.`);
    }
    return session;
  });
}
