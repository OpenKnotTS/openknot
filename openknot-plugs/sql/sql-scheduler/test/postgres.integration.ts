import { sqlScheduler } from "../src/pg.ts";
import { schedulerContract, ticksRunOnce } from "./contract.ts";
import { postgresClient } from "@openknot-ts/postgres-client";
import { sqlUnitOfWork } from "@openknot-ts/sql-uow/pg";
import { unit } from "@openknot-ts/wire";
import { test } from "node:test";
import pg from "pg";

const url = process.env.DATABASE_URL ?? "";
const options = { skip: url === "" ? "set DATABASE_URL to run against PostgreSQL" : false, timeout: 20_000 };

function storage(role?: string) {
  const pool = postgresClient({
    create: () => new pg.Pool({ connectionString: url, ...(role === undefined ? {} : { options: `-c role=${role}` }) }),
  });
  const transaction = unit({ requirements: { pool }, factory: ({ pool }) => sqlUnitOfWork({ database: pool }) });
  return [pool, transaction, sqlScheduler({ transaction })];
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

test("on PostgreSQL one owner has a tick, and a tick that ran does not come again", options, async () => {
  await query("drop table if exists openknot_schedules");
  await schedulerContract(storage(), query);
});

test("instances that start at the same time create the table once and run each tick once", options, async () => {
  await query("drop table if exists openknot_schedules");
  await ticksRunOnce(() => storage());
});

test("a role that may not create tables uses the one that exists", options, async () => {
  const drop =
    "do $$ begin drop owned by openknot_scheduler_guest; drop role openknot_scheduler_guest; exception when undefined_object then end $$";
  await query(drop, "create role openknot_scheduler_guest");
  try {
    await query("grant select, insert, update on openknot_schedules to openknot_scheduler_guest");
    await schedulerContract(storage("openknot_scheduler_guest"), query);
  } finally {
    await query(drop);
  }
});
