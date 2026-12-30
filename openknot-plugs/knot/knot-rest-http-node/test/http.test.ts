import { nodeRestHandler, restNodeHttp } from "../src/index.ts";
import { error, failure, success } from "@openknot-ts/behavior";
import type { ErrorReport } from "@openknot-ts/error-reporting";
import { errorReporter } from "@openknot-ts/error-reporting/wire";
import { command, expose, publisher, query } from "@openknot-ts/flow";
import { provideFlow } from "@openknot-ts/flow/wire";
import type { HttpMiddleware } from "@openknot-ts/knot-http-node";
import { http, httpMiddleware, httpServer, nodeHttpServer } from "@openknot-ts/knot-http-node";
import { restRoutes } from "@openknot-ts/knot-rest";
import type { LogRecord } from "@openknot-ts/logging";
import { logging } from "@openknot-ts/logging/wire";
import { composeModule, config, defineApplication, plug, providePlugs, runApplication, unit } from "@openknot-ts/wire";
import assert from "node:assert/strict";
import { once } from "node:events";
import type { IncomingMessage } from "node:http";
import { request } from "node:http";
import { connect } from "node:net";
import { test } from "node:test";
import { setTimeout } from "node:timers/promises";
import { z } from "zod";

/** The current job keeps the objects it created alive until it ends: two turns of the event loop, then a collection. */
async function collect(): Promise<void> {
  const gc = (globalThis as { gc?: (options: object) => void }).gc ?? assert.fail("run with node --expose-gc");
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));
  // A full collection: a single regular cycle can leave unreachable objects behind under load.
  gc({ type: "major", execution: "sync", flavor: "last-resort" });
}

const RoleNameTaken = error("RoleNameTaken", (role: string) => ({ message: `Role ${role} exists`, role }));
const createRole = expose({
  handler: command<{ readonly name: string }, { readonly id: string; readonly name: string }>()({
    run: (input) =>
      input.name === "taken" ? failure(RoleNameTaken(input.name)) : success({ id: "r1", name: input.name }),
  }),
});
const getRole = expose({
  handler: query<{ readonly id: string; readonly verbose?: string | undefined }, object>()({
    run: (input) => success({ id: input.id, verbose: input.verbose }),
  }),
});
const roleRoutes = restRoutes({
  port: expose.compose({ createRole, getRole }),
  routes: {
    createRole: { post: "/roles", input: z.object({ name: z.string() }), status: 201, errors: { RoleNameTaken: 409 } },
    getRole: { get: "/roles/:id", input: z.object({ id: z.string(), verbose: z.string().optional() }) },
  },
});

test("a custom body limit consumes only the application's validated config", async () => {
  const settings = config({ API_BODY_LIMIT: z.coerce.number().int().nonnegative() });
  const adapter = nodeRestHandler({
    requirements: { settings },
    maxBodySize: ({ settings }) => settings.API_BODY_LIMIT,
  });
  const server = nodeHttpServer({ handler: adapter });
  const definition = defineApplication({
    modules: [providePlugs([server, roleRoutes]), provideFlow([createRole, getRole])],
  });
  const env = { PORT: "0", API_BODY_LIMIT: "32", REST_MAX_BODY_SIZE: "unused" };
  await assert.rejects(
    runApplication(definition, { env: { ...env, API_BODY_LIMIT: "-1" }, stopOn: [] }),
    /API_BODY_LIMIT/,
  );
  const app = await runApplication(definition, { env, stopOn: [] });
  try {
    const url = app.resolve(server).url;
    const response = await send(`${url}/roles`, '{"name":"admin"}');
    assert.deepEqual([response.status, await response.json()], [201, { id: "r1", name: "admin" }]);
    assert.equal((await send(`${url}/roles`, JSON.stringify({ name: "x".repeat(64) }))).status, 413);
  } finally {
    await app.stop();
  }
});

test("independent REST handlers keep separate body limits on separate native servers", async () => {
  const settings = config({
    SMALL_LIMIT: z.coerce.number().int().nonnegative(),
    LARGE_LIMIT: z.coerce.number().int().nonnegative(),
  });
  const smallHandler = nodeRestHandler({
    requirements: { settings },
    maxBodySize: ({ settings }) => settings.SMALL_LIMIT,
  });
  const largeHandler = nodeRestHandler({
    requirements: { settings },
    maxBodySize: ({ settings }) => settings.LARGE_LIMIT,
  });
  const listen = () => ({ port: 0, host: "127.0.0.1" });
  const small = nodeHttpServer({ handler: smallHandler, listen });
  const large = nodeHttpServer({ handler: largeHandler, listen });
  const app = await runApplication(
    defineApplication({
      modules: [providePlugs([small, large, roleRoutes]), provideFlow([createRole, getRole])],
    }),
    { env: { SMALL_LIMIT: "32", LARGE_LIMIT: "128", PORT: "unused", REST_MAX_BODY_SIZE: "unused" }, stopOn: [] },
  );
  try {
    assert.notEqual(app.resolve(small).url, app.resolve(large).url);
    const body = JSON.stringify({ name: "x".repeat(64) });
    const rejected = await send(`${app.resolve(small).url}/roles`, body);
    const accepted = await send(`${app.resolve(large).url}/roles`, body);
    assert.equal(rejected.status, 413);
    assert.deepEqual([accepted.status, await accepted.json()], [201, { id: "r1", name: "x".repeat(64) }]);
  } finally {
    await app.stop();
  }
});

