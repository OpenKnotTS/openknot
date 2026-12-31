import { drizzleInbox, inboxTable } from "../src/sqlite.ts";
import { application, Refused } from "./application.ts";
import { createClient } from "@libsql/client";
import { drizzleUnitOfWork } from "@openknot-ts/drizzle-uow";
import { InternalFlowError } from "@openknot-ts/flow";
import { unit } from "@openknot-ts/wire";
import { drizzle } from "drizzle-orm/libsql";
import { sqliteTable, text } from "drizzle-orm/sqlite-core";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";
import { test } from "node:test";

const roles = sqliteTable("roles", { id: text("id").notNull() });

async function started(t: TestContext, options: { readonly native?: false } = {}) {
  const directory = await mkdtemp(join(tmpdir(), "openknot-inbox-"));
  const client = createClient({ url: `file:${join(directory, "app.db")}` });
  await client.executeMultiple(`
    PRAGMA journal_mode = WAL;
    CREATE TABLE roles (id TEXT NOT NULL);
    CREATE TABLE openknot_inbox (consumer TEXT NOT NULL, message_id TEXT NOT NULL, received_at INTEGER NOT NULL,
      PRIMARY KEY (consumer, message_id));
  `);
  const database = drizzle({ client });
  const transaction = unit({ factory: () => drizzleUnitOfWork({ database }) });
  const app = await application({
    ...options,
    transaction,
    store: drizzleInbox({ transaction }),
    save: async (transaction, id) => (await transaction.current()).insert(roles).values({ id }),
  });
  t.after(async () => {
    await app.stop();
    client.close();
    await rm(directory, { recursive: true, force: true });
  });
  return {
    ...app,
    async kept() {
      const receipts = await database.select().from(inboxTable);
      return {
        roles: (await database.select().from(roles)).map(({ id }) => id),
        receipts: receipts.map(({ consumer, messageId }) => `${consumer}:${messageId}`),
      };
    },
    receivedAt: async () => (await database.select().from(inboxTable)).map(({ receivedAt }) => receivedAt),
  };
}

test("a message and its receipt are stored together, and the message is handled once", async (t) => {
  const { deliver, kept } = await started(t);
  await deliver("m1", "r1");
  await deliver("m1", "r1");
  await deliver("m2", "r2");
  assert.deepEqual(await kept(), { roles: ["r1", "r2"], receipts: ["roles:m1", "roles:m2"] });
});

test("a rollback stores neither, and the message is handled when it comes again", async (t) => {
  const { deliver, kept } = await started(t);
  await assert.rejects(
    deliver("m1", "r1", async () => false),
    Refused.is,
  );
  assert.deepEqual(await kept(), { roles: [], receipts: [] });
  await deliver("m1", "r1");
  assert.deepEqual(await kept(), { roles: ["r1"], receipts: ["roles:m1"] });
});

test("a receipt outside the Drizzle transaction fails, and the message is not handled", async (t) => {
  const { deliver, kept } = await started(t, { native: false });
  await assert.rejects(
    deliver("m1", "r1"),
    (failed) => InternalFlowError.is(failed) && /Drizzle Unit of Work's transaction/.test(String(failed.cause)),
  );
  assert.deepEqual(await kept(), { roles: [], receipts: [] });
});

test("receipts are dated by the database and forgotten before the moment that a scheduler gives", async (t) => {
  const { deliver, forget, kept, receivedAt } = await started(t);
  const before = Date.now();
  await deliver("m1", "r1");
  const [at] = await receivedAt();
  assert.ok(at !== undefined && at >= before - 1 && at <= Date.now() + 1, `received at ${at}`);

  await forget(at);
  assert.deepEqual((await kept()).receipts, ["roles:m1"], "not received before then");
  await forget(at + 1);
  assert.deepEqual((await kept()).receipts, []);
});
