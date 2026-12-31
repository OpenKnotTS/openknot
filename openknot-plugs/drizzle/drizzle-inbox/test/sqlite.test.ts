import { storeContract } from "../../../sql/sql-inbox/test/contract.ts";
import { drizzleFile } from "../../drizzle-uow/test/drizzle-file.ts";
import { drizzleInbox, inboxTable } from "../src/sqlite.ts";
import { drizzleUnitOfWork } from "@openknot-ts/drizzle-uow/sqlite";
import { unit } from "@openknot-ts/wire";
import { getTableConfig, sqliteTable, text } from "drizzle-orm/sqlite-core";
import assert from "node:assert/strict";
import { test } from "node:test";

const roles = sqliteTable("inbox_roles", { id: text("id").notNull() });

test("on SQLite a message is handled once, in the table that the schema describes", async () => {
  const { database, connect, rows, close } = drizzleFile("create table inbox_roles (id text not null)");
  const transaction = unit({ factory: () => drizzleUnitOfWork({ database, connect }) });
  try {
    await storeContract(
      {
        transaction,
        store: drizzleInbox({ transaction }),
        save: async (transaction, id) => (await transaction.current()).insert(roles).values({ id }),
      },
      async () => ({
        roles: (await database.select().from(roles)).map(({ id }) => id),
        receipts: await database.select().from(inboxTable),
      }),
    );

    const { name, columns, indexes, primaryKeys } = getTableConfig(inboxTable);
    assert.deepEqual(
      rows(`select name, lower(type) as type, "notnull" as required, pk from pragma_table_info('${name}')`),
      columns.map((column) => ({
        name: column.name,
        type: column.getSQLType(),
        required: Number(column.notNull),
        pk: primaryKeys[0]!.columns.findIndex((key) => key.name === column.name) + 1,
      })),
    );
    assert.deepEqual(
      rows(`select name from pragma_index_list('${name}') where origin = 'c'`),
      indexes.map((index) => ({ name: index.config.name })),
    );
  } finally {
    close();
  }
});
