import { drizzleUnitOfWork } from "../src/sqlite.ts";
import { drizzleFile } from "./drizzle-file.ts";
import { deleted, failure, reader, success } from "@openknot-ts/behavior";
import { command, defaultUnitOfWork, PostCommitError, publisher, query, upserted, writer } from "@openknot-ts/flow";
import type { Deleted, Upserted, UnitOfWorkOptions } from "@openknot-ts/flow";
import { composeModule, defineApplication, runApplication, plug } from "@openknot-ts/wire";
import { eq } from "drizzle-orm";
import { integer, sqliteTable, text } from "drizzle-orm/sqlite-core";
import assert from "node:assert/strict";
import { AsyncLocalStorage } from "node:async_hooks";
import "@openknot-ts/flow/wire";
import type { TestContext } from "node:test";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";

const records = sqliteTable("records", { id: integer("id").primaryKey() });
const options = (mode: UnitOfWorkOptions["mode"] = "read-write"): UnitOfWorkOptions => ({
  mode,
  signal: new AbortController().signal,
  actor: undefined,
});
function database(t: TestContext) {
  const file = drizzleFile("create table records (id integer primary key)");
  t.after(() => file.close());
  return file;
}

test("a native transaction commits its awaited writes and releases its session", async (t) => {
  const file = database(t),
    db = file.database,
    uow = drizzleUnitOfWork(file);
  assert.equal(uow.session, undefined);
  assert.equal(await uow.current(), db, "Outside a transaction, IO uses the provided database.");
  const result = await uow.transaction(async () => {
    const before = uow.session;
    assert.equal(before, undefined, "The transaction opens on the first database access.");
    const tx = await uow.current();
    const opened = uow.session;
    assert.ok(opened);
    assert.equal(tx, opened, "Inside a transaction, IO uses its session.");
    await tx.insert(records).values({ id: 1 });
    assert.deepEqual(await tx.select().from(records), [{ id: 1 }]);
    return 42;
  }, options());
  assert.equal(result, 42);
  assert.equal(uow.session, undefined);
  assert.equal(await uow.current(), db);
  assert.deepEqual(await db.select().from(records), [{ id: 1 }]);
});

test("native rollback finishes before the original callback error reaches the caller", async (t) => {
  const file = database(t),
    db = file.database,
    uow = drizzleUnitOfWork(file),
    expected = new Error("abort work");
  await assert.rejects(
    uow.transaction(async () => {
      await (await uow.current()).insert(records).values({ id: 1 });
      throw expected;
    }, options()),
    (error) => error === expected,
  );
  assert.equal(uow.session, undefined);
  assert.deepEqual(await db.select().from(records), []);
  await uow.transaction(async () => {
    await (await uow.current()).insert(records).values({ id: 2 });
  }, options());
  assert.deepEqual(await db.select().from(records), [{ id: 2 }]);
});

