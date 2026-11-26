import { drizzleVersioning } from "../src/index.ts";
import { model, success } from "@openknot-ts/behavior";
import { drizzleUnitOfWork } from "@openknot-ts/drizzle-uow";
import { drizzleWriter, transaction as transactionContract } from "@openknot-ts/drizzle-writer";
import { InternalFlowError, command, defaultUnitOfWork, writer } from "@openknot-ts/flow";
import "@openknot-ts/flow/wire";
import { VersionConflict, versioned } from "@openknot-ts/versioning";
import { composeModule, defineApplication, plug, runApplication, unit } from "@openknot-ts/wire";
import { drizzle } from "drizzle-orm/node-postgres";
import { integer, pgTable, primaryKey, text } from "drizzle-orm/pg-core";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import pg from "pg";
const url = process.env.DATABASE_URL ?? "";
test(
  "PostgreSQL rejects concurrent updates and stale deletes",
  { skip: url ? false : "set DATABASE_URL to run against Postgres" },
  async () => {
    const name = `versioned_${randomUUID().slice(0, 8)}`;
    const pool = new pg.Pool({ connectionString: url });
    await pool.query(`CREATE TABLE ${name} (id TEXT PRIMARY KEY, name TEXT NOT NULL, version INTEGER NOT NULL)`);
    const table = pgTable(name, { id: text().primaryKey(), name: text().notNull(), version: integer().notNull() });
    const transaction = drizzleUnitOfWork({ database: drizzle({ client: pool }) });
    const Item = model<{ id: string; name: string }>()({ capabilities: [versioned()] });
    const items = writer(Item);
    const save = command<{ id: string; name: string; version?: number }>()({
      requirements: { items },
      run: async (state, ctx) => success(await ctx.items.upsert(state)),
    });
    const remove = command<{ id: string; name: string; version: number }>()({
      requirements: { items },
      run: async (state, ctx) => success(await ctx.items.delete(state)),
    });
    const binding = plug({
      port: items,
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
              binding,
              drizzleVersioning,
              transactions: unit({ provides: transactionContract, factory: () => transaction }),
              uow: plug({ port: defaultUnitOfWork, bind: () => transaction }),
            },
          }),
        ],
      }),
    );
    try {
      const inserted = await app.withScope((scope) => scope.resolve(save)({ id: "a", name: "first" }));
      assert.ok(!inserted.isError);
      assert.equal(inserted.value.next.version, 1);
      const results = await Promise.all(
        ["second", "third"].map((name) => app.withScope((scope) => scope.resolve(save)({ id: "a", name, version: 1 }))),
      );
      assert.equal(results.filter((result) => !result.isError).length, 1);
      assert.ok(results.some((result) => result.isError && VersionConflict.is(result.error)));
      const stale = await app.withScope((scope) => scope.resolve(remove)({ id: "a", name: "first", version: 1 }));
      assert.ok(stale.isError && VersionConflict.is(stale.error));
      const removed = await app.withScope((scope) => scope.resolve(remove)({ id: "a", name: "current", version: 2 }));
      assert.ok(!removed.isError);
    } finally {
      await app.stop();
      await pool.query(`DROP TABLE ${name}`);
      await pool.end();
    }
  },
);

