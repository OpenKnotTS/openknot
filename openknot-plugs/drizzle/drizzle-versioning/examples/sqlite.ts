import { drizzleVersioning } from "../src/index.ts";
import { model, success } from "@openknot-ts/behavior";
import { drizzleUnitOfWork } from "@openknot-ts/drizzle-uow/sqlite";
import { drizzleWriter, transaction as transactionContract } from "@openknot-ts/drizzle-writer";
import { command, defaultUnitOfWork, writer } from "@openknot-ts/flow";
import "@openknot-ts/flow/wire";
import { VersionConflict, versioned } from "@openknot-ts/versioning";
import { composeModule, defineApplication, plug, runApplication, unit } from "@openknot-ts/wire";
import { drizzle } from "drizzle-orm/node-sqlite";
import { integer, sqliteTable, text } from "drizzle-orm/sqlite-core";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

const table = sqliteTable("roles", { id: text().primaryKey(), name: text().notNull(), version: integer().notNull() });
const directory = await mkdtemp(join(tmpdir(), "openknot-versioning-example-"));
const connect = () => drizzle({ client: new DatabaseSync(join(directory, "app.db"), { timeout: 500 }) });
const database = connect();
database.$client.exec("CREATE TABLE roles (id TEXT PRIMARY KEY, name TEXT NOT NULL, version INTEGER NOT NULL)");
const transaction = drizzleUnitOfWork({ database, connect });
const Role = model<{ id: string; name: string }>()({ capabilities: [versioned()] });
const roles = writer(Role);
const save = command<{ id: string; name: string; version?: number }>()({
  requirements: { roles },
  run: async (state, ctx) => success(await ctx.roles.upsert(state)),
});
const remove = command<{ id: string; name: string; version: number }>()({
  requirements: { roles },
  run: async (state, ctx) => success(await ctx.roles.delete(state)),
});
const storage = plug({
  port: roles,
  requirements: { drizzleWriter },
  bind: ({ drizzleWriter, capabilities }) => drizzleWriter(table, capabilities),
});
const app = await runApplication(
  defineApplication({
    modules: [
      composeModule({
        providers: {
          save,
          remove,
          storage,
          drizzleVersioning,
          transactions: unit({ provides: transactionContract, factory: () => transaction }),
          uow: plug({ port: defaultUnitOfWork, bind: () => transaction }),
        },
      }),
    ],
  }),
);
try {
  await app.withScope(async (scope) => {
    const created = await scope.resolve(save)({ id: "r1", name: "admin" });
    if (created.isError) {
      throw created.error;
    }
    const renamed = await scope.resolve(save)({ ...created.value.next, name: "root" });
    if (renamed.isError) {
      throw renamed.error;
    }
    console.log(`Saved ${renamed.value.next.name} at version ${renamed.value.next.version}.`);
    const stale = await scope.resolve(save)({ ...created.value.next, name: "stale" });
    if (!stale.isError || !VersionConflict.is(stale.error)) {
      throw new Error("Expected a version conflict");
    }
    console.log(`A write from version ${created.value.next.version} was rejected: VersionConflict.`);
    const removed = await scope.resolve(remove)(renamed.value.next);
    if (removed.isError) {
      throw removed.error;
    }
  });
} finally {
  await app.stop();
  database.$client.close();
  await rm(directory, { recursive: true, force: true });
}
