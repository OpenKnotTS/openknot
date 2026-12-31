import { sqlOutbox } from "../src/pg.ts";
import { leaseMs, start, storeContract } from "./contract.ts";
import { outboxStore } from "@openknot-ts/outbox";
import { postgresClient } from "@openknot-ts/postgres-client";
import { sqlUnitOfWork } from "@openknot-ts/sql-uow/pg";
import { unit } from "@openknot-ts/wire";
import assert from "node:assert/strict";
import { test } from "node:test";
import pg from "pg";

const url = process.env.DATABASE_URL ?? "";
const options = { skip: url === "" ? "set DATABASE_URL to run against PostgreSQL" : false, timeout: 20_000 };

function storage(role?: string) {
  const pool = postgresClient({
    create: () => new pg.Pool({ connectionString: url, ...(role === undefined ? {} : { options: `-c role=${role}` }) }),
  });
  const transaction = unit({ requirements: { pool }, factory: ({ pool }) => sqlUnitOfWork({ database: pool }) });
  return { transaction, definitions: [pool, transaction, sqlOutbox({ transaction, leaseMs })] };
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

const empty = "drop table if exists openknot_outbox";

test("on PostgreSQL the store creates its table, and keeps, claims and removes records", options, async () => {
  await query(empty);
  const { transaction, definitions } = storage();
  await storeContract(definitions, (app) => app.resolve(transaction));
});

test("instances that start at the same time create the table once", options, async () => {
  await query(empty);
  const started = await Promise.allSettled(Array.from({ length: 8 }, () => start(storage().definitions)));
  await Promise.all(started.map((each) => (each.status === "fulfilled" ? each.value.stop() : undefined)));
  assert.deepEqual(
    started.filter(({ status }) => status === "rejected"),
    [],
  );
});

test("owners that claim a name at the same time never share it", options, async () => {
  const app = await start(storage().definitions);
  try {
    const store = app.resolve(outboxStore);
    await query("insert into openknot_outbox (id, name, message) select n, 'race', '{}' from generate_series(1, 20) n");
    // Claims overlap by chance: each round is one more race for the same records.
    for (let round = 0; round < 100; round++) {
      const claims = await Promise.all(["one", "two", "three", "four"].map((owner) => store.claim("race", owner, 50)));
      assert.deepEqual(claims.map(({ length }) => length).toSorted(), [0, 0, 0, 20], `round ${round}`);
      const winner = ["one", "two", "three", "four"][claims.findIndex(({ length }) => length > 0)]!;
      await store.release(
        claims.flat().map(({ id }) => id),
        winner,
      );
    }
  } finally {
    await app.stop();
    await query("delete from openknot_outbox");
  }
});

test("a role that may not create tables uses the one that exists", options, async () => {
  const drop =
    "do $$ begin drop owned by openknot_outbox_guest; drop role openknot_outbox_guest; exception when undefined_object then end $$";
  await query(drop, "create role openknot_outbox_guest");
  try {
    await query("grant select, insert, update, delete on openknot_outbox to openknot_outbox_guest");
    const { transaction, definitions } = storage("openknot_outbox_guest");
    await storeContract(definitions, (app) => app.resolve(transaction));
  } finally {
    await query(drop);
  }
});
