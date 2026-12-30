import {
  createDrizzleWriter,
  writerCapability,
  drizzleWriter as writerUnit,
  transaction as transactionContract,
} from "../src/index.ts";
import { createClient } from "@libsql/client";
import { capability, model } from "@openknot-ts/behavior";
import { drizzleUnitOfWork } from "@openknot-ts/drizzle-uow";
import "@openknot-ts/flow/wire";
import { command, defaultUnitOfWork, writer } from "@openknot-ts/flow";
import { composeModule, defineApplication, plug, runApplication, unit } from "@openknot-ts/wire";
import { drizzle } from "drizzle-orm/libsql";
import { sqliteTable, text, integer, primaryKey } from "drizzle-orm/sqlite-core";
import assert from "node:assert/strict";
import { test } from "node:test";
const table = sqliteTable("items", { id: text().primaryKey(), value: text().notNull(), revision: integer().notNull() });
async function setup() {
  const client = createClient({ url: ":memory:" });
  await client.execute("create table items (id text primary key, value text not null, revision integer not null)");
  const database = drizzle({ client });
  const transaction = drizzleUnitOfWork({ database });
  return { client, database, transaction, drizzleWriter: createDrizzleWriter({ transaction }) };
}
test("upserts and deletes one or many rows with receipts", async () => {
  const { client, drizzleWriter } = await setup();
  try {
    const w = drizzleWriter(table, []);
    assert.deepEqual((await w.upsert({ id: "a", value: "one", revision: 1 })).next.value, "one");
    assert.equal((await w.upsert({ id: "a", value: "two", revision: 2 })).next.value, "two");
    assert.equal(
      (
        await w.upsertAll([
          { id: "b", value: "x", revision: 1 },
          { id: "c", value: "y", revision: 1 },
        ])
      ).length,
      2,
    );
    assert.equal((await w.delete({ id: "a" })).previous.id, "a");
    assert.equal((await w.deleteAll([{ id: "b" }, { id: "c" }])).length, 2);
  } finally {
    client.close();
  }
});
test("a capability contributes conditional writes and conflicts", async () => {
  const { client, drizzleWriter } = await setup();
  try {
    const cap = capability<{ revision: number }>()({ name: "revision", fields: ["revision"] });
    const conflict = new Error("conflict");
    const w = drizzleWriter(table, [
      {
        capability: cap,
        implementation: writerCapability({
          write: (state) => {
            const revision = Reflect.get(state, "revision") as number | undefined;
            return {
              stored: revision !== undefined,
              insert: { revision: 1 },
              update: { revision: (revision ?? 0) + 1 },
              where: revision === undefined ? {} : { revision },
              conflict: () => conflict,
            };
          },
        }),
      },
    ]);
    assert.equal((await w.upsert({ id: "a", value: "x" })).next.revision, 1);
    assert.equal((await w.upsert({ id: "a", value: "y", revision: 1 })).next.revision, 2);
    await assert.rejects(w.upsert({ id: "a", value: "z", revision: 1 }), (e) => e === conflict);
    await assert.rejects(w.delete({ id: "a", revision: 1 }), (e) => e === conflict);
    assert.equal((await w.delete({ id: "a", revision: 2 })).previous.revision, 2);
    await assert.rejects(
      drizzleWriter(table, [{ capability: cap, implementation: {} }]).upsert({ id: "b", value: "x" }),
      /revision/,
    );
  } finally {
    client.close();
  }
});
test("two writer capabilities combine their fields, contributions, decisions and conflicts", async () => {
  const { client, drizzleWriter } = await setup();
  try {
    await client.execute(
      "create table combined (id text primary key, value text not null, alpha integer not null default 10, beta integer not null default 20)",
    );
    const combined = sqliteTable("combined", {
      id: text().primaryKey(),
      value: text().notNull(),
      alpha: integer().notNull().default(10),
      beta: integer().notNull().default(20),
    });
    const alpha = capability<{ alpha: number }>()({ name: "alpha", fields: ["alpha"] });
    const beta = capability<{ beta: number }>()({ name: "beta", fields: ["beta"] });
    const first = new Error("first conflict");
    const second = new Error("second conflict");
    let mode: "defaults" | "insert" | "update" | "conflicting" = "defaults";
    let expectedAlpha = 1;
    let expectedBeta = 2;
    const w = drizzleWriter(combined, [
      {
        capability: alpha,
        implementation: writerCapability({
          write: () => ({
            ...(mode === "insert" ? { stored: false, insert: { alpha: 1 } } : {}),
            ...(mode === "update" ? { stored: true, update: { alpha: 3 }, where: { alpha: expectedAlpha } } : {}),
            ...(mode === "conflicting" ? { stored: true } : {}),
            conflict: () => first,
          }),
        }),
      },
      {
        capability: beta,
        implementation: writerCapability({
          write: () => ({
            ...(mode === "insert" ? { stored: false, insert: { beta: 2 } } : {}),
            ...(mode === "update" ? { stored: true, update: { beta: 4 }, where: { beta: expectedBeta } } : {}),
            ...(mode === "conflicting" ? { stored: false } : {}),
            conflict: () => second,
          }),
        }),
      },
    ]);
    // Supplied capability fields cannot enter either the default insert or update.
    assert.deepEqual((await w.upsert({ id: "defaults", value: "a", alpha: 99, beta: 99 })).next, {
      id: "defaults",
      value: "a",
      alpha: 10,
      beta: 20,
    });
    assert.deepEqual((await w.upsert({ id: "defaults", value: "b", alpha: 99, beta: 99 })).next, {
      id: "defaults",
      value: "b",
      alpha: 10,
      beta: 20,
    });
    mode = "insert";
    assert.deepEqual((await w.upsert({ id: "combined", value: "a" })).next, {
      id: "combined",
      value: "a",
      alpha: 1,
      beta: 2,
    });
    mode = "update";
    assert.deepEqual((await w.upsert({ id: "combined", value: "b" })).next, {
      id: "combined",
      value: "b",
      alpha: 3,
      beta: 4,
    });
    expectedAlpha = 3;
    expectedBeta = 99;
    await assert.rejects(w.upsert({ id: "combined", value: "bad" }), (error) => error === first);
    expectedAlpha = 99;
    expectedBeta = 4;
    await assert.rejects(w.upsert({ id: "combined", value: "bad" }), (error) => error === first);
    mode = "conflicting";
    await assert.rejects(
      w.upsert({ id: "combined", value: "bad" }),
      (error) => error instanceof TypeError && error.message === "Conflicting writer capability write decisions",
    );
  } finally {
    client.close();
  }
});
test("model writer uses the same Flow transaction and rolls back", async () => {
  const { client, database, transaction } = await setup();
  try {
    const Item = model<{ id: string; value: string; revision: number }>()({});
    const items = writer(Item);
    const abort = new Error("abort");
    const change = command({
      requirements: { items },
      run: async (_, ctx) => {
        await ctx.items.upsert({ id: "a", value: "x", revision: 1 });
        throw abort;
      },
    });
    const storage = plug({
      port: items,
      requirements: { drizzleWriter: writerUnit },
      bind: ({ drizzleWriter, capabilities }) => drizzleWriter(table, capabilities),
    });
    const app = await runApplication(
      defineApplication({
        modules: [
          composeModule({
            providers: {
              change,
              storage,
              transactions: unit({ provides: transactionContract, factory: () => transaction }),
              uow: plug({ port: defaultUnitOfWork, bind: () => transaction }),
            },
          }),
        ],
      }),
    );
    try {
      const result = await app.withScope((scope) => scope.resolve(change)());
      assert.ok(result.isError);
      assert.deepEqual(await database.select().from(table), []);
    } finally {
      await app.stop();
    }
  } finally {
    client.close();
  }
});

