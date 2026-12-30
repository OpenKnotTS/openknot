import { postgresClient } from "../src/index.ts";
import type { UnattendedFailure } from "@openknot-ts/error-reporting";
import { unattendedFailures } from "@openknot-ts/error-reporting/wire";
import type { LogRecord } from "@openknot-ts/logging";
import { logging } from "@openknot-ts/logging/wire";
import { defineApplication, providePlugs, runApplication, unit } from "@openknot-ts/wire";
import assert from "node:assert/strict";
import type { Socket } from "node:net";
import { createServer } from "node:net";
import { test } from "node:test";
import pg from "pg";

async function closedPort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as { readonly port: number };
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}

test("an unreachable server fails startup and ends the pool", async () => {
  const port = await closedPort();
  const pools: pg.Pool[] = [];
  const postgres = postgresClient({
    create: () => {
      const pool = new pg.Pool({ host: "127.0.0.1", port, user: "app", database: "app" });
      pools.push(pool);
      return pool;
    },
  });
  await assert.rejects(
    runApplication(defineApplication({ modules: [providePlugs([postgres])] }), { stopOn: [] }),
    /ECONNREFUSED/,
  );
  assert.equal(pools.length, 1);
  assert.equal(pools[0]!.ended, true);
});

test("a startup cancelled while a silent server holds the connection attempt stops at once", async () => {
  const sockets = new Set<Socket>();
  const controller = new AbortController();
  // The server accepts the connection and never answers, so node-postgres waits on it without a deadline.
  const silent = createServer((socket) => {
    sockets.add(socket);
    controller.abort(new Error("stopped during startup"));
  });
  await new Promise<void>((resolve) => silent.listen(0, "127.0.0.1", resolve));
  const { port } = silent.address() as { readonly port: number };
  const pools: pg.Pool[] = [];
  const postgres = postgresClient({
    create: () => {
      const pool = new pg.Pool({ host: "127.0.0.1", port, user: "app", database: "app" });
      pools.push(pool);
      return pool;
    },
  });
  try {
    await assert.rejects(
      runApplication(defineApplication({ modules: [providePlugs([postgres])] }), {
        stopOn: [],
        signal: controller.signal,
      }),
      /stopped during startup/,
    );
    assert.equal(pools[0]!.ending, true);
  } finally {
    for (const socket of sockets) {
      socket.destroy();
    }
    await new Promise<void>((resolve) => silent.close(() => resolve()));
  }
});

test("a cancelled startup ends the pool it created", async () => {
  const controller = new AbortController();
  const pools: pg.Pool[] = [];
  const postgres = postgresClient({
    create: () => {
      const pool = new pg.Pool({ host: "127.0.0.1", port: 1, user: "app", database: "app" });
      pools.push(pool);
      controller.abort(new Error("stopped during startup"));
      return pool;
    },
  });
  await assert.rejects(
    runApplication(defineApplication({ modules: [providePlugs([postgres])] }), {
      stopOn: [],
      signal: controller.signal,
    }),
  );
  assert.equal(pools[0]!.ended, true);
});

/** A server that accepts every login and answers nothing else, whose connections a test can drop. */
async function loginServer() {
  const sockets = new Set<Socket>();
  const server = createServer((socket) => {
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket)).on("error", () => undefined);
    // AuthenticationOk, then ReadyForQuery while idle.
    socket.once("data", () => socket.write(Buffer.from([0x52, 0, 0, 0, 8, 0, 0, 0, 0, 0x5a, 0, 0, 0, 5, 0x49])));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const drop = () => {
    for (const socket of sockets) {
      socket.destroy();
    }
  };
  return {
    port: (server.address() as { readonly port: number }).port,
    drop,
    async close() {
      drop();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

test("an outage is reported once, whether its connections are idle or in use, and its end is logged", async () => {
  const server = await loginServer();
  const failures: UnattendedFailure[] = [];
  const messages: string[] = [];
  const postgres = postgresClient({
    create: () => new pg.Pool({ host: "127.0.0.1", port: server.port, user: "app", database: "app" }),
  });
  const app = await runApplication(
    defineApplication({
      modules: [
        providePlugs([
          postgres,
          unit({
            provides: unattendedFailures,
            factory: () => (failure: UnattendedFailure) => void failures.push(failure),
          }),
          unit({
            provides: logging,
            factory: () => ({ write: ({ message }: LogRecord) => void messages.push(message) }),
          }),
        ]),
      ],
    }),
    { stopOn: [] },
  );
  try {
    const pool = app.resolve(postgres);
    for (const outage of [1, 2]) {
      const connections = await Promise.all([pool.connect(), pool.connect(), pool.connect()]);
      const ended = Promise.all(
        connections.map((connection) => new Promise<void>((resolve) => connection.once("end", resolve))),
      );
      const [idle, ...inUse] = connections;
      idle!.release();
      server.drop();
      await ended;
      for (const connection of inUse) {
        connection.release();
      }
      assert.equal(pool.totalCount, 0);
      assert.equal(failures.length, outage);
      assert.equal(failures[outage - 1]!.source, "openknot.postgres");
      assert.match(String(failures[outage - 1]!.error), /terminated unexpectedly|ECONNRESET/);

      (await pool.connect()).release();
      assert.deepEqual(
        messages.filter((message) => message.includes("PostgreSQL")),
        ["Connected to PostgreSQL", ...Array<string>(outage).fill("PostgreSQL connection restored")],
      );
    }
  } finally {
    await app.stop();
    await server.close();
  }
});

test("a connection that the application opened in create is reported when it is lost", async () => {
  const server = await loginServer();
  const failures: UnattendedFailure[] = [];
  const postgres = postgresClient({
    create: async () => {
      const pool = new pg.Pool({ host: "127.0.0.1", port: server.port, user: "app", database: "app" });
      (await pool.connect()).release();
      return pool;
    },
  });
  const reported = Promise.withResolvers<void>();
  const receiver = unit({
    provides: unattendedFailures,
    factory: () => (failure: UnattendedFailure) => {
      failures.push(failure);
      reported.resolve();
    },
  });
  const app = await runApplication(defineApplication({ modules: [providePlugs([postgres, receiver])] }), {
    stopOn: [],
  });
  try {
    server.drop();
    await reported.promise;
    assert.equal(failures.length, 1);
  } finally {
    await app.stop();
    await server.close();
  }
});
