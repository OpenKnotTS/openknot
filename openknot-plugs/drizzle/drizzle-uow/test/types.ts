import { drizzleUnitOfWork } from "../src/index.ts";
import { drizzleUnitOfWork as sqliteUnitOfWork } from "../src/sqlite.ts";
import type { UnitOfWorkImplementation } from "@openknot-ts/flow";
import { drizzle } from "drizzle-orm/node-postgres";
import { drizzle as drizzleSqlite } from "drizzle-orm/node-sqlite";
import { integer, pgTable } from "drizzle-orm/pg-core";
import { integer as sqliteInteger, sqliteTable } from "drizzle-orm/sqlite-core";

const rows = pgTable("rows", { id: integer("id").primaryKey() });
const database = drizzle({ connection: "" });
const uow = drizzleUnitOfWork({ database, transactionConfig: () => ({ accessMode: "read only" as const }) });
const implementation: UnitOfWorkImplementation = uow;
void implementation;
void uow.current().then((session) => session.insert(rows).values({ id: 1 }));
// @ts-expect-error Native transaction operations retain the schema's input types.
void uow.current().then((session) => session.insert(rows).values({ id: "wrong" }));
// @ts-expect-error Transaction configuration is inferred from the selected driver.
drizzleUnitOfWork({ database, transactionConfig: () => ({ accessMode: "wrong" }) });
declare const syncDatabase: { transaction<T>(work: (session: object) => T): T };
// @ts-expect-error A synchronous driver cannot await asynchronous Flow work.
drizzleUnitOfWork({ database: syncDatabase });

const files = sqliteTable("rows", { id: sqliteInteger("id").primaryKey() });
const connect = () => drizzleSqlite(":memory:");
const sqlite = sqliteUnitOfWork({ database: connect(), connect });
void sqlite.current().then((session) => session.insert(files).values({ id: 1 }));
// @ts-expect-error The sessions of SQLite retain the schema's input types as well.
void sqlite.current().then((session) => session.insert(files).values({ id: "wrong" }));
// @ts-expect-error Transactions on the provided connection would take in what runs outside them.
sqliteUnitOfWork({ database: connect() });
// @ts-expect-error A Drizzle SQLite database needs the Unit of Work that opens connections.
drizzleUnitOfWork({ database: connect() });
