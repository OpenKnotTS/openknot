import { drizzleInbox } from "../src/pg.ts";
import { application, Refused } from "./application.ts";
import { drizzleUnitOfWork } from "@openknot-ts/drizzle-uow";
import { postgresClient } from "@openknot-ts/postgres-client";
import { unit } from "@openknot-ts/wire";
import { drizzle } from "drizzle-orm/node-postgres";
import { pgTable, text } from "drizzle-orm/pg-core";
import assert from "node:assert/strict";
import type { TestContext } from "node:test";
import { test } from "node:test";
import { setTimeout as wait } from "node:timers/promises";
import pg from "pg";

const url = process.env.DATABASE_URL ?? "";
const skip = url === "" ? "set DATABASE_URL to run against Postgres" : false;
const roles = pgTable("inbox_roles", { id: text("id").notNull() });

async function started(t: TestContext) {
  const client = new pg.Client({ connectionString: url });
  await client.connect();
  await client.query(`
    DROP TABLE IF EXISTS openknot_inbox, inbox_roles;
    CREATE TABLE inbox_roles (id text NOT NULL);
    CREATE TABLE openknot_inbox (consumer text NOT NULL, message_id text NOT NULL, received_at bigint NOT NULL,
      PRIMARY KEY (consumer, message_id));`);
  const postgres = postgresClient({
    create: () => new pg.Pool({ connectionString: url }).on("error", () => undefined),
  });
  const transaction = unit({
    requirements: { postgres },
    factory: ({ postgres }) => drizzleUnitOfWork({ database: drizzle({ client: postgres }) }),
  });
  const app = await application({
    transaction,
    store: drizzleInbox({ transaction }),
    save: async (transaction, id) => (await transaction.current()).insert(roles).values({ id }),
  });
  t.after(async () => {
    await app.stop();
    await client.end();
  });
  const count = async (query: string) => Number((await client.query(query)).rows[0].count);
  return {
    ...app,
    kept: async () => ({
      roles: await count("SELECT count(*) FROM inbox_roles"),
      receipts: await count("SELECT count(*) FROM openknot_inbox"),
    }),
    /** Resolves once a delivery waits for the transaction that is recording the same receipt. */
    async waited() {
      while (!(await count("SELECT count(*) FROM pg_locks WHERE locktype = 'transactionid' AND NOT granted"))) {
        await wait(5);
      }
    },
  };
}

test("on PostgreSQL a message is handled once, and its receipt can be forgotten", { skip }, async (t) => {
  const { deliver, forget, kept } = await started(t);
  await assert.rejects(
    deliver("m1", "r1", async () => false),
    Refused.is,
  );
  assert.deepEqual(await kept(), { roles: 0, receipts: 0 });
  await deliver("m1", "r1");
  await deliver("m1", "r1");
  assert.deepEqual(await kept(), { roles: 1, receipts: 1 });
  await forget(Date.now() + 60_000);
  assert.deepEqual(await kept(), { roles: 1, receipts: 0 });
});

for (const [outcome, succeeds] of [
  ["is skipped once the first one commits", true],
  ["is handled once the first one rolls back", false],
] as const) {
  test(`on PostgreSQL a delivery at the same time as another ${outcome}`, { skip, timeout: 10_000 }, async (t) => {
    const { deliver, kept, waited } = await started(t);
    const settled = Promise.withResolvers<boolean>();
    const written = Promise.withResolvers<void>();
    const first = deliver("m1", "first", () => {
      written.resolve();
      return settled.promise;
    });
    first.catch(() => undefined);
    await written.promise;
    const second = deliver("m1", "second");
    await waited();
    settled.resolve(succeeds);
    if (succeeds) {
      await first;
    } else {
      await assert.rejects(first, Refused.is);
    }
    await second;
    assert.deepEqual(await kept(), { roles: 1, receipts: 1 });
  });
}
