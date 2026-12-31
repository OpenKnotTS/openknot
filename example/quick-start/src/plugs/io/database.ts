import { drizzleUnitOfWork } from "@openknot-ts/drizzle-uow/sqlite";
import { healthCheck } from "@openknot-ts/health";
import { config, resource, unit } from "@openknot-ts/wire";
import { drizzle } from "drizzle-orm/node-sqlite";
import { readFile } from "node:fs/promises";
import { DatabaseSync } from "node:sqlite";
import { z } from "zod";

export const databaseConfig = config({ DATABASE_URL: z.string().min(1).default("file:quick-start.db") });

const schema = new URL("../../../schema.sql", import.meta.url);

// A local SQLite file, which other instances of the application share. A connection waits half a second for their locks.
const connect = unit({
  requirements: { databaseConfig },
  factory:
    ({ databaseConfig }) =>
    () =>
      drizzle({ client: new DatabaseSync(databaseConfig.DATABASE_URL, { timeout: 500 }) }),
});

export const database = resource({
  requirements: { connect },
  async initialize({ connect }) {
    const tables = await readFile(schema, "utf8");
    const database = connect();

    try {
      database.$client.exec(tables);
    } catch (error) {
      database.$client.close();
      throw error;
    }

    return {
      value: database,
      release() {
        database.$client.close();
      },
    };
  },
});

export const transaction = unit({
  requirements: { database, connect },
  factory: ({ database, connect }) => drizzleUnitOfWork({ database, connect }),
});

export const databaseHealth = healthCheck({
  name: "database",
  requirements: { database },
  check: async ({ database }) => {
    database.$client.exec("SELECT 1");
    return "up";
  },
});
