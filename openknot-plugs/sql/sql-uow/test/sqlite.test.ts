import { sqlUnitOfWork } from "../src/sqlite.ts";
import { sqliteFile } from "./sqlite-file.ts";
import type { UnitOfWorkOptions } from "@openknot-ts/flow";
import assert from "node:assert/strict";
import type { DatabaseSync } from "node:sqlite";
import type { TestContext } from "node:test";
import { test } from "node:test";
import { setImmediate } from "node:timers/promises";

const options = (mode: UnitOfWorkOptions["mode"] = "read-write"): UnitOfWorkOptions => ({
  mode,
  signal: new AbortController().signal,
  actor: undefined,
});

const insertInto = (session: DatabaseSync, id: number) =>
  session.prepare("insert into records (id) values (?)").run(id);

function setup(t: TestContext) {
  const file = sqliteFile("create table records (id integer primary key)");
  t.after(() => file.close());
  const connections: DatabaseSync[] = [];
  const uow = sqlUnitOfWork({
    database: file.database,
    connect() {
      const connection = file.connect();
      connections.push(connection);
      return connection;
    },
  });
  return {
    file,
    uow,
    connections,
    insert: async (id: number) => insertInto(await uow.current(), id),
    ids: () => file.rows("select id from records order by id").map(({ id }) => id),
  };
}

test("statements of a Unit of Work share one transaction, which commits at its end", async (t) => {
  const { file, uow, connections, insert, ids } = setup(t);
  assert.equal(await uow.current(), file.database, "Outside a Unit of Work, SQL runs on the provided connection.");
  await uow.transaction(async () => {
    assert.equal(uow.session, undefined, "The transaction opens on the first access.");
    await Promise.all([insert(1), insert(2)]);
    assert.ok(uow.session);
  }, options());
  assert.equal(uow.session, undefined);
  assert.deepEqual(
    connections.map(({ isOpen }) => isOpen),
    [false],
  );
  assert.deepEqual(ids(), [1, 2]);
});

test("a failure rolls back and reaches the caller, and the database goes on", async (t) => {
  const { uow, insert, ids } = setup(t);
  const expected = new Error("refused");
  await assert.rejects(
    uow.transaction(async () => {
      await insert(1);
      throw expected;
    }, options()),
    (error) => error === expected,
  );
  await uow.transaction(() => insert(2), options());
  assert.deepEqual(ids(), [2]);
});

test("read-only work takes no write lock, yet may write, as a query that publishes to an outbox does", async (t) => {
  const { uow, insert, ids } = setup(t);
  await uow.transaction(() => insert(1), options("read-only"));
  assert.deepEqual(ids(), [1]);
});

test("write transactions take turns in the order that they opened, also after one that failed", async (t) => {
  const { uow, insert, ids } = setup(t);
  const seen: number[] = [];
  const command = (id: number) =>
    uow.transaction(async () => {
      await insert(id);
      seen.push(id);
      await setImmediate();
      if (id === 2) {
        throw new Error("refused");
      }
    }, options());
  const settled = await Promise.allSettled([1, 2, 3, 4].map(command));
  assert.deepEqual(
    settled.map(({ status }) => status),
    ["fulfilled", "rejected", "fulfilled", "fulfilled"],
  );
  assert.deepEqual(seen, [1, 2, 3, 4]);
  assert.deepEqual(ids(), [1, 3, 4]);
});

test("work that is cancelled while it waits gives up its turn, and the ones after it go on", async (t) => {
  const { uow, insert, ids } = setup(t);
  const release = Promise.withResolvers<void>();
  const first = uow.transaction(async () => {
    await insert(1);
    await release.promise;
  }, options());
  const cancelled = new AbortController();
  const second = uow.transaction(() => insert(2), { ...options(), signal: cancelled.signal });
  const third = uow.transaction(() => insert(3), options());
  await setImmediate();
  const reason = new Error("too late");
  cancelled.abort(reason);
  await assert.rejects(second, (error) => error === reason);
  assert.equal(uow.session, undefined);
  release.resolve();
  await Promise.all([first, third]);
  assert.deepEqual(ids(), [1, 3]);
});