test("persistence results return native upsert/delete rows while the outer UoW owns commit and rollback", async (t) => {
  const file = database(t);
  const db = file.database;
  const rows = sqliteTable("written_rows", {
    id: integer("id").primaryKey(),
    label: text("label").notNull().default("database default"),
  });
  file.client.exec(
    "CREATE TABLE written_rows (id INTEGER PRIMARY KEY, label TEXT NOT NULL DEFAULT 'database default')",
  );
  type State = typeof rows.$inferSelect;
  const uow = drizzleUnitOfWork(file);
  const save = writer<(id: number) => Promise<Upserted<State>>>();
  const remove = writer<(id: number) => Promise<Deleted<State>>>();
  const rollback = new Error("reject the change");
  const work = command<{ action: "save" | "delete"; rollback?: boolean }>()({
    requirements: { save, remove },
    run: async (input, ctx) => {
      const result = input.action === "save" ? await ctx.save(1) : await ctx.remove(1);
      return input.rollback ? failure(rollback) : success(result);
    },
  });
  const app = await runApplication(
    defineApplication({
      modules: [
        composeModule({
          providers: {
            work,
            transaction: plug({ port: defaultUnitOfWork, bind: () => uow }),
            save: plug({
              port: save,
              bind: () => async (id) => {
                const [saved] = await (
                  await uow.current()
                )
                  .insert(rows)
                  .values({ id })
                  .onConflictDoUpdate({ target: rows.id, set: { label: "updated" } })
                  .returning();
                assert.ok(saved);
                return upserted(saved);
              },
            }),
            remove: plug({
              port: remove,
              bind: () => async (id) => {
                const [removed] = await (await uow.current()).delete(rows).where(eq(rows.id, id)).returning();
                assert.ok(removed);
                return deleted(removed);
              },
            }),
          },
        }),
      ],
    }),
  );
  const invoke = (action: "save" | "delete", rollback = false) =>
    app.withScope((scope) => scope.resolve(work)({ action, rollback }));
  try {
    const inserted = await invoke("save");
    assert.ok(!inserted.isError);
    assert.deepEqual(inserted.value, upserted({ id: 1, label: "database default" }));
    assert.ok(Object.isFrozen(inserted.value));
    const updated = await invoke("save");
    assert.ok(!updated.isError);
    assert.deepEqual(updated.value, upserted({ id: 1, label: "updated" }));
    const rejected = await invoke("delete", true);
    assert.ok(rejected.isError);
    assert.equal(rejected.error, rollback);
    assert.deepEqual(await db.select().from(rows), [{ id: 1, label: "updated" }]);
    const removed = await invoke("delete");
    assert.ok(!removed.isError);
    assert.deepEqual(removed.value, deleted({ id: 1, label: "updated" }));
    assert.deepEqual(await db.select().from(rows), []);
    assert.equal(uow.session, undefined);
  } finally {
    await app.stop();
  }
});

test("nested Flow handlers and queries share the native session, then effects precede publication", async (t) => {
  const file = database(t),
    db = file.database,
    uow = drizzleUnitOfWork(file),
    order: string[] = [];
  const save = writer<(id: number) => Promise<void>>(),
    values = reader<() => Promise<readonly number[]>>(),
    events = publisher<number>();
  let savedSession: typeof uow.session;
  const nested = command<number>()({
    requirements: { save, events },
    run: async (id, ctx) => {
      await ctx.save(id);
      await ctx.events.publish(id);
      return success();
    },
  });
  const lookup = query({
    requirements: { values },
    run: async (_, ctx) => success(await ctx.values()),
  });
  const outer = command({
    requirements: { nested, query: lookup },
    run: async (_, ctx) => {
      const changed = await ctx.nested(1);
      assert.ok(!changed.isError);
      const found = await ctx.query();
      assert.ok(!found.isError);
      assert.deepEqual(found.value, [1]);
      ctx.uow.afterCommit(async () => {
        assert.equal(uow.session, undefined);
        assert.equal(await uow.current(), db, "Effects after commit use the provided database.");
        assert.deepEqual(await db.select().from(records), [{ id: 1 }]);
        order.push("effect");
      });
      return success();
    },
  });
  const app = await runApplication(
    defineApplication({
      modules: [
        composeModule({
          providers: {
            outer,
            uow: plug({ port: defaultUnitOfWork, bind: () => uow }),
            save: plug({
              port: save,
              bind: () => async (id) => {
                await (await uow.current()).insert(records).values({ id });
                savedSession = uow.session;
                assert.ok(savedSession);
                order.push("write");
              },
            }),
            values: plug({
              port: values,
              bind: () => async () => {
                const session = await uow.current();
                assert.equal(session, savedSession);
                order.push("read");
                return (await session.select().from(records)).map((row) => row.id);
              },
            }),
            events: plug({
              port: events,
              bind: () => async (id) => {
                assert.equal(uow.session, undefined);
                assert.deepEqual(await db.select().from(records), [{ id }]);
                order.push("publish");
              },
            }),
          },
        }),
      ],
    }),
  );
  try {
    assert.ok(!(await app.withScope((scope) => scope.resolve(outer)())).isError);
    assert.deepEqual(order, ["write", "read", "effect", "publish"]);
  } finally {
    await app.stop();
  }
});

