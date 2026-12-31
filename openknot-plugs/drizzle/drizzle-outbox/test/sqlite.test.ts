import { drizzleFile } from "../../drizzle-uow/test/drizzle-file.ts";
import { drizzleOutbox, outboxTable } from "../src/sqlite.ts";
import { error, failure, reader, success } from "@openknot-ts/behavior";
import { drizzleUnitOfWork } from "@openknot-ts/drizzle-uow/sqlite";
import type { BrokerSendOptions } from "@openknot-ts/flow";
import { command, defaultUnitOfWork, InternalFlowError, publisher, query, writer } from "@openknot-ts/flow";
import type {} from "@openknot-ts/flow/wire";
import { outbox, outboxStore } from "@openknot-ts/outbox";
import type { Definition } from "@openknot-ts/wire";
import { config, composeModule, defineApplication, plug, runApplication, unit } from "@openknot-ts/wire";
import { getTableConfig, sqliteTable, text } from "drizzle-orm/sqlite-core";
import assert from "node:assert/strict";
import { test } from "node:test";
import { setImmediate } from "node:timers/promises";

test("outbox lease settings resolve from validated requirements instead of being fixed at declaration", async () => {
  const file = database();
  const { close } = file;
  const transaction = unit({ factory: () => drizzleUnitOfWork(file) });
  const settings = config({ OUTBOX_LEASE_MS: Number });
  const storage = drizzleOutbox({
    transaction,
    requirements: { settings },
    leaseMs: ({ settings }) => settings.OUTBOX_LEASE_MS,
  });
  const definition = defineApplication({ modules: [composeModule({ providers: { storage } })] });
  try {
    await assert.rejects(runApplication(definition, { env: { OUTBOX_LEASE_MS: "0" }, stopOn: [] }), /leaseMs/);
    const app = await runApplication(definition, { env: { OUTBOX_LEASE_MS: "60000" }, stopOn: [] });
    try {
      assert.deepEqual(await app.resolve(outboxStore).stuck(1), []);
    } finally {
      await app.stop();
    }
  } finally {
    close();
  }
});

const roles = sqliteTable("roles", { id: text("id").primaryKey(), name: text("name").notNull() });
const Refused = error("Refused");

const database = () => drizzleFile("create table roles (id text primary key, name text not null)");

function application(file: ReturnType<typeof database>, options: { readonly drizzleWork: boolean }) {
  const sent: { readonly message: unknown; readonly id: string | undefined }[] = [];
  const delivered = Promise.withResolvers<void>();
  const transaction = unit({ factory: () => drizzleUnitOfWork(file) });
  const selected = plug({
    port: defaultUnitOfWork,
    requirements: { transaction },
    bind: ({ transaction }) => transaction,
  });
  const events = publisher<{ readonly name: string }>();
  const saveRole = writer<(role: { readonly id: string; readonly name: string }) => Promise<void>>();
  const change = command<{ readonly id: string; readonly name: string }>()({
    requirements: { saveRole, events },
    run: async (role, ctx) => {
      await ctx.saveRole(role);
      await ctx.events.publish({ name: role.name });
      return role.name === "refused" ? failure(Refused()) : success();
    },
  });
  const countRoles = reader<() => Promise<number>>();
  const seen = query({
    requirements: { countRoles, events },
    run: async (_, ctx) => {
      await ctx.events.publish({ name: `${await ctx.countRoles()} roles` });
      return success();
    },
  });
  const native = plug({
    port: events,
    bind: () => ({
      connection: undefined,
      async send(message: { readonly name: string }, { messageId }: BrokerSendOptions) {
        sent.push({ message, id: messageId });
        delivered.resolve();
      },
    }),
  });
  const roleWriter = plug({
    port: saveRole,
    requirements: { transaction },
    bind:
      ({ transaction }) =>
      async (role) => {
        await (await transaction.current()).insert(roles).values(role);
      },
  });
  const roleReader = plug({
    port: countRoles,
    requirements: { transaction },
    bind:
      ({ transaction }) =>
      async () =>
        (await transaction.current()).$count(roles),
  });
  const definitions: Definition[] = [
    change,
    seen,
    roleReader,
    transaction,
    roleWriter,
    outbox({ name: "roles", plug: native }),
    drizzleOutbox({ transaction }),
    ...(options.drizzleWork ? [selected] : []),
  ];
  return {
    sent,
    delivered: delivered.promise,
    change,
    seen,
    transaction,
    start: () =>
      runApplication(
        defineApplication({ modules: [composeModule({ providers: definitions.map((source) => ({ source })) })] }),
        { stopOn: [] },
      ),
  };
}

