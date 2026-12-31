import { sqlBroker } from "../src/pg.ts";
import { start, storeContract } from "./contract.ts";
import { postgresClient } from "@openknot-ts/postgres-client";
import { sqlUnitOfWork } from "@openknot-ts/sql-uow/pg";
import { unit } from "@openknot-ts/wire";
import assert from "node:assert/strict";
import { test } from "node:test";
import pg from "pg";

const url = process.env.DATABASE_URL ?? "";
const options = { skip: url === "" ? "set DATABASE_URL to run against PostgreSQL" : false, timeout: 20_000 };

function definitions(role?: string) {
  const pool = postgresClient({
    create: () => new pg.Pool({ connectionString: url, ...(role === undefined ? {} : { options: `-c role=${role}` }) }),
  });
  const transaction = unit({ requirements: { pool }, factory: ({ pool }) => sqlUnitOfWork({ database: pool }) });
  return [pool, transaction, sqlBroker({ transaction })];
}

async function query(...statements: string[]): Promise<void> {
  const client = new pg.Client({ connectionString: url });
  await client.connect();
  try {
    for (const statement of statements) {
      await client.query(statement);
    }
  } finally {
    await client.end();
  }
}

const empty = "drop table if exists openknot_instances, openknot_instance_messages";

test("on PostgreSQL the store creates its tables, and keeps instances and their messages", options, async () => {
  await query(empty);
  await storeContract(definitions());
});

test("instances that start at the same time create the tables once", options, async () => {
  await query(empty);
  const started = await Promise.allSettled(Array.from({ length: 8 }, () => start(definitions())));
  await Promise.all(started.map((each) => (each.status === "fulfilled" ? each.value.stop() : undefined)));
  assert.deepEqual(
    started.filter(({ status }) => status === "rejected"),
    [],
  );
});

test("a role that may not create tables uses the ones that exist", options, async () => {
  const drop =
    "do $$ begin drop owned by openknot_broker_guest; drop role openknot_broker_guest; exception when undefined_object then end $$";
  await query(drop, "create role openknot_broker_guest");
  try {
    await query(
      "grant select, insert, update, delete on openknot_instances, openknot_instance_messages to openknot_broker_guest",
    );
    await storeContract(definitions("openknot_broker_guest"));
  } finally {
    await query(drop);
  }
});