test("a nested failed Outcome rolls back native writes and discards effects and publications", async (t) => {
  const file = database(t),
    db = file.database,
    uow = drizzleUnitOfWork(file),
    expected = new Error("business rejection");
  const save = writer<() => Promise<void>>(),
    events = publisher<number>();
  let effects = 0,
    publications = 0;
  const nested = command({
    requirements: { save, events },
    run: async (_, ctx) => {
      await ctx.save();
      ctx.uow.afterCommit(() => {
        effects++;
      });
      await ctx.events.publish(1);
      return failure(expected);
    },
  });
  const outer = command({
    requirements: { nested },
    run: async (_, ctx) => {
      await ctx.nested();
      return success();
    },
  });
  const app = await runApplication(
    defineApplication({
      modules: [
        composeModule({
          providers: {
            outer,
            uow: plug({ port: defaultUnitOfWork, bind: () => uow }),
            save: plug({
              port: save,
              bind: () => async () => {
                await (await uow.current()).insert(records).values({ id: 1 });
              },
            }),
            events: plug({
              port: events,
              bind: () => () => {
                publications++;
              },
            }),
          },
        }),
      ],
    }),
  );
  try {
    const result = await app.withScope((scope) => scope.resolve(outer)());
    assert.ok(result.isError);
    assert.equal(result.error, expected);
    assert.deepEqual(await db.select().from(records), []);
    assert.equal(effects, 0);
    assert.equal(publications, 0);
    assert.equal(uow.session, undefined);
  } finally {
    await app.stop();
  }
});

test("an effect failure preserves the native commit and still delivers the publication", async (t) => {
  const file = database(t),
    db = file.database,
    uow = drizzleUnitOfWork(file),
    expected = new Error("cache failed");
  const save = writer<() => Promise<void>>(),
    events = publisher<number>();
  let publications = 0;
  const action = command({
    requirements: { save, events },
    run: async (_, ctx) => {
      await ctx.save();
      await ctx.events.publish(1);
      ctx.uow.afterCommit(() => {
        assert.equal(uow.session, undefined);
        throw expected;
      });
      return success();
    },
  });
  const app = await runApplication(
    defineApplication({
      modules: [
        composeModule({
          providers: {
            command: action,
            uow: plug({ port: defaultUnitOfWork, bind: () => uow }),
            save: plug({
              port: save,
              bind: () => async () => {
                await (await uow.current()).insert(records).values({ id: 1 });
              },
            }),
            events: plug({
              port: events,
              bind: () => () => {
                publications++;
              },
            }),
          },
        }),
      ],
    }),
  );
  try {
    const result = await app.withScope((scope) => scope.resolve(action)());
    assert.ok(result.isError && PostCommitError.is(result.error));
    assert.equal(result.error.committed, true);
    assert.equal(result.error.phase, "effects");
    assert.equal(result.error.cause, expected);
    assert.deepEqual(await db.select().from(records), [{ id: 1 }]);
    assert.equal(publications, 1);
  } finally {
    await app.stop();
  }
});

test("cancellation before admission never starts database work", async (t) => {
  const file = database(t),
    db = file.database,
    uow = drizzleUnitOfWork(file),
    reason = new Error("cancelled");
  let entered = false;
  await assert.rejects(
    uow.transaction(
      async () => {
        entered = true;
      },
      { ...options(), signal: AbortSignal.abort(reason) },
    ),
    (error) => error === reason,
  );
  assert.equal(entered, false);
  assert.equal(uow.session, undefined);
  assert.deepEqual(await db.select().from(records), []);
});

test("overlapping queries have independent native sessions, and each reads the state that it began with", async (t) => {
  const file = database(t);
  const uow = drizzleUnitOfWork(file);
  const read = async () => (await uow.current()).select().from(records);
  const entered = Promise.withResolvers<void>(),
    release = Promise.withResolvers<void>();
  const first = uow.transaction(async () => {
    assert.deepEqual(await read(), []);
    const { session } = uow;
    entered.resolve();
    await release.promise;
    assert.equal(uow.session, session);
    assert.deepEqual(await read(), []);
    return session;
  }, options("read-only"));
  await entered.promise;
  await file.database.insert(records).values({ id: 1 });
  const second = await uow.transaction(async () => {
    assert.deepEqual(await read(), [{ id: 1 }]);
    return uow.session;
  }, options("read-only"));
  assert.equal(uow.session, undefined);
  release.resolve();
  assert.notEqual(await first, second);
});

