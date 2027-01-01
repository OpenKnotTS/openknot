import { schedulerContract } from "../../../sql/sql-scheduler/test/contract.ts";
import { drizzleScheduler, schedulesTable } from "../src/pg.ts";
import { drizzleUnitOfWork } from "@openknot-ts/drizzle-uow";
import { postgresClient } from "@openknot-ts/postgres-client";
import { unit } from "@openknot-ts/wire";
import { drizzle } from "drizzle-orm/node-postgres";
import { getTableConfig } from "drizzle-orm/pg-core";
import assert from "node:assert/strict";
import { test } from "node:test";
import pg from "pg";

const url = process.env.DATABASE_URL ?? "";
const options = { skip: url === "" ? "set DATABASE_URL to run against PostgreSQL" : false, timeout: 20_000 };

test("on PostgreSQL the store keeps its contract, in the table of the schema", options, async () => {
  const client = new pg.Client({ connectionString: url });
  await client.connect();
  try {
    await client.query("drop table if exists openknot_schedules");
    const pool = postgresClient({ create: () => new pg.Pool({ connectionString: url }) });
    const transaction = unit({
      requirements: { pool },
      factory: ({ pool }) => drizzleUnitOfWork({ database: drizzle({ client: pool }) }),
    });
    await schedulerContract([pool, transaction, drizzleScheduler({ transaction })], (text) => client.query(text));
    const { name, columns } = getTableConfig(schedulesTable);
    const { rows } = await client.query<Record<string, unknown>>(
      `select column_name, data_type, is_nullable = 'NO' as required
      from information_schema.columns where table_name = $1 order by ordinal_position`,
      [name],
    );
    assert.deepEqual(
      rows.map((row) => [row.column_name, row.data_type, row.required]),
      columns.map((column) => [column.name, column.getSQLType(), column.notNull]),
    );
  } finally {
    await client.end();
  }
});
