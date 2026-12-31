import { sqliteFile } from "../../../sql/sql-uow/test/sqlite-file.ts";
import { drizzle } from "drizzle-orm/node-sqlite";

/** Drizzle over a SQLite file with a schema, for one test. */
export function drizzleFile(schema = "") {
  const { database: client, connect, ...file } = sqliteFile(schema);
  return { ...file, client, database: drizzle({ client }), connect: () => drizzle({ client: connect() }) };
}
