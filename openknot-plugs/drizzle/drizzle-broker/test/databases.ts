import { drizzleBroker as pgBroker } from "../src/pg.ts";
import { drizzleBroker as sqliteBroker } from "../src/sqlite.ts";
import type { Storage } from "./cluster.ts";
import { leaseMs } from "./cluster.ts";
import { drizzleInbox as pgInbox } from "@openknot-ts/drizzle-inbox/pg";
import { drizzleInbox as sqliteInbox } from "@openknot-ts/drizzle-inbox/sqlite";
import { drizzleOutbox as pgOutbox } from "@openknot-ts/drizzle-outbox/pg";
import { drizzleOutbox as sqliteOutbox } from "@openknot-ts/drizzle-outbox/sqlite";
import { drizzleUnitOfWork as pgUnitOfWork } from "@openknot-ts/drizzle-uow";
import { drizzleUnitOfWork as sqliteUnitOfWork } from "@openknot-ts/drizzle-uow/sqlite";
import { postgresClient } from "@openknot-ts/postgres-client";
import { unit } from "@openknot-ts/wire";
import { drizzle as drizzlePg } from "drizzle-orm/node-postgres";
import { drizzle as drizzleSqlite } from "drizzle-orm/node-sqlite";
import { DatabaseSync } from "node:sqlite";
import pg from "pg";

/** Writes of other processes hold the lock briefly; `node:sqlite` blocks this process while it waits for them. */
const busyMs = 250;

export function sqlite(url: string): Storage {
  const connect = () => drizzleSqlite({ client: new DatabaseSync(url, { timeout: busyMs }) });
  const transaction = unit({ factory: () => sqliteUnitOfWork({ database: connect(), connect }) });
  return {
    transaction,
    definitions: [
      transaction,
      sqliteBroker({ transaction }),
      sqliteOutbox({ transaction, leaseMs }),
      sqliteInbox({ transaction }),
    ],
  };
}

export function postgres(url: string): Storage {
  const pool = postgresClient({ create: () => new pg.Pool({ connectionString: url, max: 5 }) });
  const transaction = unit({
    requirements: { pool },
    factory: ({ pool }) => pgUnitOfWork({ database: drizzlePg({ client: pool }) }),
  });
  return {
    transaction,
    definitions: [
      pool,
      transaction,
      pgBroker({ transaction }),
      pgOutbox({ transaction, leaseMs }),
      pgInbox({ transaction }),
    ],
  };
}

export const storageOf = (url: string): Storage => (url.startsWith("file:") ? sqlite(url) : postgres(url));