function send(url: string, body: string, contentType = "application/json") {
  return fetch(url, { method: "POST", headers: { "content-type": contentType }, body });
}

test("the Node host serves REST routes with native bodies, limits and status codes", async () => {
  const app = await runApplication(
    defineApplication({
      modules: [http, restNodeHttp, provideFlow([createRole, getRole]), providePlugs([roleRoutes])],
    }),
    { env: { PORT: "0", REST_MAX_BODY_SIZE: "64" }, stopOn: [] },
  );
  try {
    const url = app.resolve(httpServer).url;
    const created = await send(`${url}/roles`, JSON.stringify({ name: "admin" }));
    assert.deepEqual(
      [created.status, created.headers.get("content-type"), await created.json()],
      [201, "application/json", { id: "r1", name: "admin" }],
    );
    const fetched = await fetch(`${url}/roles/r1?verbose=yes`);
    assert.deepEqual([fetched.status, await fetched.json()], [200, { id: "r1", verbose: "yes" }]);
    const taken = await send(`${url}/roles`, JSON.stringify({ name: "taken" }));
    assert.deepEqual(
      [taken.status, await taken.json()],
      [409, { type: "RoleNameTaken", message: "Role taken exists" }],
    );
    assert.equal((await fetch(`${url}/missing`)).status, 404);
    const patched = await fetch(`${url}/roles/r1`, { method: "PATCH" });
    assert.deepEqual([patched.status, patched.headers.get("allow")], [405, "GET, HEAD"]);
    const text = await send(`${url}/roles`, "name=admin", "text/plain");
    assert.deepEqual([text.status, text.headers.get("connection")], [415, "close"]);
    const malformed = await send(`${url}/roles`, "{");
    assert.deepEqual(
      [malformed.status, ((await malformed.json()) as { readonly type: string }).type],
      [400, "InvalidInput"],
    );
    const large = await send(`${url}/roles`, JSON.stringify({ name: "x".repeat(100) }));
    assert.equal(large.status, 413);
  } finally {
    await app.stop();
  }
});

test("a route's own failure answers 500 and is logged and reported once", async () => {
  const describeRole = expose({
    handler: query<{ readonly id: string }, object>()({ run: (input) => success(input) }),
  });
  const strictRoutes = restRoutes({
    port: expose.compose({ describeRole }),
    routes: {
      describeRole: {
        get: "/strict/:id",
        input: z.object({ id: z.string() }),
        output: z.object({ id: z.string().max(0) }),
      },
    },
  });
  const records: LogRecord[] = [];
  const reports: ErrorReport[] = [];
  const app = await runApplication(
    defineApplication({
      modules: [
        http,
        restNodeHttp,
        provideFlow([describeRole]),
        providePlugs([strictRoutes]),
        composeModule({
          providers: {
            recorded: unit({
              provides: logging,
              factory: () => ({ write: (record: LogRecord) => void records.push(record) }),
            }),
            reporter: unit({
              provides: errorReporter,
              factory: () => (report: ErrorReport) => void reports.push(report),
            }),
          },
        }),
      ],
    }),
    { env: { PORT: "0" }, stopOn: [] },
  );
  try {
    const response = await fetch(`${app.resolve(httpServer).url}/strict/r1`);
    assert.equal(response.status, 500);
    assert.deepEqual(
      records.filter((record) => record.level === "error").map((record) => record.message),
      ["openknot.rest failed"],
    );
    assert.deepEqual(
      reports.map((report) => [report.source, report.expected]),
      [["openknot.rest", false]],
    );
  } finally {
    await app.stop();
  }
});

test("a client that disconnects cancels its execution, rolls its work back and leaves nothing of it", async () => {
  const entered = Promise.withResolvers<void>();
  const cancelled = Promise.withResolvers<void>();
  const published: number[] = [];
  const kept: WeakRef<object>[] = [];
  const events = publisher<number>();
  const wait = expose({
    handler: command({
      requirements: { events },
      async run(_input, ctx) {
        kept.push(new WeakRef(ctx));
        await ctx.events.publish(1);
        entered.resolve();
        await new Promise((resolve) => ctx.signal.addEventListener("abort", resolve, { once: true }));
        cancelled.resolve();
        return success();
      },
    }),
  });
  const routes = restRoutes({ port: expose.compose({ wait }), routes: { wait: { post: "/wait" } } });
  const output = plug({ port: events, bind: () => (value) => void published.push(value) });
  const app = await runApplication(
    defineApplication({ modules: [http, restNodeHttp, provideFlow([wait]), providePlugs([routes, output])] }),
    { env: { PORT: "0" }, stopOn: [] },
  );
  try {
    const client = new AbortController();
    const response = fetch(`${app.resolve(httpServer).url}/wait`, { method: "POST", signal: client.signal });
    await entered.promise;
    client.abort();
    await assert.rejects(response);
    await cancelled.promise;
    await collect();
    assert.deepEqual(published, []);
    assert.equal(kept.length, 1);
    assert.equal(kept[0]!.deref(), undefined);
  } finally {
    await app.stop();
  }
});

