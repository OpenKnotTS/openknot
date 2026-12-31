import { drizzleUnitOfWork } from "../src/index.ts";
import type { UnitOfWorkOptions } from "@openknot-ts/flow";
import { drizzle } from "drizzle-orm/node-postgres";
import assert from "node:assert/strict";
import { test } from "node:test";

test("an asynchronous driver opens the transaction with the configuration of its mode, and ends it after the work", async () => {
  const database = drizzle.mock();
  const native: unknown[] = [];
  const refused = new Error("the transaction is aborted");
  let aborted = false;
  database.transaction = async (work, config) => {
    native.push(config);
    const session = drizzle.mock() as unknown as Parameters<typeof work>[0];
    session.execute = (() =>
      aborted ? Promise.reject(refused) : Promise.resolve()) as unknown as typeof session.execute;
    const value = await work(session);
    native.push("commit");
    return value;
  };
  const uow = drizzleUnitOfWork({
    database,
    transactionConfig: ({ mode }) => ({
      accessMode: mode === "read-only" ? ("read only" as const) : ("read write" as const),
    }),
  });
  const run = (mode: UnitOfWorkOptions["mode"]) =>
    uow.transaction(
      async () => {
        assert.equal(await uow.current(), uow.session);
        native.push("work");
      },
      { mode, signal: new AbortController().signal, actor: undefined },
    );
  await run("read-write");
  await run("read-only");
  aborted = true;
  await assert.rejects(run("read-write"), (error) => error === refused);
  assert.deepEqual(native, [
    { accessMode: "read write" },
    "work",
    "commit",
    { accessMode: "read only" },
    "work",
    "commit",
    { accessMode: "read write" },
    "work",
  ]);
});