test("a committed change and its publication are stored together and delivered after commit", async () => {
  const file = database();
  const { rows, close } = file;
  const { start, change, sent, delivered } = application(file, { drizzleWork: true });
  const app = await start();
  try {
    assert.ok(!(await app.withScope((scope) => scope.resolve(change)({ id: "r1", name: "admin" }))).isError);
    await delivered;
  } finally {
    await app.stop();
  }
  assert.deepEqual(rows("SELECT id, name FROM roles"), [{ id: "r1", name: "admin" }]);
  assert.deepEqual(
    sent.map((each) => each.message),
    [{ name: "admin" }],
  );
  assert.deepEqual(rows("SELECT * FROM openknot_outbox"), []);
  close();
});

test("a query publishes while a command is writing, and its event is delivered", async () => {
  const file = database();
  const { start, seen, delivered, sent, transaction } = application(file, { drizzleWork: true });
  const app = await start();
  const written = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  try {
    const command = app.resolve(transaction).transaction(
      async () => {
        await (await app.resolve(transaction).current()).insert(roles).values({ id: "r1", name: "admin" });
        written.resolve();
        await release.promise;
      },
      { mode: "read-write", signal: new AbortController().signal, actor: undefined },
    );
    await written.promise;
    const query = app.withScope((scope) => scope.resolve(seen)());
    await setImmediate();
    release.resolve();
    await command;
    assert.ok(!(await query).isError);
    await delivered;
  } finally {
    await app.stop();
    file.close();
  }
  assert.deepEqual(
    sent.map((each) => each.message),
    [{ name: "0 roles" }],
  );
});

test("a rollback stores neither the change nor its publication", async () => {
  const file = database();
  const { rows, close } = file;
  const { start, change, sent } = application(file, { drizzleWork: true });
  const app = await start();
  try {
    const result = await app.withScope((scope) => scope.resolve(change)({ id: "r2", name: "refused" }));
    assert.ok(result.isError && Refused.is(result.error));
  } finally {
    await app.stop();
  }
  assert.deepEqual(rows("SELECT * FROM roles"), []);
  assert.deepEqual(rows("SELECT * FROM openknot_outbox"), []);
  assert.equal(sent.length, 0);
  close();
});

