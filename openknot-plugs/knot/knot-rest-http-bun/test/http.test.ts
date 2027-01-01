import { bunRestHandler, restBunHttp } from "../src/index.ts";
import { error, failure, success } from "@openknot-ts/behavior";
import type { ErrorReport } from "@openknot-ts/error-reporting";
import { errorReporter } from "@openknot-ts/error-reporting/wire";
import { command, expose, publisher, query, writer } from "@openknot-ts/flow";
import { provideFlow } from "@openknot-ts/flow/wire";
import { bunHttpServer, http, httpServer } from "@openknot-ts/knot-http-bun";
import type { RestUpload } from "@openknot-ts/knot-rest";
import { restRoutes } from "@openknot-ts/knot-rest";
import type { LogRecord } from "@openknot-ts/logging";
import { logging } from "@openknot-ts/logging/wire";
import { config, defineApplication, plug, providePlugs, runApplication, unit } from "@openknot-ts/wire";
import { test } from "bun:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { connect } from "node:net";
import { setTimeout } from "node:timers/promises";
import { z } from "zod";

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

function send(url: URL, body: string, contentType = "application/json") {
  return fetch(url, { method: "POST", headers: { "content-type": contentType }, body });
}

test("the Bun host serves REST routes with native bodies, limits and status codes", async () => {
  const app = await runApplication(
    defineApplication({ modules: [http, restBunHttp, provideFlow([createRole, getRole]), providePlugs([roleRoutes])] }),
    { env: { PORT: "0", REST_MAX_BODY_SIZE: "64" }, stopOn: [] },
  );
  try {
    const url = app.resolve(httpServer).url;
    const created = await send(new URL("/roles", url), JSON.stringify({ name: "admin" }));
    assert.deepEqual(
      [created.status, created.headers.get("content-type"), await created.json()],
      [201, "application/json", { id: "r1", name: "admin" }],
    );
    const fetched = await fetch(new URL("/roles/r1?verbose=yes", url));
    assert.deepEqual([fetched.status, await fetched.json()], [200, { id: "r1", verbose: "yes" }]);
    const taken = await send(new URL("/roles", url), JSON.stringify({ name: "taken" }));
    assert.deepEqual(
      [taken.status, await taken.json()],
      [409, { type: "RoleNameTaken", message: "Role taken exists" }],
    );
    assert.equal((await fetch(new URL("/missing", url))).status, 404);
    const head = await fetch(new URL("/roles/r1", url), { method: "HEAD" });
    assert.deepEqual([head.status, head.headers.get("content-type"), await head.text()], [200, "application/json", ""]);
    const patched = await fetch(new URL("/roles/r1", url), { method: "PATCH" });
    assert.deepEqual([patched.status, patched.headers.get("allow")], [405, "GET, HEAD"]);
    assert.equal((await send(new URL("/roles", url), "name=admin", "text/plain")).status, 415);
    const malformed = await send(new URL("/roles", url), "{");
    assert.deepEqual(
      [malformed.status, ((await malformed.json()) as { readonly type: string }).type],
      [400, "InvalidInput"],
    );
    assert.equal((await send(new URL("/roles", url), JSON.stringify({ name: "x".repeat(100) }))).status, 413);
  } finally {
    await app.stop();
  }
});

test("independent REST handlers keep separate body limits on separate native servers", async () => {
  const settings = config({
    SMALL_LIMIT: z.coerce.number().int().nonnegative(),
    LARGE_LIMIT: z.coerce.number().int().nonnegative(),
  });
  const smallHandler = bunRestHandler({
    requirements: { settings },
    maxBodySize: ({ settings }) => settings.SMALL_LIMIT,
  });
  const largeHandler = bunRestHandler({
    requirements: { settings },
    maxBodySize: ({ settings }) => settings.LARGE_LIMIT,
  });
  const options = () => ({ port: 0, hostname: "127.0.0.1" });
  const small = bunHttpServer({ handler: smallHandler, options });
  const large = bunHttpServer({ handler: largeHandler, options });
  const app = await runApplication(
    defineApplication({
      modules: [providePlugs([small, large, roleRoutes]), provideFlow([createRole, getRole])],
    }),
    { env: { SMALL_LIMIT: "32", LARGE_LIMIT: "128", PORT: "unused", REST_MAX_BODY_SIZE: "unused" }, stopOn: [] },
  );
  try {
    assert.notEqual(app.resolve(small).url, app.resolve(large).url);
    const body = JSON.stringify({ name: "x".repeat(64) });
    const rejected = await send(new URL("/roles", app.resolve(small).url), body);
    const accepted = await send(new URL("/roles", app.resolve(large).url), body);
    assert.equal(rejected.status, 413);
    assert.deepEqual([accepted.status, await accepted.json()], [201, { id: "r1", name: "x".repeat(64) }]);
  } finally {
    await app.stop();
  }
});