test(
  "PostgreSQL decides concurrent inserts, rolls batches back and refuses unversioned deletes",
  { skip: url ? false : "set DATABASE_URL to run against Postgres" },
  async () => {
    const name = `members_${randomUUID().slice(0, 8)}`;
    const pool = new pg.Pool({ connectionString: url });
    await pool.query(
      `CREATE TABLE ${name} (tenant TEXT NOT NULL, id TEXT NOT NULL, name TEXT NOT NULL, version INTEGER NOT NULL, PRIMARY KEY (tenant, id))`,
    );
    const table = pgTable(
      name,
      { tenant: text().notNull(), id: text().notNull(), name: text().notNull(), version: integer().notNull() },
      (table) => [primaryKey({ columns: [table.tenant, table.id] })],
    );
    const database = drizzle({ client: pool });
    const transaction = drizzleUnitOfWork({ database });
    const Member = model<{ tenant: string; id: string; name: string }>()({ capabilities: [versioned()] });
    const members = writer(Member);
    const saveAll = command<readonly { tenant: string; id: string; name: string; version?: number }[]>()({
      requirements: { members },
      run: async (states, ctx) => success(await ctx.members.upsertAll(states)),
    });
    const removeAll = command<readonly { tenant: string; id: string; name: string; version: number }[]>()({
      requirements: { members },
      run: async (states, ctx) => success(await ctx.members.deleteAll(states)),
    });
    const binding = plug({
      port: members,
      requirements: { drizzleWriter },
      bind: ({ drizzleWriter, capabilities }) => drizzleWriter(table, capabilities),
    });
    const app = await runApplication(
      defineApplication({
        modules: [
          composeModule({
            providers: {
              saveAll,
              removeAll,
              binding,
              drizzleVersioning,
              transactions: unit({ provides: transactionContract, factory: () => transaction }),
              uow: plug({ port: defaultUnitOfWork, bind: () => transaction }),
            },
          }),
        ],
      }),
    );
    const ids = async () =>
      (await database.select({ tenant: table.tenant, id: table.id }).from(table).orderBy(table.tenant, table.id)).map(
        ({ tenant, id }) => `${tenant}/${id}`,
      );
    try {
      const race = await Promise.all(
        ["one", "two", "three"].map((name) =>
          app.withScope((scope) => scope.resolve(saveAll)([{ tenant: "t", id: "race", name }])),
        ),
      );
      assert.equal(race.filter((result) => !result.isError).length, 1);
      for (const result of race) {
        if (result.isError) {
          const error: unknown = result.error;
          assert.ok(VersionConflict.is(error));
          assert.deepEqual(error.id, { tenant: "t", id: "race" });
        }
      }
      const upsert = await app.withScope((scope) =>
        scope.resolve(saveAll)([
          { tenant: "t", id: "new", name: "new" },
          { tenant: "t", id: "race", name: "stale", version: 9 },
        ]),
      );
      assert.ok(upsert.isError && VersionConflict.is(upsert.error));
      assert.deepEqual(await ids(), ["t/race"]);
      const seeded = await app.withScope((scope) =>
        scope.resolve(saveAll)([
          { tenant: "t", id: "a", name: "a" },
          { tenant: "u", id: "a", name: "a" },
        ]),
      );
      assert.ok(!seeded.isError);
      const deletion = await app.withScope((scope) =>
        scope.resolve(removeAll)([
          { tenant: "t", id: "a", name: "a", version: 1 },
          { tenant: "u", id: "a", name: "a", version: 7 },
        ]),
      );
      assert.ok(deletion.isError && VersionConflict.is(deletion.error));
      assert.deepEqual(await ids(), ["t/a", "t/race", "u/a"]);
      const unversioned = { tenant: "t", id: "a", name: "a" } as {
        tenant: string;
        id: string;
        name: string;
        version: number;
      };
      const refused = await app.withScope((scope) => scope.resolve(removeAll)([unversioned]));
      assert.ok(refused.isError && InternalFlowError.is(refused.error));
      assert.ok(refused.error.cause instanceof TypeError);
      assert.deepEqual(await ids(), ["t/a", "t/race", "u/a"]);
    } finally {
      await app.stop();
      await pool.query(`DROP TABLE ${name}`);
      await pool.end();
    }
  },
);

test(
  "PostgreSQL versions rows whose key is GENERATED ALWAYS",
  { skip: url ? false : "set DATABASE_URL to run against Postgres" },
  async () => {
    const name = `identity_${randomUUID().slice(0, 8)}`;
    const pool = new pg.Pool({ connectionString: url });
    await pool.query(
      `CREATE TABLE ${name} (id INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY, name TEXT NOT NULL, version INTEGER NOT NULL)`,
    );
    const table = pgTable(name, {
      id: integer().primaryKey().generatedAlwaysAsIdentity(),
      name: text().notNull(),
      version: integer().notNull(),
    });
    const database = drizzle({ client: pool });
    const transaction = drizzleUnitOfWork({ database });
    const Item = model<{ id?: number; name: string }>()({ capabilities: [versioned()] });
    const items = writer(Item);
    const save = command<{ id?: number; name: string; version?: number }>()({
      requirements: { items },
      run: async (state, ctx) => success(await ctx.items.upsert(state)),
    });
    const binding = plug({
      port: items,
      requirements: { drizzleWriter },
      bind: ({ drizzleWriter, capabilities }) => drizzleWriter(table, capabilities),
    });
    const app = await runApplication(
      defineApplication({
        modules: [
          composeModule({
            providers: {
              save,
              binding,
              drizzleVersioning,
              transactions: unit({ provides: transactionContract, factory: () => transaction }),
              uow: plug({ port: defaultUnitOfWork, bind: () => transaction }),
            },
          }),
        ],
      }),
    );
    const count = async () => (await database.select().from(table)).length;
    try {
      const inserted = await app.withScope((scope) => scope.resolve(save)({ name: "first" }));
      assert.ok(!inserted.isError);
      const { id } = inserted.value.next;
      assert.ok(typeof id === "number");
      assert.equal(inserted.value.next.version, 1);
      const updated = await app.withScope((scope) => scope.resolve(save)({ id, name: "second", version: 1 }));
      assert.ok(!updated.isError);
      assert.equal(updated.value.next.version, 2);
      assert.equal(updated.value.next.id, id);
      const stale = await app.withScope((scope) => scope.resolve(save)({ id, name: "stale", version: 1 }));
      assert.ok(stale.isError && VersionConflict.is(stale.error));
      const duplicate = await app.withScope((scope) => scope.resolve(save)({ id, name: "duplicate" }));
      assert.ok(duplicate.isError && VersionConflict.is(duplicate.error));
      assert.equal(await count(), 1, "a duplicate insert adds no second row");
      assert.deepEqual(
        (await database.select().from(table)).map(({ name, version }) => [name, version]),
        [["second", 2]],
      );
      const contradiction = await app.withScope((scope) => scope.resolve(save)({ name: "no id", version: 1 }));
      assert.ok(contradiction.isError);
      assert.equal(await count(), 1);
    } finally {
      await app.stop();
      await pool.query(`DROP TABLE ${name}`);
      await pool.end();
    }
  },
);
