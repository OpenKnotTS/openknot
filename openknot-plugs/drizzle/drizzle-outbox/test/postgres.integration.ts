import { drizzleOutbox, outboxTable } from "../src/pg.ts";
import { reader, success } from "@openknot-ts/behavior";
import { drizzleUnitOfWork } from "@openknot-ts/drizzle-uow";
import { command, defaultUnitOfWork, publisher, UnitOfWorkError, writer } from "@openknot-ts/flow";
import type {} from "@openknot-ts/flow/wire";
import { outbox, outboxStore } from "@openknot-ts/outbox";
import { postgresClient } from "@openknot-ts/postgres-client";
import { composeModule, defineApplication, plug, runApplication, unit } from "@openknot-ts/wire";
import { sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import { getTableConfig, pgTable, text } from "drizzle-orm/pg-core";
import assert from "node:assert/strict";
import { test } from "node:test";
import pg from "pg";

const url = process.env.DATABASE_URL ?? "";
const skip = url === "" ? "set DATABASE_URL to run against Postgres" : false;
const roles = pgTable("outbox_roles", { id: text("id").primaryKey(), name: text("name").notNull() });

async function prepare(): Promise<void> {
  const client = new pg.Client({ connectionString: url });
  await client.connect();
  try {
    await client.query(`
      DROP TABLE IF EXISTS openknot_outbox, outbox_roles;
      CREATE TABLE outbox_roles (id text PRIMARY KEY, name text NOT NULL);`);
  } finally {
    await client.end();
  }
}

function application() {
  const sent: unknown[] = [];
  const delivered = Promise.withResolvers<void>();
  const postgres = postgresClient({
    create: () => new pg.Pool({ connectionString: url }).on("error", () => undefined),
  });
  const transaction = unit({
    requirements: { postgres },
    factory: ({ postgres }) => drizzleUnitOfWork({ database: drizzle({ client: postgres }) }),
  });
  const events = publisher<{ readonly name: string }>();
  const saveRole = writer<(role: { readonly id: string; readonly name: string }) => Promise<void>>();
  const change = command<{ readonly id: string; readonly name: string }>()({
    requirements: { saveRole, events },
    run: async (role, ctx) => {
      await ctx.saveRole(role);
      await ctx.events.publish({ name: role.name });
      return success();
    },
  });
  const readMissing = reader<() => Promise<unknown>>();
  const changeDespiteRead = command<{ readonly id: string; readonly name: string }>()({
    requirements: { saveRole, readMissing },
    run: async (role, ctx) => {
      ctx.uow.afterCommit(() => void sent.push({ name: role.name }));
      await ctx.saveRole(role);
      await ctx.readMissing().catch(() => undefined);
      return success();
    },
  });
  const native = plug({
    port: events,
    bind: () => ({
      connection: undefined,
      async send(message: { readonly name: string }) {
        sent.push(message);
        delivered.resolve();
      },
    }),
  });
  const definitions = [
    change,
    changeDespiteRead,
    transaction,
    plug({ port: defaultUnitOfWork, requirements: { transaction }, bind: ({ transaction }) => transaction }),
    plug({
      port: saveRole,
      requirements: { transaction },
      bind:
        ({ transaction }) =>
        async (role: { readonly id: string; readonly name: string }) => {
          await (await transaction.current()).insert(roles).values(role);
        },
    }),
    plug({
      port: readMissing,
      requirements: { transaction },
      bind:
        ({ transaction }) =>
        async () =>
          (await transaction.current()).execute(sql`select * from outbox_missing`),
    }),
    outbox({ name: "roles", plug: native }),
    drizzleOutbox({ transaction }),
  ];
  return {
    sent,
    delivered: delivered.promise,
    change,
    changeDespiteRead,
    start: () =>
      runApplication(
        defineApplication({ modules: [composeModule({ providers: definitions.map((source) => ({ source })) })] }),
        { stopOn: [] },
      ),
  };
}

test("on PostgreSQL a change and its publication commit together and are delivered", { skip }, async () => {
  await prepare();
  const { start, change, sent, delivered } = application();
  const app = await start();
  try {
    assert.ok(!(await app.withScope((scope) => scope.resolve(change)({ id: "r1", name: "admin" }))).isError);
    await delivered;
  } finally {
    await app.stop();
  }
  const client = new pg.Client({ connectionString: url });
  await client.connect();
  try {
    assert.deepEqual((await client.query("SELECT id, name FROM outbox_roles")).rows, [{ id: "r1", name: "admin" }]);
    assert.deepEqual((await client.query("SELECT * FROM openknot_outbox")).rows, []);
  } finally {
    await client.end();
  }
  assert.deepEqual(sent, [{ name: "admin" }]);
});

test(
  "on PostgreSQL work whose transaction a caught statement failure aborted reports no success",
  { skip },
  async () => {
    await prepare();
    const { start, changeDespiteRead, sent } = application();
    const app = await start();
    try {
      const result = await app.withScope((scope) => scope.resolve(changeDespiteRead)({ id: "r1", name: "admin" }));
      assert.ok(result.isError && UnitOfWorkError.is(result.error));
    } finally {
      await app.stop();
    }
    const client = new pg.Client({ connectionString: url });
    await client.connect();
    try {
      assert.deepEqual((await client.query("SELECT * FROM outbox_roles")).rows, []);
    } finally {
      await client.end();
    }
    assert.deepEqual(sent, []);
  },
);

test("on PostgreSQL concurrent claims never hand one name to two owners", { skip }, async () => {
  await prepare();
  const { start } = application();
  const app = await start();
  try {
    const store = app.resolve(outboxStore);
    const client = new pg.Client({ connectionString: url });
    await client.connect();
    try {
      await client.query(
        "INSERT INTO openknot_outbox (id, name, message) SELECT n::text, 'direct', '{}' FROM generate_series(1, 50) n",
      );
      const ids = Array.from({ length: 50 }, (_, index) => String(index + 1));
      // Claims overlap by chance: each round is one more race for the same records.
      for (let round = 0; round < 100; round++) {
        const claims = await Promise.all(
          ["one", "two", "three", "four"].map((owner) => store.claim("direct", owner, 100)),
        );
        assert.deepEqual(
          claims.filter((records) => records.length > 0).map((records) => records.map((record) => record.id)),
          [ids],
          `round ${round}`,
        );
        await client.query("UPDATE openknot_outbox SET claimed_until = 0");
      }

      assert.deepEqual(
        (await store.claim("direct", "five", 2)).map((record) => record.id),
        ["1", "2"],
      );
      await store.attempted("1", "five", "Error: broker unavailable");
      assert.deepEqual(await store.stuck(1), [
        { id: "1", name: "direct", attempts: 1, error: "Error: broker unavailable", setAside: false },
      ]);
    } finally {
      await client.end();
    }
  } finally {
    await app.stop();
  }
});

test("on PostgreSQL heldFor answers undefined, 0 or the time left of another owner's claim", { skip }, async () => {
  await prepare();
  const { start } = application();
  const app = await start();
  try {
    const store = app.resolve(outboxStore);
    const client = new pg.Client({ connectionString: url });
    await client.connect();
    try {
      assert.equal(await store.heldFor("direct", "one"), undefined, "nothing pending");
      for (const id of ["a", "b"]) {
        await client.query("INSERT INTO openknot_outbox (id, name, message) VALUES ($1, 'direct', '{}')", [id]);
      }
      assert.equal(await store.heldFor("direct", "one"), 0, "pending and unclaimed");

      await store.claim("direct", "one", 1);
      assert.equal(await store.heldFor("direct", "one"), 0, "held by the asking owner itself");
      const left = await store.heldFor("direct", "two");
      assert.ok(left !== undefined && left > 0 && left <= 30_001, `held by another owner: ${left}`);

      await client.query("UPDATE openknot_outbox SET claimed_until = 0");
      assert.equal(await store.heldFor("direct", "two"), 0, "expired");

      await store.complete(["a", "b"]);
      assert.equal(await store.heldFor("direct", "two"), undefined, "delivered records are not pending");
    } finally {
      await client.end();
    }
  } finally {
    await app.stop();
  }
});

test(
  "on PostgreSQL a claim without an owner is claimable whatever its lease says, and heldFor agrees",
  { skip },
  async () => {
    await prepare();
    const { start } = application();
    const app = await start();
    try {
      const store = app.resolve(outboxStore);
      const client = new pg.Client({ connectionString: url });
      await client.connect();
      try {
        const future = "(extract(epoch from clock_timestamp()) * 1000)::bigint + 60000";
        await client.query(
          `INSERT INTO openknot_outbox (id, name, message, claimed_by, claimed_until) VALUES ('a', 'direct', '{}', NULL, ${future})`,
        );
        await client.query(
          "INSERT INTO openknot_outbox (id, name, message, claimed_by, claimed_until) VALUES ('b', 'leased', '{}', 'gone', NULL)",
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
        await client.end();
      }
    } finally {
      await app.stop();
    }
  },
);

test("on PostgreSQL the schema's table is the one the store creates", { skip }, async () => {
  await prepare();
  await (await application().start()).stop();
  const { name, columns, indexes } = getTableConfig(outboxTable);
  const client = new pg.Client({ connectionString: url });
  await client.connect();
  try {
    const created = await client.query(
      `SELECT column_name AS name, data_type AS type, is_nullable = 'NO' AS required
      FROM information_schema.columns WHERE table_name = $1 ORDER BY ordinal_position`,
      [name],
    );
    assert.deepEqual(
      created.rows,
      columns.map((column) => ({ name: column.name, type: column.getSQLType(), required: column.notNull })),
    );
    const { rows } = await client.query<{ name: string }>(
      `SELECT c.relname AS name FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid
      WHERE i.indrelid = $1::regclass AND NOT i.indisunique`,
      [name],
    );
    assert.deepEqual(
      rows.map((row) => row.name),
      indexes.map((index) => index.config.name),
    );
  } finally {
    await client.end();
  }
});