test("commands take turns, and a query takes no write lock", async (t) => {
  const uow = drizzleUnitOfWork(database(t));
  const ids = async () => (await (await uow.current()).select().from(records)).map(({ id }) => id);
  const command = (id: number) =>
    uow.transaction(async () => {
      const before = await ids();
      await sleep(5);
      assert.deepEqual(await uow.transaction(ids, options("read-only")), before, "A query reads what is committed.");
      await (await uow.current()).insert(records).values({ id });
    }, options());
  await Promise.all([1, 2, 3].map(command));
  assert.deepEqual(await ids(), [1, 2, 3]);
});

/** The file, counting the connections that transactions open. */
function counted(t: TestContext) {
  const file = database(t);
  const opened = { count: 0 };
  const connect = () => {
    opened.count++;
    return file.connect();
  };
  return { uow: drizzleUnitOfWork({ database: file.database, connect }), db: file.database, opened };
}

test("work that never touches the database opens no native transaction", async (t) => {
  const { uow, opened } = counted(t);
  assert.equal(await uow.transaction(async () => 42, options()), 42);
  assert.equal(opened.count, 0);
});

test("concurrent first accesses open one native transaction and share its session", async (t) => {
  const { uow, db, opened } = counted(t);
  await uow.transaction(async () => {
    const [first, second] = await Promise.all([uow.current(), uow.current()]);
    assert.equal(first, second);
    await first.insert(records).values({ id: 1 });
  }, options());
  assert.equal(opened.count, 1);
  assert.deepEqual(await db.select().from(records), [{ id: 1 }]);
});

test("a transaction that fails to open fails the access that opened it", async (t) => {
  const refused = new Error("no connection");
  const uow = drizzleUnitOfWork({
    database: database(t).database,
    connect() {
      throw refused;
    },
  });
  await assert.rejects(
    uow.transaction(async () => {
      await uow.current();
    }, options()),
    (error) => error === refused,
  );
  assert.equal(uow.session, undefined);
});

test("committed and rolled-back transactions keep none of their native sessions reachable", async (t) => {
  const gc = (globalThis as { gc?: (options: object) => void }).gc ?? assert.fail("run with node --expose-gc");
  const file = database(t),
    db = file.database,
    uow = drizzleUnitOfWork(file),
    rollback = new Error("roll back");
  const sessions: WeakRef<object>[] = [];
  const write = (id: number) => async () => {
    const session = await uow.current();
    sessions.push(new WeakRef(session));
    await session.insert(records).values({ id });
  };
  for (let id = 0; id < 30; id++) {
    await uow.transaction(write(id), options());
    await assert.rejects(
      uow.transaction(async () => {
        await write(id + 100)();
        throw rollback;
      }, options()),
      (error) => error === rollback,
    );
  }
  // The current job keeps its objects alive until it ends, in the next turn of the event loop.
  await new Promise((resolve) => setImmediate(resolve));
  // A full collection: a single regular cycle can leave unreachable objects behind under load.
  gc({ type: "major", execution: "sync", flavor: "last-resort" });
  assert.equal(sessions.length, 60);
  assert.equal(sessions.filter((session) => session.deref() !== undefined).length, 0);
  assert.equal((await db.select().from(records)).length, 30);
});

test("a native transaction opens outside the async context of the work that first uses it", async (t) => {
  const file = database(t);
  const execution = new AsyncLocalStorage<string>();
  const opened: (string | undefined)[] = [];
  const uow = drizzleUnitOfWork({
    database: file.database,
    connect() {
      opened.push(execution.getStore());
      return file.connect();
    },
  });
  await execution.run("request", () =>
    uow.transaction(async () => {
      assert.equal(execution.getStore(), "request");
      await (await uow.current()).insert(records).values({ id: 1 });
    }, options()),
  );
  assert.deepEqual(opened, [undefined]);
  assert.deepEqual(await file.database.select().from(records), [{ id: 1 }]);
});
