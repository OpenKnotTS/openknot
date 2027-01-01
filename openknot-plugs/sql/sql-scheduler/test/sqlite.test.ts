import { sqliteFile } from "../../sql-uow/test/sqlite-file.ts";
import { sqlScheduler } from "../src/sqlite.ts";
import { schedulerContract, ticksRunOnce } from "./contract.ts";
import { sqlUnitOfWork } from "@openknot-ts/sql-uow/sqlite";
import { unit } from "@openknot-ts/wire";
import type { TestContext } from "node:test";
import { test } from "node:test";

function setup(t: TestContext) {
  const file = sqliteFile();
  t.after(() => file.close());
  const definitions = () => {
    const transaction = unit({ factory: () => sqlUnitOfWork(file) });
    return [transaction, sqlScheduler({ transaction })];
  };
  return { file, definitions };
}

test("on SQLite one owner has a tick, and a tick that ran does not come again", async (t) => {
  const { file, definitions } = setup(t);
  await schedulerContract(definitions(), (statement) => file.database.exec(statement));
});

test("on SQLite the instances that share a file run each tick once", { timeout: 20_000 }, (t) =>
  ticksRunOnce(setup(t).definitions),
);
