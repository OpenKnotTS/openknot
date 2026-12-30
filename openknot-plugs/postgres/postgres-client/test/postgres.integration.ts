import { postgresClient, postgresHealthCheck } from "../src/index.ts";
import type { UnattendedFailure } from "@openknot-ts/error-reporting";
import { unattendedFailures } from "@openknot-ts/error-reporting/wire";
import { health, healthProbes } from "@openknot-ts/health";
import type { LogRecord } from "@openknot-ts/logging";
import { logging } from "@openknot-ts/logging/wire";
import { defineApplication, providePlugs, runApplication, unit } from "@openknot-ts/wire";
import assert from "node:assert/strict";
import { test } from "node:test";
import pg from "pg";

const url = process.env.DATABASE_URL ?? "";
const skip = url === "" ? "set DATABASE_URL to run against Postgres" : false;

test("the pool serves queries and health while running and ends on stop", { skip }, async () => {
  const records: LogRecord[] = [];
  const recorded = unit({
    provides: logging,
    factory: () => ({ write: (record: LogRecord) => void records.push(record) }),
  });
  let pool: pg.Pool | undefined;
  const postgres = postgresClient({
    create: () => (pool = new pg.Pool({ connectionString: url })),
  });
  const app = await runApplication(
    defineApplication({ modules: [providePlugs([postgres, postgresHealthCheck({ postgres }), recorded]), health] }),
    { stopOn: [] },
  );
  try {
    const { rows } = await app.resolve(postgres).query<{ readonly answer: number }>("SELECT 41 + 1 AS answer");
    assert.deepEqual(rows, [{ answer: 42 }]);
    const report = await app.resolve(healthProbes).health({ signal: new AbortController().signal });
    assert.deepEqual(report.checks, { postgres: "up" });
    assert.deepEqual(
      records.map(({ message }) => message).filter((message) => message.includes("PostgreSQL")),
      ["Connected to PostgreSQL"],
    );
  } finally {
    await app.stop();
  }
  assert.equal(pool!.ended, true);
  assert.equal(pool!.totalCount, 0);
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(
    process.getActiveResourcesInfo().filter((name) => name === "TCPSocketWrap"),
    [],
    "every connection's socket has closed",
  );
});

test("a pool the application already queried in create still closes every connection on stop", { skip }, async () => {
  let pool: pg.Pool | undefined;
  const postgres = postgresClient({
    create: async () => {
      pool = new pg.Pool({ connectionString: url });
      await pool.query("SELECT 1");
      return pool;
    },
  });
  const app = await runApplication(defineApplication({ modules: [providePlugs([postgres])] }), { stopOn: [] });
  await app.stop();
  assert.equal(pool!.totalCount, 0);
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(
    process.getActiveResourcesInfo().filter((name) => name === "TCPSocketWrap"),
    [],
  );
});

test("a pool whose first queries still run as create returns closes on stop", { skip, timeout: 5_000 }, async () => {
  let pool: pg.Pool | undefined;
  const queries: Promise<unknown>[] = [];
  const postgres = postgresClient({
    create: () => {
      pool = new pg.Pool({ connectionString: url });
      queries.push(pool.query("SELECT 1"), pool.query("SELECT 2"));
      return pool;
    },
  });
  const app = await runApplication(defineApplication({ modules: [providePlugs([postgres])] }), { stopOn: [] });
  await Promise.all(queries);
  await app.stop();
  assert.equal(pool!.totalCount, 0);
});

test("a transaction whose connection the server ends fails alone, and the pool goes on", { skip }, async () => {
  const failures: UnattendedFailure[] = [];
  const receiver = unit({
    provides: unattendedFailures,
    factory: () => (failure: UnattendedFailure) => void failures.push(failure),
  });
  const postgres = postgresClient({ create: () => new pg.Pool({ connectionString: url }) });
  const app = await runApplication(defineApplication({ modules: [providePlugs([postgres, receiver])] }), {
    stopOn: [],
  });
  try {
    const pool = app.resolve(postgres);
    const inUse = await pool.connect();
    const ended = new Promise<void>((resolve) => inUse.once("end", resolve));
    await inUse.query("BEGIN");
    const { rows } = await inUse.query<{ readonly pid: number }>("SELECT pg_backend_pid() AS pid");
    await pool.query("SELECT pg_terminate_backend($1)", [rows[0]!.pid]);
    await ended;
    await assert.rejects(inUse.query("COMMIT"));
    inUse.release();
    assert.deepEqual(
      failures.map(({ source }) => source),
      ["openknot.postgres"],
    );
    assert.equal((await pool.query("SELECT 1")).rowCount, 1);
  } finally {
    await app.stop();
  }
});
