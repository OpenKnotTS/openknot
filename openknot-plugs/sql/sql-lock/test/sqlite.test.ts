import { sqliteFile } from "../../sql-uow/test/sqlite-file.ts";
import { sqlLock } from "../src/sqlite.ts";
import { lockContract, start } from "./contract.ts";
import type { UnattendedFailure } from "@openknot-ts/error-reporting";
import { unattendedFailures } from "@openknot-ts/error-reporting/wire";
import { lock } from "@openknot-ts/lock/wire";
import { sqlUnitOfWork } from "@openknot-ts/sql-uow/sqlite";
import { unit } from "@openknot-ts/wire";
import assert from "node:assert/strict";
import type { TestContext } from "node:test";
import { test } from "node:test";

function setup(t: TestContext) {
  const file = sqliteFile();
  t.after(() => file.close());
  const transaction = unit({ factory: () => sqlUnitOfWork(file) });
  return { file, definitions: [transaction, sqlLock({ transaction })] };
}

test("on SQLite one holder has the lock, for its lease, with a growing token", (t) =>
  lockContract(setup(t).definitions));

test("a release that fails is reported, and the caller gets what the work gave", async (t) => {
  const { file, definitions } = setup(t);
  const failures: UnattendedFailure[] = [];
  const recorded = unit({ provides: unattendedFailures, factory: () => (failure) => void failures.push(failure) });
  const app = await start([...definitions, recorded]);
  try {
    const result = await app.resolve(lock).tryRun("job", { leaseMs: 1000 }, async () => {
      file.database.exec("drop table openknot_locks");
      return "done";
    });
    assert.deepEqual(result, { acquired: true, value: "done" });
    assert.deepEqual(
      failures.map(({ source, attributes }) => ({ source, attributes })),
      [{ source: "openknot.sql-lock", attributes: { "openknot.lock.name": "job" } }],
    );
  } finally {
    await app.stop();
  }
});

test("a start forgets the names that nobody has locked for a day", async (t) => {
  const { file, definitions } = setup(t);
  await (await start(definitions)).stop();
  file.database.exec(
    `insert into openknot_locks (name, token, expires)
    values ('old', 1, 1), ('recent', 1, cast(unixepoch('subsec') * 1000 as integer))`,
  );
  await (await start(definitions)).stop();
  assert.deepEqual(
    file.rows("select name from openknot_locks").map(({ name }) => name),
    ["recent"],
  );
});