test("a publication outside the Drizzle transaction fails and rolls back", async () => {
  const file = database();
  const { rows, close } = file;
  const { start, change, sent } = application(file, { drizzleWork: false });
  const app = await start();
  try {
    const result = await app.withScope((scope) => scope.resolve(change)({ id: "r3", name: "admin" }));
    assert.ok(result.isError && InternalFlowError.is(result.error));
    assert.match(String((result.error.cause as Error).message), /saved in the Unit of Work's transaction/);
  } finally {
    await app.stop();
  }
  assert.deepEqual(rows("SELECT * FROM openknot_outbox"), []);
  assert.equal(sent.length, 0);
  close();
});

test("heldFor answers undefined without pending records, 0 when nobody holds them and the time left otherwise", async () => {
  const file = database();
  const { close } = file;
  const { start } = application(file, { drizzleWork: true });
  const app = await start();
  try {
    const store = app.resolve(outboxStore);
    const insert = (id: string, name: string) =>
      file.client.prepare("INSERT INTO openknot_outbox (id, name, message) VALUES (?, ?, '{}')").run(id, name);
    assert.equal(await store.heldFor("direct", "one"), undefined, "nothing pending");

    insert("a", "direct");
    insert("b", "other");
    assert.equal(await store.heldFor("direct", "one"), 0, "pending and unclaimed");

    await store.claim("direct", "one", 1);
    assert.equal(await store.heldFor("direct", "one"), 0, "held by the asking owner itself");
    const left = await store.heldFor("direct", "two");
    assert.ok(left !== undefined && left > 0 && left <= 30_001, `held by another owner: ${left}`);
    assert.equal(await store.heldFor("other", "two"), 0, "another name is not held");

    // A lease lasts through the millisecond it ends in, then the name is free again.
    file.client.exec("UPDATE openknot_outbox SET claimed_until = 0 WHERE id = 'a'");
    assert.equal(await store.heldFor("direct", "two"), 0, "expired");
    file.client.exec(
      "UPDATE openknot_outbox SET claimed_until = cast(unixepoch('subsec') * 1000 as integer) + 5000 WHERE id = 'a'",
    );
    const longer = await store.heldFor("direct", "two");
    assert.ok(longer !== undefined && longer > 4000 && longer <= 5001, `a lease of five seconds: ${longer}`);

    insert("c", "direct");
    file.client.exec(
      "UPDATE openknot_outbox SET claimed_by = 'one', claimed_until = cast(unixepoch('subsec') * 1000 as integer) + 9000 WHERE id = 'c'",
    );
    const last = await store.heldFor("direct", "two");
    assert.ok(last !== undefined && last > 8000, `until the last claim ends, not the first: ${last}`);

    await store.complete(["a", "c"]);
    assert.equal(await store.heldFor("direct", "two"), undefined, "delivered records are not pending");
  } finally {
    await app.stop();
    close();
  }
});

test("a claim without an owner is claimable whatever its lease says, and heldFor agrees", async () => {
  const file = database();
  const { close } = file;
  const { start } = application(file, { drizzleWork: true });
  const app = await start();
  try {
    const store = app.resolve(outboxStore);
    const future = "cast(unixepoch('subsec') * 1000 as integer) + 60000";
    // An owner cleared by hand leaves a lease behind, and an owner without a lease holds nothing.
    file.client.exec(
      `INSERT INTO openknot_outbox (id, name, message, claimed_by, claimed_until) VALUES ('a', 'direct', '{}', NULL, ${future})`,
    );
    file.client.exec(
      `INSERT INTO openknot_outbox (id, name, message, claimed_by, claimed_until) VALUES ('b', 'leased', '{}', 'gone', NULL)`,
    );
    assert.equal(await store.heldFor("direct", "one"), 0);
    assert.equal(await store.heldFor("leased", "one"), 0);
    assert.deepEqual(
      (await store.claim("direct", "one", 10)).map((record) => record.id),
      ["a"],
    );
    assert.deepEqual(
      (await store.claim("leased", "one", 10)).map((record) => record.id),
      ["b"],
    );
    assert.ok(((await store.heldFor("direct", "two")) ?? 0) > 0);
  } finally {
    await app.stop();
    close();
  }
});

test("claims hold a name for one owner until their lease ends, in insertion order", async () => {
  const file = database();
  const { rows, close } = file;
  const { start } = application(file, { drizzleWork: true });
  const app = await start();
  try {
    const store = app.resolve(outboxStore);
    for (const id of ["a", "b", "c"]) {
      file.client
        .prepare("INSERT INTO openknot_outbox (id, name, message) VALUES (?, 'direct', ?)")
        .run(id, JSON.stringify({ id }));
    }
    const first = await store.claim("direct", "one", 2);
    assert.deepEqual(
      first.map((record) => [record.id, record.message]),
      [
        ["a", { id: "a" }],
        ["b", { id: "b" }],
      ],
    );
    assert.deepEqual(await store.claim("direct", "two", 10), []);
    assert.ok(((await store.heldFor("direct", "two")) ?? 0) > 0);
    assert.equal(await store.heldFor("direct", "one"), 0, "the owner itself is not held back");

    assert.equal(await store.renew(["a", "b"], "one"), true);
    assert.equal(await store.renew(["a", "b"], "two"), false);
    await store.attempted("a", "two", "Error: broker unavailable");
    assert.deepEqual(await store.stuck(1, "direct"), [], "a record another owner holds is left untouched");
    await store.attempted("a", "one", "Error: broker unavailable");
    assert.deepEqual(await store.stuck(1, "direct"), [
      { id: "a", name: "direct", attempts: 1, error: "Error: broker unavailable", setAside: false },
    ]);
    assert.deepEqual(await store.claim("direct", "two", 10), [], "b is still held by one");

    file.client.exec("UPDATE openknot_outbox SET claimed_until = 0 WHERE claimed_by = 'one'");
    assert.deepEqual(
      (await store.claim("direct", "two", 10)).map((record) => record.id),
      ["a", "b", "c"],
    );

    await store.complete(["a"]);
    await store.discard("b");
    await store.release(["c"], "one");
    assert.deepEqual(rows("SELECT claimed_by FROM openknot_outbox WHERE id = 'c'"), [{ claimed_by: "two" }]);
    await store.release(["c"], "two");
    assert.deepEqual(rows("SELECT id, claimed_by FROM openknot_outbox"), [{ id: "c", claimed_by: null }]);
  } finally {
    await app.stop();
    close();
  }
});

test("the schema's table is the one the store creates", async () => {
  const file = database();
  const { rows, close } = file;
  const { start } = application(file, { drizzleWork: true });
  await (await start()).stop();
  const { name, columns, indexes } = getTableConfig(outboxTable);
  assert.deepEqual(
    rows(`SELECT name, lower(type) AS type, "notnull" AS required FROM pragma_table_info('${name}')`),
    columns.map((column) => ({ name: column.name, type: column.getSQLType(), required: Number(column.notNull) })),
  );
  assert.deepEqual(
    rows(`SELECT name FROM pragma_index_list('${name}') WHERE origin = 'c'`),
    indexes.map((index) => ({ name: index.config.name })),
  );
  close();
});
