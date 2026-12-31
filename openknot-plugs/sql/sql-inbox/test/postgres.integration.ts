import { sqlInbox } from "../src/pg.ts";
import type { ApplicationOptions } from "./contract.ts";
import { application, Refused, storeContract } from "./contract.ts";
import { postgresClient } from "@openknot-ts/postgres-client";
import { sqlUnitOfWork } from "@openknot-ts/sql-uow/pg";
import { unit } from "@openknot-ts/wire";
import assert from "node:assert/strict";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import pg from "pg";

const url = process.env.DATABASE_URL ?? "";
const options = { skip: url === "" ? "set DATABASE_URL to run against PostgreSQL" : false, timeout: 20_000 };

function storage(role?: string): ApplicationOptions<ReturnType<typeof sqlUnitOfWork>> {
  const pool = postgresClient({
    create: () => new pg.Pool({ connectionString: url, ...(role === undefined ? {} : { options: `-c role=${role}` }) }),
  });
  const transaction = unit({ requirements: { pool }, factory: ({ pool }) => sqlUnitOfWork({ database: pool }) });
  return {
    transaction,
    store: sqlInbox({ transaction }),
    save: async (transaction, id) =>
      (await transaction.current()).query("insert into inbox_roles (id) values ($1)", [id]),
  };
}

async function query(...statements: string[]): Promise<readonly Readonly<Record<string, unknown>>[]> {
  const client = new pg.Client({ connectionString: url });
  await client.connect();
  try {
    let rows: readonly Readonly<Record<string, unknown>>[] = [];
    for (const statement of statements) {
      ({ rows } = await client.query<Record<string, unknown>>(statement));
    }
    return rows;
  } finally {
    await client.end();
  }
}

const empty = ["drop table if exists openknot_inbox, inbox_roles", "create table inbox_roles (id text not null)"];

const kept = async () => ({
  roles: (await query("select id from inbox_roles")).map(({ id }) => String(id)),
  receipts: (await query("select * from openknot_inbox")).map((row) => ({
    consumer: String(row.consumer),
    messageId: String(row.message_id),
    receivedAt: Number(row.received_at),
  })),
});

test("on PostgreSQL the store creates its table, and a message is handled once", options, async () => {
  await query(...empty);
  await storeContract(storage(), kept);
});

test("instances that start at the same time create the table once", options, async () => {
  await query(...empty);
  const started = await Promise.allSettled(Array.from({ length: 8 }, () => application(storage())));
  await Promise.all(started.map((each) => (each.status === "fulfilled" ? each.value.stop() : undefined)));
  assert.deepEqual(
    started.filter(({ status }) => status === "rejected"),
    [],
  );
});

for (const [outcome, succeeds] of [
  ["is skipped once the first one commits", true],
  ["is handled once the first one rolls back", false],
] as const) {
  test(`on PostgreSQL a delivery at the same time as another ${outcome}`, options, async () => {
    await query(...empty);
    // The two deliveries reach two instances.
    const [one, two] = await Promise.all([application(storage()), application(storage())]);
    try {
      const settled = Promise.withResolvers<boolean>();
      const written = Promise.withResolvers<void>();
      const first = one.deliver("m1", "first", () => {
        written.resolve();
        return settled.promise;
      });
      first.catch(() => undefined);
      await written.promise;
      const second = two.deliver("m1", "second");
      // The second waits for the transaction that is recording the same receipt.
      while (
        (await query("select 1 from pg_locks where locktype = 'transactionid' and not granted limit 1")).length === 0
      ) {
        await sleep(5);
      }
      settled.resolve(succeeds);
      if (succeeds) {
        await first;
      } else {
        await assert.rejects(first, Refused.is);
      }
      await second;
      const { roles, receipts } = await kept();
      assert.deepEqual(roles, [succeeds ? "first" : "second"]);
      assert.equal(receipts.length, 1);
    } finally {
      await Promise.all([one.stop(), two.stop()]);
    }
  });
}

test("a role that may not create tables uses the one that exists", options, async () => {
  const drop =
    "do $$ begin drop owned by openknot_inbox_guest; drop role openknot_inbox_guest; exception when undefined_object then end $$";
  await query("delete from openknot_inbox", "delete from inbox_roles", drop, "create role openknot_inbox_guest");
  try {
    await query("grant select, insert, update, delete on openknot_inbox, inbox_roles to openknot_inbox_guest");
    await storeContract(storage("openknot_inbox_guest"), kept);
  } finally {
    await query(drop);
  }
});
