import { sqlite, versionedApplication } from "./harness.ts";
import { isExpectedError, model, success } from "@openknot-ts/behavior";
import { drizzleWriter } from "@openknot-ts/drizzle-writer";
import { InternalFlowError, command, writer } from "@openknot-ts/flow";
import "@openknot-ts/flow/wire";
import { VersionConflict, versioned } from "@openknot-ts/versioning";
import { plug } from "@openknot-ts/wire";
import { integer, primaryKey, sqliteTable, text } from "drizzle-orm/sqlite-core";
import assert from "node:assert/strict";
import { test } from "node:test";

const items = sqliteTable("items", { id: text().primaryKey(), name: text().notNull(), version: integer().notNull() });
const itemsDdl = "CREATE TABLE items (id TEXT PRIMARY KEY, name TEXT NOT NULL, version INTEGER NOT NULL)";
const Item = model<{ id: string; name: string; note?: string }>()({ capabilities: [versioned()] });
const itemWriter = writer(Item);
const storage = plug({
  port: itemWriter,
  requirements: { drizzleWriter },
  bind: ({ drizzleWriter, capabilities }) => drizzleWriter(items, capabilities),
});
const save = command<{ id: string; name: string; note?: string; version?: number }>()({
  requirements: { itemWriter },
  run: async (state, ctx) => success(await ctx.itemWriter.upsert(state)),
});
const remove = command<{ id: string; name: string; version: number }>()({
  requirements: { itemWriter },
  run: async (state, ctx) => success(await ctx.itemWriter.delete(state)),
});
const saveAll = command<readonly { id: string; name: string; version?: number }[]>()({
  requirements: { itemWriter },
  run: async (states, ctx) => success(await ctx.itemWriter.upsertAll(states)),
});
const removeAll = command<readonly { id: string; name: string; version: number }[]>()({
  requirements: { itemWriter },
  run: async (states, ctx) => success(await ctx.itemWriter.deleteAll(states)),
});

async function start() {
  const { client, database, transaction } = await sqlite(itemsDdl);
  const app = await versionedApplication(transaction, { storage, save, remove, saveAll, removeAll });
  return {
    app,
    database,
    async stop() {
      await app.stop();
      client.close();
    },
  };
}
function conflictOf(outcome: { readonly isError: boolean; readonly error?: unknown }): VersionConflict {
  assert.ok(outcome.isError);
  const error: unknown = outcome.error;
  assert.ok(VersionConflict.is(error));
  return error;
}
const stored = (id: string, name: string, version: number) => ({ id, name, version });

test("an insert starts at version 1 and every update, stale or concurrent, is checked against the stored version", async () => {
  const { app, database, stop } = await start();
  try {
    const inserted = await app.withScope((scope) => scope.resolve(save)({ id: "a", name: "first" }));
    assert.ok(!inserted.isError);
    assert.deepEqual(inserted.value.next, stored("a", "first", 1));
    const updated = await app.withScope((scope) => scope.resolve(save)({ ...inserted.value.next, name: "second" }));
    assert.ok(!updated.isError);
    assert.deepEqual(updated.value.next, stored("a", "second", 2));
    const stale = await app.withScope((scope) => scope.resolve(save)({ ...inserted.value.next, name: "stale" }));
    assert.ok(isExpectedError(conflictOf(stale)));
    assert.equal(conflictOf(stale).id, "a");
    assert.deepEqual(await database.select().from(items), [stored("a", "second", 2)]);
  } finally {
    await stop();
  }
});

test("an insert over an existing row is a conflict and leaves the row as it was", async () => {
  const { app, database, stop } = await start();
  try {
    await app.withScope((scope) => scope.resolve(save)({ id: "a", name: "first" }));
    const race = await app.withScope((scope) => scope.resolve(save)({ id: "a", name: "second" }));
    assert.ok(race.isError && VersionConflict.is(race.error));
    assert.deepEqual(await database.select().from(items), [stored("a", "first", 1)]);
  } finally {
    await stop();
  }
});

