import { sqlLock } from "../src/pg.ts";
import { lockContract, start } from "./contract.ts";
import { lock } from "@openknot-ts/lock/wire";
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
  return { transaction, definitions: [pool, transaction, sqlLock({ transaction })] };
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

test("on PostgreSQL one holder has the lock, for its lease, with a growing token", options, async () => {
  await query("drop table if exists openknot_locks");
  await lockContract(storage().definitions);
});

test(
  "instances that start at the same time create the table once, and one of them gets the lock",
  options,
  async () => {
    await query("drop table if exists openknot_locks");
    const apps = await Promise.all(Array.from({ length: 6 }, () => start(storage().definitions)));
    try {
      const tokens: number[] = [];
      // Attempts overlap by chance: each round is one more race for the same lock.
      for (let round = 0; round < 50; round++) {
        const attempts = apps.map(() => Promise.withResolvers<void>());
        const results = await Promise.all(
          apps.map(async (app, index) => {
            const result = await app.resolve(lock).tryRun("race", { leaseMs: 10_000 }, async ({ token }) => {
              tokens.push(token);
              // The holder keeps the lock until every other attempt has its answer.
              attempts[index]!.resolve();
              await Promise.all(attempts.map(({ promise }) => promise));
            });
            attempts[index]!.resolve();
            return result.acquired;
          }),
        );
        assert.equal(results.filter(Boolean).length, 1, `round ${round}`);
      }
      assert.deepEqual(
        tokens,
        tokens.toSorted((a, b) => a - b),
      );
      assert.equal(new Set(tokens).size, tokens.length);
    } finally {
      await Promise.all(apps.map((app) => app.stop()));
    }
  },
);

test("a lock that a transaction takes holds for the others at once, also after a rollback", options, async () => {
  const { transaction, definitions } = storage();
  const app = await start(definitions);
  try {
    const { tryRun } = app.resolve(lock);
    const unitOfWork = app.resolve(transaction);
    const refused = new Error("refused");
    const work = unitOfWork.transaction(
      async () => {
        await (await unitOfWork.current()).query("select 1");
        await tryRun("transaction", { leaseMs: 10_000 }, async () => {
          assert.equal((await tryRun("transaction", { leaseMs: 10_000 }, async () => 1)).acquired, false);
          const { rows } = await unitOfWork.database.query("select 1 from openknot_locks where name = 'transaction'");
          assert.equal(rows.length, 1);
        });
        throw refused;
      },
      { mode: "read-write", signal: new AbortController().signal, actor: undefined },
    );
    await assert.rejects(work, (error) => error === refused);
    assert.equal((await tryRun("transaction", { leaseMs: 10_000 }, async () => 1)).acquired, true);
  } finally {
    await app.stop();
  }
});

test("a role that may not create tables uses the one that exists", options, async () => {
  const drop =
    "do $$ begin drop owned by openknot_lock_guest; drop role openknot_lock_guest; exception when undefined_object then end $$";
  await query(drop, "create role openknot_lock_guest");
  try {
    await query("grant select, insert, update, delete on openknot_locks to openknot_lock_guest");
    await lockContract(storage("openknot_lock_guest").definitions);
  } finally {
    await query(drop);
  }
});