test("conditional upsert applies capability conditions to the conflict update", async () => {
  const { client, drizzleWriter } = await setup();
  try {
    const cap = capability<{ revision: number }>()({ name: "revision", fields: ["revision"] });
    const conflict = new Error("conflict");
    const w = drizzleWriter(table, [
      {
        capability: cap,
        implementation: writerCapability({
          write: () => ({
            insert: { revision: 1 },
            update: { revision: 2 },
            where: { revision: 1 },
            conflict: () => conflict,
          }),
        }),
      },
    ]);
    await w.upsert({ id: "a", value: "first" });
    assert.equal((await w.upsert({ id: "a", value: "second" })).next.revision, 2);
    await assert.rejects(w.upsert({ id: "a", value: "stale" }), (error) => error === conflict);
  } finally {
    client.close();
  }
});

test("an autoincrement key: a state without its key is a plain insert, a state with it a conflict update", async () => {
  const { client, database, transaction } = await setup();
  try {
    await client.execute("create table counters (id integer primary key autoincrement, label text not null)");
    const counters = sqliteTable("counters", {
      id: integer().primaryKey({ autoIncrement: true }),
      label: text().notNull(),
    });
    const w = createDrizzleWriter({ transaction })(counters, []);
    const first = await w.upsert({ label: "first" });
    assert.equal(first.next.id, 1);
    const renamed = await w.upsert({ id: 1, label: "renamed" });
    assert.equal(renamed.next.id, 1);
    assert.deepEqual(await database.select().from(counters), [{ id: 1, label: "renamed" }]);
  } finally {
    client.close();
  }
});

