import { sqliteFile } from "../../sql-uow/test/sqlite-file.ts";
import { sqlOutbox } from "../src/sqlite.ts";
import { leaseMs, start, storeContract } from "./contract.ts";
import { sqlUnitOfWork } from "@openknot-ts/sql-uow/sqlite";
import { unit } from "@openknot-ts/wire";
import { test } from "node:test";

test("on SQLite the store creates its table, and keeps, claims and removes records", async () => {
  const file = sqliteFile();
  const transaction = unit({ factory: () => sqlUnitOfWork(file) });
  const definitions = [transaction, sqlOutbox({ transaction, leaseMs })];
  try {
    await storeContract(definitions, (app) => app.resolve(transaction));
    // The table exists by now.
    await (await start(definitions)).stop();
  } finally {
    file.close();
  }
});