test("a delete removes only the row at the stored version and returns it", async () => {
  const { app, database, stop } = await start();
  try {
    await app.withScope((scope) => scope.resolve(save)({ id: "a", name: "first" }));
    const old = await app.withScope((scope) => scope.resolve(remove)({ id: "a", name: "first", version: 7 }));
    assert.ok(old.isError && VersionConflict.is(old.error));
    assert.equal((await database.select().from(items)).length, 1);
    const removed = await app.withScope((scope) => scope.resolve(remove)({ id: "a", name: "first", version: 1 }));
    assert.ok(!removed.isError);
    assert.equal(removed.value.changeType, "deleted");
    assert.deepEqual(removed.value.previous, stored("a", "first", 1));
    const again = await app.withScope((scope) => scope.resolve(remove)({ id: "a", name: "first", version: 1 }));
    assert.ok(again.isError && VersionConflict.is(again.error));
    assert.deepEqual(await database.select().from(items), []);
  } finally {
    await stop();
  }
});

const causeOf = (outcome: { readonly isError: boolean; readonly error?: unknown }): unknown => {
  assert.ok(outcome.isError);
  assert.ok(InternalFlowError.is(outcome.error));
  return outcome.error.cause;
};

test("a delete without the stored version is a defect before any statement", async () => {
  const { app, database, stop } = await start();
  try {
    await app.withScope((scope) => scope.resolve(save)({ id: "a", name: "first" }));
    const unversioned = { id: "a", name: "first" } as { id: string; name: string; version: number };
    const single = await app.withScope((scope) => scope.resolve(remove)(unversioned));
    const defect = causeOf(single);
    assert.ok(defect instanceof TypeError);
    assert.match(defect.message, /requires the stored state, including its version/);
    const batch = await app.withScope((scope) =>
      scope.resolve(removeAll)([{ id: "a", name: "first", version: 1 }, unversioned]),
    );
    assert.ok(causeOf(batch) instanceof TypeError);
    assert.deepEqual(await database.select().from(items), [stored("a", "first", 1)]);
  } finally {
    await stop();
  }
});

test("versions that are not positive integers are defects", async () => {
  const { app, database, stop } = await start();
  try {
    for (const version of [0, -1, 1.5, Number.NaN]) {
      const outcome = await app.withScope((scope) => scope.resolve(save)({ id: "a", name: "bad", version }));
      const defect = causeOf(outcome);
      assert.ok(defect instanceof TypeError);
      assert.match(defect.message, /positive integer/);
    }
    assert.deepEqual(await database.select().from(items), []);
  } finally {
    await stop();
  }
});

test("receipts carry the stored version, in input order, and keep fields that are not columns", async () => {
  const { app, database, stop } = await start();
  try {
    const inserted = await app.withScope((scope) => scope.resolve(save)({ id: "a", name: "first", note: "kept" }));
    assert.ok(!inserted.isError);
    assert.equal(inserted.value.changeType, "upserted");
    assert.deepEqual(inserted.value.next, { ...stored("a", "first", 1), note: "kept" });
    const batch = await app.withScope((scope) =>
      scope.resolve(saveAll)([
        { id: "c", name: "third" },
        { id: "a", name: "again", version: 1 },
        { id: "b", name: "second" },
      ]),
    );
    assert.ok(!batch.isError);
    assert.deepEqual(
      batch.value.map(({ next }) => [next.id, next.version]),
      [
        ["c", 1],
        ["a", 2],
        ["b", 1],
      ],
    );
    const removed = await app.withScope((scope) =>
      scope.resolve(removeAll)([
        { id: "b", name: "second", version: 1 },
        { id: "c", name: "third", version: 1 },
      ]),
    );
    assert.ok(!removed.isError);
    assert.deepEqual(
      removed.value.map(({ previous }) => previous.id),
      ["b", "c"],
    );
    assert.deepEqual(await database.select().from(items), [stored("a", "again", 2)]);
  } finally {
    await stop();
  }
});

test("a batch that conflicts is rolled back as a whole", async () => {
  const { app, database, stop } = await start();
  try {
    await app.withScope((scope) => scope.resolve(saveAll)([{ id: "a", name: "one" }]));
    const upsert = await app.withScope((scope) =>
      scope.resolve(saveAll)([
        { id: "new", name: "new" },
        { id: "a", name: "stale", version: 9 },
      ]),
    );
    assert.ok(upsert.isError && VersionConflict.is(upsert.error));
    assert.deepEqual(await database.select().from(items), [stored("a", "one", 1)]);
    await app.withScope((scope) => scope.resolve(saveAll)([{ id: "b", name: "two" }]));
    const deletion = await app.withScope((scope) =>
      scope.resolve(removeAll)([
        { id: "b", name: "two", version: 1 },
        { id: "a", name: "one", version: 9 },
      ]),
    );
    assert.ok(deletion.isError && VersionConflict.is(deletion.error));
    assert.deepEqual(await database.select({ id: items.id }).from(items).orderBy(items.id), [{ id: "a" }, { id: "b" }]);
  } finally {
    await stop();
  }
});