test("the conflict update of a state with its key is limited by the capability's conditions, which a plain insert ignores", async () => {
  const { client, database, transaction } = await setup();
  try {
    await client.execute(
      "create table gated (id integer primary key autoincrement, label text not null, rev integer not null)",
    );
    const gated = sqliteTable("gated", {
      id: integer().primaryKey({ autoIncrement: true }),
      label: text().notNull(),
      rev: integer().notNull(),
    });
    const cap = capability<{ rev: number }>()({ name: "rev", fields: ["rev"] });
    const conflict = new Error("stale");
    const w = createDrizzleWriter({ transaction })(gated, [
      {
        capability: cap,
        implementation: writerCapability({
          write: () => ({ insert: { rev: 0 }, update: { rev: 1 }, where: { rev: 0 }, conflict: () => conflict }),
        }),
      },
    ]);
    const created = await w.upsert({ label: "b" });
    assert.deepEqual([created.next.id, created.next.rev], [1, 0]);
    const changed = await w.upsert({ id: 1, label: "c" });
    assert.deepEqual([changed.next.label, changed.next.rev], ["c", 1]);
    await assert.rejects(w.upsert({ id: 1, label: "d" }), (error) => error === conflict);
    assert.deepEqual(await database.select().from(gated), [{ id: 1, label: "c", rev: 1 }]);
  } finally {
    client.close();
  }
});

test("a stored write with nothing to update reads the row the key and conditions select", async () => {
  const { client, drizzleWriter } = await setup();
  try {
    await drizzleWriter(table, []).upsert({ id: "a", value: "x", revision: 1 });
    const cap = capability<object>()({ name: "touch", fields: [] });
    const conflict = new Error("stale");
    const reading = (revision: number, withConflict: boolean) =>
      drizzleWriter(table, [
        {
          capability: cap,
          implementation: writerCapability({
            write: () => ({
              stored: true,
              where: { revision },
              ...(withConflict ? { conflict: () => conflict } : {}),
            }),
          }),
        },
      ]);
    const read = await reading(1, true).upsert({ id: "a" });
    assert.deepEqual([read.next.value, read.next.revision], ["x", 1]);
    await assert.rejects(reading(2, true).upsert({ id: "a" }), (error) => error === conflict);
    await assert.rejects(
      reading(2, false).upsert({ id: "a" }),
      (error) => error instanceof TypeError && /No row matched the key/.test(error.message),
    );
    await assert.rejects(reading(1, false).upsert({ id: "missing" }), TypeError);
  } finally {
    client.close();
  }
});

test("a state without its key inserts, whatever it updates, and a partial key is refused", async () => {
  const { client, database, transaction } = await setup();
  try {
    await client.execute("create table notes (id integer primary key autoincrement, note text)");
    await client.execute("create table pairs (a text not null, b text not null, note text, primary key (a, b))");
    const notes = sqliteTable("notes", { id: integer().primaryKey({ autoIncrement: true }), note: text() });
    const pairs = sqliteTable("pairs", { a: text().notNull(), b: text().notNull(), note: text() }, (table) => [
      primaryKey({ columns: [table.a, table.b] }),
    ]);
    const drizzleWriter = createDrizzleWriter({ transaction });
    const n = drizzleWriter(notes, []);
    assert.equal((await n.upsert({})).next.id, 1, "nothing to update, no key: a plain insert");
    assert.equal((await n.upsert({ note: "x" })).next.id, 2, "something to update, no key: a plain insert");
    assert.equal((await n.upsert({ id: 1 })).next.id, 1, "its key and nothing else: the conflict update keeps the row");
    assert.equal((await n.upsert({ id: 2, note: "y" })).next.note, "y");
    assert.deepEqual(await database.select().from(notes), [
      { id: 1, note: null },
      { id: 2, note: "y" },
    ]);
    const p = drizzleWriter(pairs, []);
    await assert.rejects(
      p.upsert({ a: "x", note: "partial" }),
      (error) => error instanceof TypeError && /only part of its primary key/.test(error.message),
    );
    assert.equal((await p.upsert({ a: "x", b: "y" })).next.b, "y");
    assert.equal((await database.select().from(pairs)).length, 1);
  } finally {
    client.close();
  }
});

