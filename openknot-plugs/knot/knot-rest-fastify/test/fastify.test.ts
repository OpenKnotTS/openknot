import { fastifyRestPlugin, restFastify } from "../src/index.ts";
import { error, failure, success } from "@openknot-ts/behavior";
import type { ErrorReport } from "@openknot-ts/error-reporting";
import { errorReporter } from "@openknot-ts/error-reporting/wire";
import type { FastifyPlugin } from "@openknot-ts/fastify-server";
import { fastifyHttp, fastifyHttpServer, fastifyPlugins, fastifyServer } from "@openknot-ts/fastify-server";
import { command, expose, publisher, query } from "@openknot-ts/flow";
import { provideFlow } from "@openknot-ts/flow/wire";
import { restRoutes } from "@openknot-ts/knot-rest";
import type { LogRecord } from "@openknot-ts/logging";
import { logging } from "@openknot-ts/logging/wire";
import { config, defineApplication, plug, providePlugs, runApplication, unit } from "@openknot-ts/wire";
import fastify from "fastify";
import assert from "node:assert/strict";
import { once } from "node:events";
import type { IncomingMessage } from "node:http";
import { request } from "node:http";
import { connect as connectHttp2 } from "node:http2";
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

function send(url: string, body: string, contentType = "application/json") {
  return fetch(url, { method: "POST", headers: { "content-type": contentType }, body });
}

