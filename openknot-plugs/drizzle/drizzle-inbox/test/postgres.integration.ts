import { storeContract } from "../../../sql/sql-inbox/test/contract.ts";
import { drizzleInbox, inboxTable } from "../src/pg.ts";
import { drizzleUnitOfWork } from "@openknot-ts/drizzle-uow";
import { postgresClient } from "@openknot-ts/postgres-client";
import { unit } from "@openknot-ts/wire";
import { drizzle } from "drizzle-orm/node-postgres";
import { getTableConfig, pgTable, text } from "drizzle-orm/pg-core";
import assert from "node:assert/strict";
import { test } from "node:test";
import pg from "pg";

const url = process.env.DATABASE_URL ?? "";
const options = { skip: url === "" ? "set DATABASE_URL to run against PostgreSQL" : false, timeout: 20_000 };
const roles = pgTable("drizzle_inbox_roles", { id: text("id").notNull() });

test("on PostgreSQL a message is handled once, in the table that the schema describes", options, async () => {
  const client = new pg.Client({ connectionString: url });
  await client.connect();
  const database = drizzle({ client });
  const pool = postgresClient({ create: () => new pg.Pool({ connectionString: url }) });
  const transaction = unit({
    requirements: { pool },
    factory: ({ pool }) => drizzleUnitOfWork({ database: drizzle({ client: pool }) }),
  });
  const { name, columns, indexes, primaryKeys } = getTableConfig(inboxTable);
  try {
    await client.query(`drop table if exists ${name}, drizzle_inbox_roles`);
    await client.query("create table drizzle_inbox_roles (id text not null)");
    await storeContract(
      {
        transaction,
        store: drizzleInbox({ transaction }),
        save: async (transaction, id) => (await transaction.current()).insert(roles).values({ id }),
      },
      async () => ({
        roles: (await database.select().from(roles)).map(({ id }) => id),
        receipts: await database.select().from(inboxTable),
      }),
    );

    const created = await client.query<Record<string, unknown>>(
      `select column_name, data_type, is_nullable = 'NO' as required from information_schema.columns
      where table_name = $1 order by ordinal_position`,
      [name],
    );
    assert.deepEqual(
      created.rows.map((row) => [row.column_name, row.data_type, row.required]),
      columns.map((column) => [column.name, column.getSQLType(), column.notNull]),
    );
    const keys = await client.query<{ name: string }>(
      `select a.attname as name from pg_index i join pg_attribute a on a.attrelid = i.indrelid and a.attnum = any(i.indkey)
      where i.indrelid = $1::regclass and i.indisprimary order by array_position(i.indkey::int[], a.attnum::int)`,
      [name],
    );
    assert.deepEqual(
      keys.rows.map((row) => row.name),
      primaryKeys[0]!.columns.map((column) => column.name),
    );
    const others = await client.query<{ name: string }>(
      `select c.relname as name from pg_index i join pg_class c on c.oid = i.indexrelid
      where i.indrelid = $1::regclass and not i.indisprimary`,
      [name],
    );
    assert.deepEqual(
      others.rows.map((row) => row.name),
      indexes.map((index) => index.config.name),
    );
  } finally {
    await client.end();
  }
});