test("stored: false without a key is a plain insert, and with its key a conflict-free insert or the capability's conflict", async () => {
  const { client, database, transaction } = await setup();
  try {
    await client.execute("create table logs (id integer primary key autoincrement, entry text not null)");
    const logs = sqliteTable("logs", { id: integer().primaryKey({ autoIncrement: true }), entry: text().notNull() });
    const cap = capability<object>()({ name: "append", fields: [] });
    const conflict = new Error("exists");
    const w = createDrizzleWriter({ transaction })(logs, [
      {
        capability: cap,
        implementation: writerCapability({ write: () => ({ stored: false, conflict: () => conflict }) }),
      },
    ]);
    assert.equal((await w.upsert({ entry: "first" })).next.id, 1, "the generated key comes back into the receipt");
    assert.equal((await w.upsert({ entry: "second" })).next.id, 2);
    assert.equal((await w.upsert({ id: 7, entry: "chosen" })).next.id, 7);
    await assert.rejects(w.upsert({ id: 7, entry: "again" }), (error) => error === conflict);
    assert.deepEqual(
      (await database.select().from(logs).orderBy(logs.id)).map(({ id, entry }) => [id, entry]),
      [
        [1, "first"],
        [2, "second"],
        [7, "chosen"],
      ],
    );
  } finally {
    client.close();
  }
});

test("a state value without a column is refused before anything is written", async () => {
  const { client, database, drizzleWriter } = await setup();
  try {
    const w = drizzleWriter(table, []);
    const valid = { id: "a", value: "one", revision: 1 };
    const unstorable = { id: "b", value: "two", revision: 1, color: "red" } as { id: string; value: string };
    const refused = (error: unknown) =>
      error instanceof TypeError && error.message === "The items table has no column for the state's color";
    await assert.rejects(w.upsert(unstorable), refused);
    await assert.rejects(w.upsertAll([valid, unstorable]), refused);
    assert.deepEqual(await database.select().from(table), []);
    // Nothing is lost of a field without a value, and a delete stores nothing.
    await w.upsert({ ...valid, color: undefined } as typeof valid);
    await w.delete({ ...valid, color: "red" } as typeof valid);
    // The entity name of a managed state is the model's constant, which a table need not repeat.
    assert.deepEqual((await w.upsert({ entity: "item", ...valid })).next, { entity: "item", ...valid });
  } finally {
    client.close();
  }
});

test("an undefined field clears its column and an omitted one keeps it", async () => {
  const { client, database, drizzleWriter } = await setup();
  try {
    await client.execute(
      "create table notes (id text primary key, title text not null default 'untitled', note text, origin text default 'web')",
    );
    const notes = sqliteTable("notes", {
      id: text().primaryKey(),
      title: text().notNull().default("untitled"),
      note: text(),
      origin: text().default("web"),
    });
    const w = drizzleWriter(notes, []);
    type Note = { id: string; title: string; note?: string | undefined };
    const save = (state: Note) => w.upsert(state as Note & { note?: string });
    await save({ id: "a", title: "one", note: "first" });
    assert.equal((await save({ id: "a", title: "two" })).next.note, "first");
    const cleared = (await save({ id: "a", title: "two", note: undefined })).next;
    // The receipt says what the state said: no value, not a null its type does not have.
    assert.deepEqual(cleared, { id: "a", title: "two", note: undefined, origin: "web" });
    assert.deepEqual(await database.select().from(notes), [{ id: "a", title: "two", note: null, origin: "web" }]);
    // A column that cannot be empty has no absent value to store.
    assert.equal((await save({ id: "a", title: undefined as never })).next.title, "two");
  } finally {
    client.close();
  }
});
