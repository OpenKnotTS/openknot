import { sqliteFile } from "../../sql-uow/test/sqlite-file.ts";
import { sqlBroker } from "../src/sqlite.ts";
import { start, storeContract } from "./contract.ts";
import { sqlUnitOfWork } from "@openknot-ts/sql-uow/sqlite";
import { unit } from "@openknot-ts/wire";
import { test } from "node:test";

test("on SQLite the store creates its tables, and keeps instances and their messages", async () => {
  const file = sqliteFile();
  const transaction = unit({ factory: () => sqlUnitOfWork(file) });
  const definitions = [transaction, sqlBroker({ transaction })];
  try {
    await storeContract(definitions);
    // The tables exist by now.
    await (await start(definitions)).stop();
  } finally {
    file.close();
  }
});
