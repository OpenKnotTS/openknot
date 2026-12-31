import type { DrizzleUnitOfWork } from "./index.ts";
import { statement } from "./index.ts";
import type { RunStatement } from "@openknot-ts/sql-uow";
import type { SQLiteUnitOfWorkOptions } from "@openknot-ts/sql-uow/sqlite";
import { sqliteUnitOfWork } from "@openknot-ts/sql-uow/sqlite";
import type { SQL } from "drizzle-orm";
import type { SQLiteAsyncDatabase } from "drizzle-orm/sqlite-core";
import type { DatabaseSync } from "node:sqlite";

/** What `drizzle({ client })` of `drizzle-orm/node-sqlite` returns. */
export type SQLiteDatabase = SQLiteAsyncDatabase<"sync", unknown> & { readonly $client: DatabaseSync };

/**
 * The Unit of Work over Drizzle's `node:sqlite` databases. Drizzle's own transaction ends before asynchronous work
 * does, so this one begins and ends on the connection itself.
 */
export function drizzleUnitOfWork<Database extends SQLiteDatabase>(
  options: SQLiteUnitOfWorkOptions<Database>,
): DrizzleUnitOfWork<Database, Database> {
  return sqliteUnitOfWork({ ...options, connectionOf: ({ $client }) => $client });
}

/** Runs SQL on a Drizzle SQLite database, that of a transaction or the provided one. */
export interface SQLiteSession {
  all(query: SQL): readonly Readonly<Record<string, unknown>>[];
}

export const sqliteRows: RunStatement<SQLiteSession> = async (session, text, values) =>
  session.all(statement(text, values));