test("the Fastify host serves REST routes with native bodies, limits and status codes", async () => {
  const app = await runApplication(
    defineApplication({
      modules: [fastifyHttp, restFastify, provideFlow([createRole, getRole]), providePlugs([roleRoutes])],
    }),
    { env: { PORT: "0", REST_MAX_BODY_SIZE: "64" }, stopOn: [] },
  );
  try {
    const url = app.resolve(fastifyServer).url;
    const created = await send(`${url}/roles`, JSON.stringify({ name: "admin" }));
    assert.deepEqual(
      [created.status, created.headers.get("content-type"), await created.json()],
      // Fastify frames a JSON string with its charset.
      [201, "application/json; charset=utf-8", { id: "r1", name: "admin" }],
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

test("a custom body limit consumes only the application's validated config", async () => {
  const settings = config({ API_BODY_LIMIT: z.coerce.number().int().nonnegative() });
  const adapter = fastifyRestPlugin({
    requirements: { settings },
    maxBodySize: ({ settings }) => settings.API_BODY_LIMIT,
  });
  const definition = defineApplication({
    modules: [fastifyHttp, providePlugs([adapter, roleRoutes]), provideFlow([createRole, getRole])],
  });
  const env = { PORT: "0", API_BODY_LIMIT: "32", REST_MAX_BODY_SIZE: "unused" };
  await assert.rejects(
    runApplication(definition, { env: { ...env, API_BODY_LIMIT: "-1" }, stopOn: [] }),
    /API_BODY_LIMIT/,
  );
  const app = await runApplication(definition, { env, stopOn: [] });
  try {
    const url = app.resolve(fastifyServer).url;
    const response = await send(`${url}/roles`, '{"name":"admin"}');
    assert.deepEqual([response.status, await response.json()], [201, { id: "r1", name: "admin" }]);
    assert.equal((await send(`${url}/roles`, JSON.stringify({ name: "x".repeat(64) }))).status, 413);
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
    defineApplication({ modules: [fastifyHttp, restFastify, provideFlow([wait]), providePlugs([routes, output])] }),
    { env: { PORT: "0" }, stopOn: [] },
  );
  try {
    const client = new AbortController();
    const response = fetch(`${app.resolve(fastifyServer).url}/wait`, { method: "POST", signal: client.signal });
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
    defineApplication({ modules: [fastifyHttp, restFastify, provideFlow([slow]), providePlugs([routes])] }),
    { env: { PORT: "0" }, stopOn: [] },
  );
  const response = fetch(`${app.resolve(fastifyServer).url}/slow`, { method: "POST" });
  await entered.promise;
  const stopped = app.stop();
  release.resolve();
  const answered = await response;
  assert.deepEqual([answered.status, await answered.json()], [200, { done: true }]);
  await stopped;
  assert.equal(process.getActiveResourcesInfo().includes("TCPServerWrap"), false);
});

test("routes other plugins register take precedence over the REST routes, which keep their own body handling", async () => {
  const echo = unit({
    provides: fastifyPlugins,
    factory: (): FastifyPlugin => async (instance) => {
      instance.post("/echo", async (request) => request.body);
    },
  });
  const app = await runApplication(
    defineApplication({
      modules: [fastifyHttp, restFastify, provideFlow([createRole, getRole]), providePlugs([roleRoutes, echo])],
    }),
    { env: { PORT: "0" }, stopOn: [] },
  );
  try {
    const url = app.resolve(fastifyServer).url;
    const echoed = await send(`${url}/echo`, JSON.stringify({ parsed: "by Fastify" }));
    assert.deepEqual([echoed.status, await echoed.json()], [200, { parsed: "by Fastify" }]);
    const created = await send(`${url}/roles`, JSON.stringify({ name: "admin" }));
    assert.deepEqual([created.status, await created.json()], [201, { id: "r1", name: "admin" }]);
  } finally {
    await app.stop();
  }
});

test("a request a hook answered while its route still ran keeps that answer", async () => {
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
  const timeout = unit({
    provides: fastifyPlugins,
    // Unencapsulated, so its hooks reach the routes of the other plugins.
    factory: (): FastifyPlugin =>
      Object.assign<FastifyPlugin, object>(
        async (instance) => {
          instance.addHook("onRequest", async (_request, reply) => {
            void entered.promise.then(() => reply.code(503).send("timeout"));
          });
          instance.addHook("onResponse", async () => answered.resolve());
        },
        { [Symbol.for("skip-override")]: true },
      ),
  });
  const app = await runApplication(
    defineApplication({
      modules: [fastifyHttp, provideFlow([slow]), providePlugs([timeout, routes]), restFastify],
    }),
    { env: { PORT: "0" }, stopOn: [] },
  );
  try {
    const response = await fetch(`${app.resolve(fastifyServer).url}/slow`);
    assert.deepEqual([response.status, await response.text()], [503, "timeout"]);
    await ran.promise;
  } finally {
    await app.stop();
  }
});

test("a target that begins with two slashes is a path of its own, not a host before a route", async () => {
  const app = await runApplication(
    defineApplication({
      modules: [fastifyHttp, restFastify, provideFlow([createRole, getRole]), providePlugs([roleRoutes])],
    }),
    { env: { PORT: "0" }, stopOn: [] },
  );
  try {
    const { hostname, port } = new URL(app.resolve(fastifyServer).url);
    const status = async (path: string) => {
      const call = request({ hostname, port, path }).end();
      const [response] = (await once(call, "response")) as [IncomingMessage];
      response.resume();
      return response.statusCode;
    };
    assert.equal(await status("/roles/r1"), 200);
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
        fastifyHttp,
        restFastify,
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
    const { hostname, port } = new URL(app.resolve(fastifyServer).url);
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

test("over HTTP/2 a page of the application's own origin writes, and a body above the limit answers 413", async () => {
  const server = fastifyHttpServer({
    create: () => fastify({ http2: true }),
    listen: () => ({ port: 0, host: "127.0.0.1" }),
  });
  const warnings: Error[] = [];
  const warned = (warning: Error) => void warnings.push(warning);
  process.on("warning", warned);
  const app = await runApplication(
    defineApplication({
      modules: [providePlugs([server, roleRoutes]), restFastify, provideFlow([createRole, getRole])],
    }),
    { env: { REST_MAX_BODY_SIZE: "64" }, stopOn: [] },
  );
  const { origin } = new URL(app.resolve(server).url);
  const client = connectHttp2(origin);
  const status = async (from: string, name: string) => {
    const stream = client.request({
      ":method": "POST",
      ":path": "/roles",
      "content-type": "application/json",
      origin: from,
    });
    stream.end(JSON.stringify({ name }));
    const [headers] = (await once(stream, "response")) as [{ readonly ":status"?: number }];
    stream.close();
    return headers[":status"];
  };
  try {
    assert.equal(await status(origin, "admin"), 201);
    assert.equal(await status("http://evil.example", "admin"), 403);
    assert.equal(await status(origin, "x".repeat(100)), 413);
    await setTimeout(0);
    assert.deepEqual(warnings, []);
  } finally {
    process.off("warning", warned);
    client.close();
    await app.stop();
  }
});
