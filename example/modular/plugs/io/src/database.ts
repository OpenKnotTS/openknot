import { drizzleUnitOfWork } from "@openknot-ts/drizzle-uow/sqlite";
import { healthCheck } from "@openknot-ts/health";
import { resource, unit } from "@openknot-ts/wire";
import { drizzle } from "drizzle-orm/node-sqlite";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

// A SQLite file that lives as long as the application.
const directory = resource({
  async initialize() {
    const directory = await mkdtemp(join(tmpdir(), "openknot-modular-"));
    return { value: directory, release: () => rm(directory, { recursive: true, force: true }) };
  },
});

const connect = unit({
  requirements: { directory },
  factory:
    ({ directory }) =>
    () =>
      drizzle({ client: new DatabaseSync(join(directory, "app.db"), { timeout: 500 }) }),
});

export const database = resource({
  requirements: { connect },
  async initialize({ connect }) {
    const database = connect();

    try {
      database.$client.exec(`
        PRAGMA journal_mode = WAL;
        CREATE TABLE roles (id TEXT PRIMARY KEY, name TEXT NOT NULL, active INTEGER NOT NULL);
        CREATE TABLE logs (id TEXT PRIMARY KEY, action TEXT NOT NULL);
      `);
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
