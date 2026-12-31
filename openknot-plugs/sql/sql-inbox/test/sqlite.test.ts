import { sqliteFile } from "../../sql-uow/test/sqlite-file.ts";
import { sqlInbox } from "../src/sqlite.ts";
import { storeContract } from "./contract.ts";
import { sqlUnitOfWork } from "@openknot-ts/sql-uow/sqlite";
import { unit } from "@openknot-ts/wire";
import { test } from "node:test";

test("on SQLite the store creates its table, and a message is handled once", async () => {
  const file = sqliteFile("create table inbox_roles (id text not null)");
  const transaction = unit({ factory: () => sqlUnitOfWork(file) });
  try {
    await storeContract(
      {
        transaction,
        store: sqlInbox({ transaction }),
        save: async (transaction, id) =>
          (await transaction.current()).prepare("insert into inbox_roles (id) values (?)").run(id),
      },
      async () => ({
        roles: file.rows("select id from inbox_roles").map(({ id }) => String(id)),
        receipts: file.rows("select * from openknot_inbox").map((row) => ({
          consumer: String(row.consumer),
          messageId: String(row.message_id),
          receivedAt: Number(row.received_at),
        })),
      }),
    );
  } finally {
    file.close();
  }
});
