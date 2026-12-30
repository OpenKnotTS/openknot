import { createDrizzleWriter, writerCapability } from "../src/index.ts";
import { capability } from "@openknot-ts/behavior";
import { drizzleUnitOfWork } from "@openknot-ts/drizzle-uow";
import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import { pgTable, text, integer, primaryKey, uuid } from "drizzle-orm/pg-core";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import pg from "pg";
const url = process.env.DATABASE_URL ?? "";
test(
  "PostgreSQL writes rows and applies capability conditions",
  { skip: url ? false : "set DATABASE_URL to run against Postgres" },
  async () => {
    const name = `rows_${randomUUID().slice(0, 8)}`;
    const pool = new pg.Pool({ connectionString: url });
    await pool.query(`CREATE TABLE ${name} (id TEXT PRIMARY KEY, value TEXT NOT NULL, revision INTEGER NOT NULL)`);
    try {
      const table = pgTable(name, { id: text().primaryKey(), value: text().notNull(), revision: integer().notNull() });
      const database = drizzle({ client: pool });
      const drizzleWriter = createDrizzleWriter({ transaction: drizzleUnitOfWork({ database }) });
      const cap = capability<{ revision: number }>()({ name: "revision", fields: ["revision"] });
      const conflict = new Error("conflict");
      const writer = drizzleWriter(table, [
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
      assert.equal((await writer.upsert({ id: "x", value: "a" })).next.revision, 1);
      assert.equal((await writer.upsert({ id: "x", value: "b", revision: 1 })).next.revision, 2);
      await assert.rejects(writer.delete({ id: "x", revision: 1 }), (error) => error === conflict);
      assert.equal((await writer.delete({ id: "x", revision: 2 })).previous.value, "b");
    } finally {
      await pool.query(`DROP TABLE ${name}`);
      await pool.end();
    }
  },
);

test(
  "PostgreSQL upserts into a table whose primary key is GENERATED ALWAYS",
  { skip: url ? false : "set DATABASE_URL to run against Postgres" },
  async () => {
    const name = `identity_${randomUUID().slice(0, 8)}`;
    const pool = new pg.Pool({ connectionString: url });
    await pool.query(
      `CREATE TABLE ${name} (id INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY, name TEXT NOT NULL, stamp INTEGER NOT NULL DEFAULT 0)`,
    );
    try {
      const table = pgTable(name, {
        id: integer().primaryKey().generatedAlwaysAsIdentity(),
        name: text().notNull(),
        stamp: integer().notNull().default(0),
      });
      const database = drizzle({ client: pool });
      const drizzleWriter = createDrizzleWriter({ transaction: drizzleUnitOfWork({ database }) });
      const count = async () => (await database.select().from(table)).length;
      const plain = drizzleWriter(table, []);
      const first = await plain.upsert({ name: "first" });
      assert.equal(typeof first.next.id, "number", "the receipt carries the generated key");
      const id = first.next.id;
      const renamed = await plain.upsert({ id, name: "renamed" });
      assert.equal(renamed.next.id, id);
      assert.equal(renamed.next.name, "renamed");
      assert.equal(await count(), 1, "a state with its key updates the row instead of inserting another");
      assert.deepEqual(
        (await database.select().from(table)).map(({ id, name }) => [id, name]),
        [[id, "renamed"]],
      );
      await assert.rejects(
        plain.upsert({ id: id + 1000, name: "missing" }),
        (error) => error instanceof TypeError && /No row matched the key/.test(error.message),
      );
      assert.equal(await count(), 1);
      const batch = await plain.upsertAll([{ name: "second" }, { id, name: "again" }, { name: "third" }]);
      assert.equal(batch.length, 3);
      assert.equal(batch[1]!.next.id, id);
      assert.equal(new Set(batch.map(({ next }) => next.id)).size, 3);
      assert.deepEqual(
        (await database.select().from(table).orderBy(table.id)).map(({ name }) => name),
        ["again", "second", "third"],
      );
      await assert.rejects(
        plain.upsertAll([{ name: "inserted before the failing state" }, { id: id + 1000, name: "missing" }]),
        TypeError,
      );
      assert.equal((await plain.delete({ id })).previous.id, id);

      const cap = capability<{ stamp: number }>()({ name: "stamp", fields: ["stamp"] });
      const conflict = new Error("conflict");
      const stamped = drizzleWriter(table, [
        {
          capability: cap,
          implementation: writerCapability({
            write: (state) => {
              const stamp = Reflect.get(state, "stamp") as number | undefined;
              return {
                insert: { stamp: 1 },
                update: { stamp: (stamp ?? 0) + 1 },
                where: stamp === undefined ? {} : { stamp },
                conflict: () => conflict,
              };
            },
          }),
        },
      ]);
      const created = await stamped.upsert({ name: "stamped" });
      assert.equal(created.next.stamp, 1);
      const updated = await stamped.upsert({ id: created.next.id, name: "stamped again", stamp: 1 });
      assert.equal(updated.next.id, created.next.id);
      assert.equal(updated.next.stamp, 2);
      await assert.rejects(stamped.upsert({ id: created.next.id, name: "stale", stamp: 1 }), (e) => e === conflict);
      await assert.rejects(stamped.upsert({ id: created.next.id + 1000, name: "missing" }), (e) => e === conflict);
      const only = await database.select().from(table).where(eq(table.id, created.next.id));
      assert.deepEqual(
        only.map(({ name, stamp }) => [name, stamp]),
        [["stamped again", 2]],
      );

      const stampCapability = capability<{ stamp: number }>()({ name: "stamp-only", fields: ["stamp"] });
      const noWhere = drizzleWriter(table, [
        {
          capability: stampCapability,
          implementation: writerCapability({ write: () => ({ insert: { stamp: 7 }, update: { stamp: 8 } }) }),
        },
      ]);
      const touched = await noWhere.upsert({ id: created.next.id, name: "touched" });
      assert.equal(touched.next.stamp, 8);
      assert.equal((await noWhere.upsert({ name: "inserted" })).next.stamp, 7);
      const onlyKey = drizzleWriter(table, [
        { capability: stampCapability, implementation: writerCapability({ write: () => ({}) }) },
      ]);
      assert.equal(
        (await onlyKey.upsert({ id: created.next.id })).next.name,
        "touched",
        "nothing to update reads the row",
      );
      await assert.rejects(onlyKey.upsert({ id: created.next.id + 1000 }), TypeError);
    } finally {
      await pool.query(`DROP TABLE ${name}`);
      await pool.end();
    }
  },
);

test(
  "PostgreSQL decides a write by the key when part of a composite key is GENERATED ALWAYS",
  { skip: url ? false : "set DATABASE_URL to run against Postgres" },
  async () => {
    const name = `composite_${randomUUID().slice(0, 8)}`;
    const pool = new pg.Pool({ connectionString: url });
    await pool.query(
      `CREATE TABLE ${name} (tenant TEXT NOT NULL, id INTEGER GENERATED ALWAYS AS IDENTITY, name TEXT NOT NULL, PRIMARY KEY (tenant, id))`,
    );
    try {
      const table = pgTable(
        name,
        { tenant: text().notNull(), id: integer().generatedAlwaysAsIdentity(), name: text().notNull() },
        (table) => [primaryKey({ columns: [table.tenant, table.id] })],
      );
      const database = drizzle({ client: pool });
      const drizzleWriter = createDrizzleWriter({ transaction: drizzleUnitOfWork({ database }) });
      const count = async () => (await database.select().from(table)).length;
      const plain = drizzleWriter(table, []);
      const created = await plain.upsert({ tenant: "a", name: "one" });
      assert.equal(typeof created.next.id, "number", "the generated part of the key comes back into the receipt");
      const id = created.next.id;
      const renamed = await plain.upsert({ tenant: "a", id, name: "two" });
      assert.equal(renamed.next.id, id);
      assert.equal(renamed.next.name, "two");
      assert.equal(await count(), 1, "the whole key updates the row");
      const partial = (error: unknown) =>
        error instanceof TypeError && /only part of its primary key/.test(error.message);
      await assert.rejects(plain.upsert({ name: "no key" }), partial);
      await assert.rejects(plain.upsert({ id, name: "generated part only" }), partial);
      await assert.rejects(
        plain.upsert({ tenant: "a", name: "ok" }).then(() => plain.upsertAll([{ id, name: "x" }])),
        partial,
      );
      await assert.rejects(
        plain.upsert({ tenant: "b", id, name: "another tenant" }),
        (error) => error instanceof TypeError && /No row matched the key/.test(error.message),
      );
      assert.equal(await count(), 2, "only the valid insert above was written");
      assert.deepEqual(
        (await database.select().from(table).where(eq(table.id, id))).map(({ name }) => name),
        ["two"],
      );

      const decide = (decision: { stored?: boolean; conflict?: () => Error }) =>
        drizzleWriter(table, [
          {
            capability: capability<object>()({ name: "decider", fields: [] }),
            implementation: writerCapability({ write: () => decision }),
          },
        ]);
      const conflict = new Error("duplicate");
      const before = await count();
      await assert.rejects(
        decide({ stored: false, conflict: () => conflict }).upsert({ tenant: "a", id, name: "dup" }),
        (e) => e === conflict,
      );
      await assert.rejects(
        decide({ stored: false }).upsert({ tenant: "a", id, name: "dup" }),
        (error) => error instanceof TypeError && /generated key .* cannot be inserted/.test(error.message),
      );
      assert.equal(await count(), before, "a refused insert writes nothing");
      await assert.rejects(
        decide({ stored: true }).upsert({ tenant: "a", name: "contradiction" }),
        (error) => error instanceof TypeError && /must carry its generated key/.test(error.message),
      );
      assert.equal(await count(), before);
      assert.equal((await decide({ stored: false }).upsert({ tenant: "z", name: "new" })).next.name, "new");
      assert.equal((await decide({ stored: true }).upsert({ tenant: "a", id, name: "stored" })).next.name, "stored");
    } finally {
      await pool.query(`DROP TABLE ${name}`);
      await pool.end();
    }
  },
);

test(
  "PostgreSQL inserts a state without its defaulted key and returns the key",
  { skip: url ? false : "set DATABASE_URL to run against Postgres" },
  async () => {
    const name = `uuid_${randomUUID().slice(0, 8)}`;
    const pool = new pg.Pool({ connectionString: url });
    await pool.query(`CREATE TABLE ${name} (id UUID PRIMARY KEY DEFAULT gen_random_uuid(), label TEXT)`);
    try {
      const table = pgTable(name, { id: uuid().primaryKey().defaultRandom(), label: text() });
      const database = drizzle({ client: pool });
      const writer = createDrizzleWriter({ transaction: drizzleUnitOfWork({ database }) })(table, []);
      const empty = await writer.upsert({});
      assert.match(empty.next.id, /^[0-9a-f-]{36}$/, "the defaulted key comes back into the receipt");
      const labelled = await writer.upsert({ label: "x" });
      assert.notEqual(labelled.next.id, empty.next.id);
      const same = await writer.upsert({ id: empty.next.id });
      assert.equal(same.next.id, empty.next.id, "its key and nothing else leaves the row as it is");
      const renamed = await writer.upsert({ id: labelled.next.id, label: "y" });
      assert.equal(renamed.next.label, "y");
      assert.equal((await database.select().from(table)).length, 2);
    } finally {
      await pool.query(`DROP TABLE ${name}`);
      await pool.end();
    }
  },
);

test(
  "PostgreSQL empties the column of an undefined field and refuses a value without a column",
  { skip: url ? false : "set DATABASE_URL to run against Postgres" },
  async () => {
    const name = `notes_${randomUUID().slice(0, 8)}`;
    const pool = new pg.Pool({ connectionString: url });
    await pool.query(`CREATE TABLE ${name} (id TEXT PRIMARY KEY, note TEXT, origin TEXT DEFAULT 'web')`);
    try {
      const table = pgTable(name, { id: text().primaryKey(), note: text(), origin: text().default("web") });
      const database = drizzle({ client: pool });
      const writer = createDrizzleWriter({ transaction: drizzleUnitOfWork({ database }) })(table, []);
      const save = (state: object) => writer.upsert(state as { id: string });
      await save({ id: "a", note: "first" });
      assert.deepEqual((await save({ id: "a", note: undefined })).next, { id: "a", note: undefined, origin: "web" });
      assert.deepEqual(await database.select().from(table), [{ id: "a", note: null, origin: "web" }]);
      await assert.rejects(save({ id: "b", color: "red" }), /has no column for the state's color/);
      assert.equal((await database.select().from(table)).length, 1);
    } finally {
      await pool.query(`DROP TABLE ${name}`);
      await pool.end();
    }
  },
);