test("a client that disconnects cancels its execution and discards its staged work", async () => {
  const entered = Promise.withResolvers<void>();
  const cancelled = Promise.withResolvers<void>();
  const published: number[] = [];
  const events = publisher<number>();
  const wait = expose({
    handler: command({
      requirements: { events },
      async run(_input, ctx) {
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
    defineApplication({ modules: [http, restBunHttp, provideFlow([wait]), providePlugs([routes, output])] }),
    { env: { PORT: "0" }, stopOn: [] },
  );
  try {
    const client = new AbortController();
    const response = fetch(new URL("/wait", app.resolve(httpServer).url), { method: "POST", signal: client.signal });
    await entered.promise;
    client.abort();
    await assert.rejects(response);
    await cancelled.promise;
    assert.deepEqual(published, []);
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
    defineApplication({ modules: [http, restBunHttp, provideFlow([slow]), providePlugs([routes])] }),
    { env: { PORT: "0" }, stopOn: [] },
  );
  const url = new URL("/slow", app.resolve(httpServer).url);
  const response = fetch(url, { method: "POST" });
  await entered.promise;
  const stopped = app.stop();
  release.resolve();
  const answered = await response;
  assert.deepEqual([answered.status, await answered.json()], [200, { done: true }]);
  await stopped;
  await assert.rejects(fetch(url, { method: "POST" }));
});

test("a custom body limit consumes only the application's validated config", async () => {
  const settings = config({ API_BODY_LIMIT: z.coerce.number().int().nonnegative() });
  const adapter = bunRestHandler({
    requirements: { settings },
    maxBodySize: ({ settings }) => settings.API_BODY_LIMIT,
  });
  const server = bunHttpServer({ handler: adapter });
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
    const response = await send(new URL("/roles", url), '{"name":"admin"}');
    assert.deepEqual([response.status, await response.json()], [201, { id: "r1", name: "admin" }]);
    assert.equal((await send(new URL("/roles", url), JSON.stringify({ name: "x".repeat(64) }))).status, 413);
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
        restBunHttp,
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

test("the host's idle timeout ends an upload that stalls, and neither a slow execution nor a stream that pauses", async () => {
  // Bun closes idle connections in steps of about four seconds.
  const pause = 6_000;
  const slow = expose({
    handler: command<{ readonly name: string }, string>()({
      run: async ({ name }) => {
        await setTimeout(pause);
        return success(name);
      },
    }),
  });
  const report = expose({ handler: query({ run: () => success("report") }) });
  const routes = restRoutes({
    port: expose.compose({ slow, report }),
    routes: {
      slow: { post: "/slow", input: z.object({ name: z.string() }) },
      report: {
        get: "/report",
        respond: () => {
          const parts = ["first ", "last"];
          return {
            content: new ReadableStream<Uint8Array>({
              async pull(controller) {
                const part = parts.shift();
                if (part === undefined) {
                  controller.close();
                  return;
                }
                await setTimeout(part === "last" ? pause : 0);
                controller.enqueue(new TextEncoder().encode(part));
              },
            }),
          };
        },
      },
    },
  });
  const app = await runApplication(
    defineApplication({ modules: [http, restBunHttp, provideFlow([slow, report]), providePlugs([routes])] }),
    { env: { PORT: "0", HTTP_IDLE_TIMEOUT_SECONDS: "1" }, stopOn: [] },
  );
  const { url } = app.resolve(httpServer);
  const stalled = async () => {
    const client = connect(Number(new URL(url).port), "127.0.0.1");
    client.write(
      'POST /slow HTTP/1.1\r\nHost: test\r\nContent-Type: application/json\r\nContent-Length: 99\r\n\r\n{"name"',
    );
    await once(client, "close");
  };
  try {
    const [executed, streamed] = await Promise.all([
      send(new URL("/slow", url), JSON.stringify({ name: "late" })),
      fetch(new URL("/report", url)).then(async (response) => [
        response.headers.get("connection"),
        await response.text(),
      ]),
      stalled(),
    ]);
    assert.deepEqual([executed.status, await executed.json()], [200, "late"]);
    assert.deepEqual(streamed, ["close", "first last"]);
  } finally {
    await app.stop();
  }
}, 20_000);

test("a body above the host's own limit answers 413 and is no defect of the application", async () => {
  const reports: ErrorReport[] = [];
  const storeFile = writer<(content: ReadableStream<Uint8Array>) => Promise<string>>();
  const upload = expose({
    handler: command<{ readonly body: { readonly content: ReadableStream<Uint8Array> } }, string>()({
      requirements: { storeFile },
      run: async ({ body }, ctx) => success(await ctx.storeFile(body.content)),
    }),
  });
  const routes = restRoutes({
    port: upload,
    routes: { post: "/", body: "stream", maxBodySize: 1_000_000, input: z.object({ body: z.custom<RestUpload>() }) },
  });
  const storage = plug({ port: storeFile, bind: () => (content) => new Response(content).text() });
  const reporter = unit({
    provides: errorReporter,
    factory: () => (report: ErrorReport) => void reports.push(report),
  });
  const app = await runApplication(
    defineApplication({
      modules: [http, restBunHttp, provideFlow([upload]), providePlugs([routes, storage, reporter])],
    }),
    { env: { PORT: "0", HTTP_MAX_REQUEST_BODY_SIZE: "100000" }, stopOn: [] },
  );
  try {
    const url = app.resolve(httpServer).url;
    const chunked = async function* () {
      for (let part = 0; part < 5; part += 1) {
        yield new Uint8Array(50_000);
      }
    };
    assert.equal((await fetch(url, { method: "POST", body: new Uint8Array(200_000) })).status, 413);
    assert.equal((await fetch(url, { method: "POST", body: chunked() })).status, 413);
    assert.deepEqual(
      reports.filter(({ expected }) => expected !== true),
      [],
    );
  } finally {
    await app.stop();
  }
});
