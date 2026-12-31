import { start, storeContract } from "../../../sql/sql-broker/test/contract.ts";
import { sqliteFile } from "../../../sql/sql-uow/test/sqlite-file.ts";
import { instanceMessagesTable, instancesTable } from "../src/sqlite.ts";
import { sqlite } from "./databases.ts";
import { handledOnce, heldTransactions, keyedDelivery, killedInstance, sharedDelivery } from "./scenarios.ts";
import { getTableConfig } from "drizzle-orm/sqlite-core";
import assert from "node:assert/strict";
import { test } from "node:test";

async function database(work: (url: string, rows: ReturnType<typeof sqliteFile>["rows"]) => Promise<void>) {
  const { path, rows, close } = sqliteFile();
  try {
    await work(`file:${path}`, rows);
  } finally {
    close();
  }
}

const timeout = 20_000;

test("on SQLite the store keeps instances and their messages", { timeout }, () =>
  database((url) => storeContract(sqlite(url).definitions)),
);
test("on SQLite instances share topics and queues", { timeout }, () => database((url) => sharedDelivery(url)));
test("on SQLite events of one key run in order across instances", { timeout }, () =>
  database((url) => keyedDelivery(url)),
);
test("on SQLite a killed instance's record runs on another one", { timeout }, () =>
  database((url) => killedInstance(url)),
);
test("on SQLite an inbox does the work of an event once, whenever its instance dies", { timeout }, () =>
  database((url) => handledOnce(url)),
);
test("on SQLite listeners that hold their transactions do not lock out the queue", { timeout }, () =>
  database((url) => heldTransactions(url)),
);

test("on SQLite the schema's tables are the ones the store creates", () =>
  database(async (url, rows) => {
    await (await start(sqlite(url).definitions)).stop();
    for (const table of [instancesTable, instanceMessagesTable]) {
      const { name, columns, indexes } = getTableConfig(table);
      assert.deepEqual(
        rows(`select name, lower(type) type, "notnull", pk from pragma_table_info('${name}')`).map((row) => [
          row.name,
          row.type,
          Boolean(row.notnull),
          Boolean(row.pk),
        ]),
        columns.map((column) => [column.name, column.getSQLType(), column.notNull, column.primary]),
      );
      assert.deepEqual(
        rows(`select name from pragma_index_list('${name}') where origin = 'c'`).map((row) => row.name),
        indexes.map((index) => index.config.name),
      );
    }
  }));