test("a write transaction within another one is refused, since each would wait for the other", async (t) => {
  const { uow, insert, ids } = setup(t);
  await uow.transaction(async () => {
    await insert(1);
    await assert.rejects(
      uow.transaction(() => insert(2), options()),
      /a transaction around this one is writing/,
    );
    await assert.rejects(
      uow.useDatabase(async () => undefined),
      /a transaction around this one is writing/,
    );
    await uow.use(async (session) => assert.equal(session, uow.session));
  }, options());
  await uow.transaction(() => insert(3), options());
  assert.deepEqual(ids(), [1, 3]);
});

test("a statement outside a Unit of Work waits for the transactions before it, and holds up the ones after it", async (t) => {
  const { file, uow, insert, ids } = setup(t);
  const command = (id: number) =>
    uow.transaction(async () => {
      await insert(id);
      await setImmediate();
    }, options());
  const seen: unknown[] = [];
  await Promise.all([
    command(1),
    uow.use(async (session) => {
      assert.equal(session, file.database);
      seen.push(ids());
      insertInto(session, 2);
    }),
    command(3),
  ]);
  assert.deepEqual(seen, [[1]]);
  assert.deepEqual(ids(), [1, 2, 3]);
});

test("a query that writes waits for the command that is writing, and keeps what it wrote", async (t) => {
  const { uow, insert, ids, connections } = setup(t);
  const release = Promise.withResolvers<void>();
  const command = uow.transaction(async () => {
    await insert(1);
    await release.promise;
  }, options());
  const seen: unknown[] = [];
  const count = async () => (await uow.current()).prepare("select count(*) as records from records").get()?.records;
  const query = uow.transaction(async () => {
    seen.push(await count());
    await Promise.all([2, 3].map((id) => uow.use(async (session) => insertInto(session, id))));
    seen.push(await count());
  }, options("read-only"));
  await setImmediate();
  release.resolve();
  await Promise.all([command, query]);
  assert.deepEqual(seen, [0, 3], "It reads what was committed before it wrote.");
  assert.deepEqual(ids(), [1, 2, 3]);
  assert.equal(connections.length, 3, "One for the command, and for the query one that read and one that wrote.");
});

test("a query that is cancelled before its turn to write leaves no transaction open", async (t) => {
  const { uow, insert, ids, connections } = setup(t);
  const release = Promise.withResolvers<void>();
  const command = uow.transaction(async () => {
    await insert(1);
    await release.promise;
  }, options());
  const cancelled = new AbortController();
  const reason = new Error("too late");
  const query = uow.transaction(
    async () => {
      await uow.current();
      await uow.use(async (session) => insertInto(session, 2));
    },
    { ...options("read-only"), signal: cancelled.signal },
  );
  await setImmediate();
  cancelled.abort(reason);
  await assert.rejects(query, (error) => error === reason);
  release.resolve();
  await command;
  assert.deepEqual(ids(), [1]);
  assert.deepEqual(
    connections.map(({ isOpen }) => isOpen),
    [false, false],
  );
});

test("writes go on, and are kept, once another process ends a lock that outlasted the timeout", async (t) => {
  const { file, uow, insert, ids } = setup(t);
  const other = file.connect();
  t.after(() => other.close());
  const command = (id: number) => uow.transaction(() => insert(id), options());
  const outside = (id: number) => uow.use(async (session) => insertInto(session, id));
  other.exec("begin immediate");
  await assert.rejects(command(1), /database is locked/);
  await assert.rejects(outside(2), /database is locked/);
  other.exec("rollback");
  await Promise.all([command(3), outside(4), command(5), outside(6)]);
  assert.deepEqual(ids(), [3, 4, 5, 6]);
});
