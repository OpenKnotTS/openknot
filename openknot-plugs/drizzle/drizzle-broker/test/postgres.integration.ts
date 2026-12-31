import { start, storeContract } from "../../../sql/sql-broker/test/contract.ts";
import { instanceMessagesTable, instancesTable } from "../src/pg.ts";
import { postgres } from "./databases.ts";
import { handledOnce, heldTransactions, keyedDelivery, killedInstance, sharedDelivery } from "./scenarios.ts";
import { getTableConfig } from "drizzle-orm/pg-core";
import assert from "node:assert/strict";
import { test } from "node:test";
import pg from "pg";

const url = process.env.DATABASE_URL ?? "";
const options = { skip: url === "" ? "set DATABASE_URL to run against PostgreSQL" : false, timeout: 20_000 };

async function database(work: (url: string) => Promise<void>): Promise<void> {
  const client = new pg.Client({ connectionString: url });
  await client.connect();
  try {
    await client.query(
      "DROP TABLE IF EXISTS openknot_outbox, openknot_inbox, openknot_instances, openknot_instance_messages",
    );
  } finally {
    await client.end();
  }
  await work(url);
}

test("on PostgreSQL the store keeps instances and their messages", options, () =>
  database((url) => storeContract(postgres(url).definitions)),
);
test("on PostgreSQL instances share topics and queues", options, () => database(sharedDelivery));
test("on PostgreSQL events of one key run in order across instances", options, () => database(keyedDelivery));
test("on PostgreSQL a killed instance's record runs on another one", options, () => database(killedInstance));
test("on PostgreSQL an inbox does the work of an event once, whenever its instance dies", options, () =>
  database(handledOnce),
);
test("on PostgreSQL listeners that hold their transactions do not lock out the queue", options, () =>
  database(heldTransactions),
);

test("on PostgreSQL the schema's tables are the ones the store creates", options, () =>
  database(async () => {
    await (await start(postgres(url).definitions)).stop();
    const client = new pg.Client({ connectionString: url });
    await client.connect();
    try {
      for (const table of [instancesTable, instanceMessagesTable]) {
        const { name, columns, indexes } = getTableConfig(table);
        const { rows } = await client.query<Record<string, unknown>>(
          `select column_name, data_type, is_nullable = 'NO' as required, is_identity = 'YES' as identity
          from information_schema.columns where table_name = $1 order by ordinal_position`,
          [name],
        );
        assert.deepEqual(
          rows.map((row) => [row.column_name, row.data_type, row.required, row.identity]),
          columns.map((column) => [
            column.name,
            column.getSQLType(),
            column.notNull,
            column.generatedIdentity !== undefined,
          ]),
        );
        const created = await client.query<{ name: string }>(
          `select c.relname as name from pg_index i join pg_class c on c.oid = i.indexrelid
          where i.indrelid = $1::regclass and not i.indisprimary`,
          [name],
        );
        assert.deepEqual(
          created.rows.map((row) => row.name),
          indexes.map((index) => index.config.name),
        );
      }
    } finally {
      await client.end();
    }
  }),
);