test("a request admitted before the application began stopping is still answered, and the server closes", async () => {
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const slow = expose({
    handler: command({
      async run() {
        entered.resolve();
        await release.promise;
        return success({ done: true });
      },
    }),
  });
  const routes = restRoutes({ port: expose.compose({ slow }), routes: { slow: { post: "/slow" } } });
  const app = await runApplication(
    defineApplication({ modules: [http, restNodeHttp, provideFlow([slow]), providePlugs([routes])] }),
    { env: { PORT: "0" }, stopOn: [] },
  );
  const response = fetch(`${app.resolve(httpServer).url}/slow`, { method: "POST" });
  await entered.promise;
  const stopped = app.stop();
  release.resolve();
  const answered = await response;
  assert.deepEqual([answered.status, await answered.json()], [200, { done: true }]);
  await stopped;
  assert.equal(process.getActiveResourcesInfo().includes("TCPServerWrap"), false);
});

test("a request a middleware answered while its route still ran keeps that answer", async () => {
  const entered = Promise.withResolvers<void>();
  const answered = Promise.withResolvers<void>();
  const ran = Promise.withResolvers<void>();
  const slow = expose({
    handler: query({
      run: async () => {
        entered.resolve();
        await answered.promise;
        // The route answers in the turns that follow.
        setImmediate(() => setImmediate(ran.resolve));
        return success("late");
      },
    }),
  });
  const routes = restRoutes({ port: expose.compose({ slow }), routes: { slow: { get: "/slow" } } });
  // As a timeout does, it does not wait for the handler it called.
  const timeout = unit({
    provides: httpMiddleware,
    factory: (): HttpMiddleware => (_request, response, next) => {
      void entered.promise.then(() => response.writeHead(503).end("timeout", answered.resolve));
      next();
    },
  });
  const app = await runApplication(
    defineApplication({ modules: [http, restNodeHttp, provideFlow([slow]), providePlugs([routes, timeout])] }),
    { env: { PORT: "0" }, stopOn: [] },
  );
  try {
    const response = await fetch(`${app.resolve(httpServer).url}/slow`);
    assert.deepEqual([response.status, await response.text()], [503, "timeout"]);
    await ran.promise;
  } finally {
    await app.stop();
  }
});

test("a target that begins with two slashes is a path of its own, not a host before a route", async () => {
  const app = await runApplication(
    defineApplication({
      modules: [http, restNodeHttp, provideFlow([createRole, getRole]), providePlugs([roleRoutes])],
    }),
    { env: { PORT: "0" }, stopOn: [] },
  );
  try {
    const { hostname, port } = new URL(app.resolve(httpServer).url);
    const status = async (path: string) => {
      const call = request({ hostname, port, path }).end();
      const [response] = (await once(call, "response")) as [IncomingMessage];
      response.resume();
      return response.statusCode;
    };
    assert.equal(await status("/roles/r1"), 200);
    // The absolute form, which every server accepts, names its host and then the path.
    assert.equal(await status("http://api.example/roles/r1"), 200);
    assert.equal(await status("http://"), 400);
    for (const path of ["//evil/roles/r1", "/\\evil/roles/r1", "//"]) {
      assert.equal(await status(path), 404, path);
    }
  } finally {
    await app.stop();
  }
});

test("a client that goes away while it uploads is answered as cancelled and reported nowhere", async () => {
  const reports: unknown[] = [];
  const written: string[] = [];
  const app = await runApplication(
    defineApplication({
      modules: [
        http,
        restNodeHttp,
        provideFlow([createRole, getRole]),
        providePlugs([
          roleRoutes,
          unit({ provides: errorReporter, factory: () => (report: ErrorReport) => void reports.push(report) }),
          unit({
            provides: logging,
            factory: () => ({ write: ({ message }: LogRecord) => void written.push(message) }),
          }),
        ]),
      ],
    }),
    { env: { PORT: "0" }, stopOn: [] },
  );
  try {
    const { hostname, port } = new URL(app.resolve(httpServer).url);
    const socket = connect(Number(port), hostname);
    socket.write(
      'POST /roles HTTP/1.1\r\nHost: api\r\nContent-Type: application/json\r\nContent-Length: 50\r\n\r\n{"name":',
    );
    await setTimeout(50);
    socket.destroy();
    await setTimeout(100);
    assert.deepEqual(reports, []);
    assert.deepEqual(
      written.filter((message) => message.endsWith("failed")),
      [],
    );
  } finally {
    await app.stop();
  }
});
