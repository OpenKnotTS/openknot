import { sqlUnitOfWork } from "../src/pg.ts";
import type { UnitOfWorkOptions } from "@openknot-ts/flow";
import assert from "node:assert/strict";
import type { TestContext } from "node:test";
import { test } from "node:test";
import pg from "pg";

const url = process.env.DATABASE_URL ?? "";
const skip = url === "" ? "set DATABASE_URL to run against PostgreSQL" : false;
const options = (): UnitOfWorkOptions => ({
  mode: "read-write",
  signal: new AbortController().signal,
  actor: undefined,
});

async function setup(t: TestContext) {
  const pool = new pg.Pool({ connectionString: url, max: 1 });
  // A connection that ends while it is in use says so on itself.
  pool.on("connect", (client) => client.on("error", () => undefined));
  t.after(() => pool.end());
  await pool.query("drop table if exists sql_uow_records");
  await pool.query("create table sql_uow_records (id integer primary key)");
  const uow = sqlUnitOfWork({ database: pool });
  return {
    pool,
    uow,
    insert: async (id: number) => (await uow.current()).query("insert into sql_uow_records (id) values ($1)", [id]),
    ids: async () =>
      (await pool.query<{ id: number }>("select id from sql_uow_records order by id")).rows.map(({ id }) => id),
  };
}

test("a Unit of Work commits on one connection and gives it back", { skip }, async (t) => {
  const { pool, uow, insert, ids } = await setup(t);
  await uow.transaction(async () => {
    await insert(1);
    await insert(2);
    assert.equal(pool.idleCount, 0);
  }, options());
  assert.equal(pool.idleCount, 1);
  assert.deepEqual(await ids(), [1, 2]);
});

test("a failure rolls back and reaches the caller", { skip }, async (t) => {
  const { pool, uow, insert, ids } = await setup(t);
  const expected = new Error("refused");
  await assert.rejects(
    uow.transaction(async () => {
      await insert(1);
      throw expected;
    }, options()),
    (error) => error === expected,
  );
  assert.equal(pool.idleCount, 1);
  assert.deepEqual(await ids(), []);
});

test("work that caught a failed statement does not pass for committed", { skip }, async (t) => {
  const { uow, insert, ids } = await setup(t);
  await assert.rejects(
    uow.transaction(async () => {
      await insert(1);
      await insert(1).catch(() => undefined);
    }, options()),
    /rolled the transaction back/,
  );
  assert.deepEqual(await ids(), []);
});

test("a connection lost during the work leaves the pool", { skip }, async (t) => {
  const { pool, uow, insert, ids } = await setup(t);
  await assert.rejects(
    uow.transaction(async () => {
      await insert(1);
      await (await uow.current()).query("select pg_terminate_backend(pg_backend_pid())");
    }, options()),
  );
  assert.equal(pool.totalCount, 0);
  assert.deepEqual(await ids(), [], "The pool opens another connection.");
});
