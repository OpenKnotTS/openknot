import { lockContract } from "../../../sql/sql-lock/test/contract.ts";
import { drizzleFile } from "../../drizzle-uow/test/drizzle-file.ts";
import { drizzleLock, locksTable } from "../src/sqlite.ts";
import { drizzleUnitOfWork } from "@openknot-ts/drizzle-uow/sqlite";
import { unit } from "@openknot-ts/wire";
import { getTableConfig } from "drizzle-orm/sqlite-core";
import assert from "node:assert/strict";
import { test } from "node:test";

test("on SQLite the lock keeps its contract, in the table of the schema", async () => {
  const file = drizzleFile();
  const transaction = unit({ factory: () => drizzleUnitOfWork(file) });
  try {
    await lockContract([transaction, drizzleLock({ transaction })]);
    const { name, columns } = getTableConfig(locksTable);
    const rows = file.rows(`select name, lower(type) type, "notnull", pk from pragma_table_info('${name}')`);
    assert.deepEqual(
      rows.map((row) => [row.name, row.type, Boolean(row.notnull), Boolean(row.pk)]),
      columns.map((column) => [column.name, column.getSQLType(), column.notNull, column.primary]),
    );
  } finally {
    file.close();
  }
});