const members = sqliteTable(
  "members",
  { tenant: text().notNull(), id: text().notNull(), name: text().notNull(), version: integer().notNull() },
  (table) => [primaryKey({ columns: [table.tenant, table.id] })],
);
const Member = model<{ tenant: string; id: string; name: string }>()({ capabilities: [versioned()] });
const memberWriter = writer(Member);
const memberStorage = plug({
  port: memberWriter,
  requirements: { drizzleWriter },
  bind: ({ drizzleWriter, capabilities }) => drizzleWriter(members, capabilities),
});
const saveMember = command<{ tenant: string; id: string; name: string; version?: number }>()({
  requirements: { memberWriter },
  run: async (state, ctx) => success(await ctx.memberWriter.upsert(state)),
});
const removeMember = command<{ tenant: string; id: string; name: string; version: number }>()({
  requirements: { memberWriter },
  run: async (state, ctx) => success(await ctx.memberWriter.delete(state)),
});

test("composite keys identify the row, name the conflict by their properties and never mix tenants", async () => {
  const { client, database, transaction } = await sqlite(
    "CREATE TABLE members (tenant TEXT NOT NULL, id TEXT NOT NULL, name TEXT NOT NULL, version INTEGER NOT NULL, PRIMARY KEY (tenant, id))",
  );
  const app = await versionedApplication(transaction, { memberStorage, saveMember, removeMember });
  try {
    for (const tenant of ["a", "b"]) {
      const first = await app.withScope((scope) => scope.resolve(saveMember)({ tenant, id: "1", name: tenant }));
      assert.ok(!first.isError);
    }
    const duplicate = await app.withScope((scope) =>
      scope.resolve(saveMember)({ tenant: "a", id: "1", name: "again" }),
    );
    assert.deepEqual(conflictOf(duplicate).id, { tenant: "a", id: "1" });
    const stale = await app.withScope((scope) =>
      scope.resolve(saveMember)({ tenant: "b", id: "1", name: "stale", version: 4 }),
    );
    assert.deepEqual(conflictOf(stale).id, { tenant: "b", id: "1" });
    const staleDelete = await app.withScope((scope) =>
      scope.resolve(removeMember)({ tenant: "a", id: "1", name: "a", version: 2 }),
    );
    assert.ok(staleDelete.isError && VersionConflict.is(staleDelete.error));
    const removed = await app.withScope((scope) =>
      scope.resolve(removeMember)({ tenant: "a", id: "1", name: "a", version: 1 }),
    );
    assert.ok(!removed.isError);
    assert.deepEqual(await database.select().from(members), [{ tenant: "b", id: "1", name: "b", version: 1 }]);
  } finally {
    await app.stop();
    client.close();
  }
});

test("a table without a version column is rejected at the first write", async () => {
  const { client, database, transaction } = await sqlite(
    "CREATE TABLE plain (id TEXT PRIMARY KEY, name TEXT NOT NULL)",
  );
  const plain = sqliteTable("plain", { id: text().primaryKey(), name: text().notNull() });
  const plainStorage = plug({
    port: itemWriter,
    requirements: { drizzleWriter },
    // @ts-expect-error the table does not store the capability's fields
    bind: ({ drizzleWriter, capabilities }) => drizzleWriter(plain, capabilities),
  });
  const app = await versionedApplication(transaction, { plainStorage, save });
  try {
    const outcome = await app.withScope((scope) => scope.resolve(save)({ id: "a", name: "first" }));
    const defect = causeOf(outcome);
    assert.ok(defect instanceof TypeError);
    assert.match(defect.message, /Unknown column: version/);
    assert.deepEqual(await database.select().from(plain), []);
  } finally {
    await app.stop();
    client.close();
  }
});
