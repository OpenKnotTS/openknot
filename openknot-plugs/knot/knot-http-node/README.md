# @openknot-ts/knot-http-node

A native `node:http` and `node:https` host. It listens, drains admitted requests on shutdown and serves the `(request, response)` handler the application selects, with middleware, CORS, an access log and WebSocket upgrades. Routing, body parsing, body limits and errors belong to the handler; the host has no tRPC, Express, Fastify or WebSocket dependency.

## Usage

```ts
import { http } from "@openknot-ts/knot-http-node";
import { trpcHttp } from "@openknot-ts/trpc-knot-server-handler";
import { defineApplication } from "@openknot-ts/wire";

export const application = defineApplication({
  modules: [transport, http, trpcHttp],
});
```

`http` supplies the host; a protocol module such as `trpcHttp` implements its handler contract. Missing handlers fail at `runApplication()`, before any resource is acquired.

## API

| Export | Description |
| --- | --- |
| `http` | Ready module listing `httpServer`. |
| `httpServer` | The default host resource, configured by `httpConfig`. Resolves to `{ native, url, listening }`. |
| `nodeHttpServer({ handler, requirements?, options?, tls?, listen? })` | Declares another host: independent handlers, native options, HTTPS or several servers. |
| `httpConfig` | The default host's environment configuration. |
| `httpHandler` | Contract for the final `RequestListener`; implement it with `unit({ provides: httpHandler, factory })`. |
| `httpMiddleware`, `HttpMiddleware` | Collection contract for native `(request, response, next)` middleware. |
| `httpUpgrade`, `HttpUpgrade` | Collection contract for protocols that take over connections, such as WebSocket. |
| `httpCors`, `corsMiddleware`, `httpCorsConfig` | Opt-in CORS module, its middleware and its environment configuration. |
| `nodeCorsMiddleware({ requirements?, policy? })`, `CorsPolicy` | CORS with a policy from the application's own requirements. |
| `httpAccessLog`, `accessLogMiddleware` | Opt-in access log module and its middleware. |

The handler, middleware and upgrade contracts are also exported from `@openknot-ts/knot-http-node/handler`, which protocols import without loading the host.

## Configuration

| Variable | Default | Meaning |
| --- | --- | --- |
| `PORT` | `3000` | TCP port; `0` picks a free port. |
| `HTTP_HOST` | `127.0.0.1` | Bind address; IPv6 is supported. |
| `HTTP_REQUEST_TIMEOUT_MS` | native (`300000`) | Time to receive the whole request; `0` disables it. |
| `HTTP_HEADERS_TIMEOUT_MS` | native | Time to receive headers; `0` disables it. |
| `HTTP_KEEP_ALIVE_TIMEOUT_MS` | native (`5000`) | Idle time after a response before the connection closes. |
| `HTTP_KEEP_ALIVE_TIMEOUT_BUFFER_MS` | native (`1000`) | Extra socket time beyond the advertised keep-alive. |
| `HTTP_SOCKET_TIMEOUT_MS` | native (`0`) | Socket inactivity timeout; disabled so long responses and SSE stay open. |
| `HTTP_MAX_HEADER_SIZE` | native (`16384`) | Maximum header bytes. |
| `HTTP_MAX_HEADERS_COUNT` | native | Maximum header count; `0` removes the limit. |
| `HTTP_MAX_REQUESTS_PER_SOCKET` | native (`0`) | Requests per keep-alive connection; `0` is unlimited. |

Values are validated at startup. Unset tuning variables keep Node's defaults. Precedence: environment, then `options`, then Node defaults.

```sh
env HTTP_KEEP_ALIVE_TIMEOUT_MS=15000 HTTP_REQUEST_TIMEOUT_MS=120000 pnpm example:quickstart
```

## Custom hosts

`options` takes any Node `ServerOptions`, as an object or a callback over `requirements`. `listen` replaces the default `PORT`/`HTTP_HOST` configuration entirely: `httpConfig` is not read and the callback returns native `ListenOptions` (ports, Unix socket `path`, `backlog`, signals).

```ts
const settings = config({
  API_PORT: z.coerce.number().int().min(0).max(65_535).default(8080),
  API_HOST: z.string().default("127.0.0.1"),
});

const server = nodeHttpServer({
  handler: httpHandler,
  requirements: { settings },
  options: { highWaterMark: 64 * 1024 },
  listen: ({ settings }) => ({ port: settings.API_PORT, host: settings.API_HOST }),
});
```

Select it with `providePlugs([server])` instead of `http`. Several hosts can run side by side with their own settings. `httpServer.native` is the real `http.Server` for native APIs and events.

## HTTPS

`tls` takes Node's `TlsOptions`, as an object or a callback over `requirements`, and makes the host an `https.Server`; every other setting stays the same.

```ts
const server = nodeHttpServer({
  handler: httpHandler,
  requirements: { certificates },
  tls: ({ certificates }) => ({ key: certificates.key, cert: certificates.cert }),
});
```

HTTP/2 needs its own native server, such as [`@openknot-ts/fastify-server`](../../fastify/fastify-server/README.md), or a proxy in front.

## Middleware

Middleware units that provide `httpMiddleware` run in module order before the handler. Each receives the native `(request, response, next)`, may answer or `return next()`, and keeps the server as `this`. A middleware reached only as a dependency does not join the pipeline. [`@openknot-ts/knot-health`](../knot-health/README.md) uses this contract: select its `healthHttp` module to serve `/livez`, `/readyz` and `/health`.

Middleware written for Connect or Express, such as `cors`, `compression` or `helmet`, fits the contract: `next(error)` fails the request.

A handler or middleware that throws fails only its own request, at the stage where it throws, so a middleware does not catch the failures of the next one: the host hands the failure to `unattendedFailures`, which logs it and reports it when a reporter is bound, and answers 500, or closes the connection if headers were already sent. A handler answers the failures of the executions it invokes, as `trpcHttp` and `restRouter` do: Flow has already logged and reported them, so one it lets through is logged and reported twice.

### CORS

Select `httpCors` before the middleware that answers requests. It answers preflights itself and lets the named origins read the responses:

```ts
modules: [transport, httpAccessLog, httpCors, http, restNodeHttp];
```

| Variable | Default | Meaning |
| --- | --- | --- |
| `HTTP_CORS_ORIGINS` | required | Comma-separated origins, such as `https://app.example.com`, or `*`. |
| `HTTP_CORS_CREDENTIALS` | `false` | Lets those pages send cookies; rejected with `*`. |
| `HTTP_CORS_EXPOSED_HEADERS` | none | Comma-separated response headers a page may read. |
| `HTTP_CORS_MAX_AGE_SECONDS` | browser default | How long a browser keeps a preflight's answer. |

`nodeCorsMiddleware({ requirements, policy })` takes the policy from the application's own settings instead, and reads none of these. The routes still decide which methods and headers they take. A handler that sets its own `Vary` replaces the `Vary: Origin` of the middleware.

### Access log

`httpAccessLog` writes one `info` record for each request once its response is closed, as `GET /roles 200` with `method`, `path`, `status`, `durationMs` and, when the client went away, `aborted`. The query is left out. Middleware selected before it, such as the health probes, stays out of the log.

## WebSocket

Units that provide `httpUpgrade` take over the connections of one pathname each. With `ws`:

```ts
const sockets = unit({
  provides: httpUpgrade,
  factory: (): HttpUpgrade => {
    const server = new WebSocketServer({ noServer: true });
    server.on("connection", (client) => client.on("message", (message) => client.send(String(message))));
    return {
      path: "/socket",
      upgrade: (request, socket, head) =>
        server.handleUpgrade(request, socket, head, (client) => server.emit("connection", client, request)),
      close: () =>
        new Promise((resolve) => {
          server.close(() => resolve());
          for (const client of server.clients) {
            client.close(1001, "Server shutting down");
          }
        }),
    };
  },
});
```

- An upgrade to a path nobody takes reaches the handler as an ordinary request. Two upgrades for one path stop startup.
- Middleware does not run for an upgrade: authenticate and check the `Origin` in `upgrade`.
- An `upgrade` that throws is reported as a handler's failure is, and closes only its own connection.

## Lifecycle

- Once it listens, the host writes its address through the application's `logger`, as `HTTP server listening on http://127.0.0.1:3000`.
- The host is a Wire resource. It listens before startup tasks run, after Flow's listeners when it serves Flow exposures.
- A failed bind, or a cancelled startup, rejects `runApplication()` and releases the socket. `url` reports the bound address and port.
- On stop, admitted responses get `Connection: close` and finish; idle connections close at once; new requests on open sockets get 503. Only the application's `stopTimeoutMs` truncates admitted work, such as an upload that stalled.
- The host also awaits the `close()` of each `httpUpgrade` before it closes what is left. A protocol attached to `httpServer.native` instead closes its own connections before the host stops; those it leaves open are then closed. Flow topic and broadcast streams end when the application starts stopping.

## Examples and tests

- `pnpm --filter @openknot-ts/knot-http-node example` runs [examples/http.ts](examples/http.ts) with its own `API_PORT`/`API_HOST`.
- [test/server.test.ts](test/server.test.ts) covers configuration, ordering, startup failure and drain; [test/config.test.ts](test/config.test.ts) custom configuration; [test/middleware.test.ts](test/middleware.test.ts) the pipeline; [test/cors.test.ts](test/cors.test.ts) CORS; [test/access-log.test.ts](test/access-log.test.ts) the access log; [test/upgrade.test.ts](test/upgrade.test.ts) upgrades; [test/tls.test.ts](test/tls.test.ts) HTTPS; [test/defaults.test.ts](test/defaults.test.ts) default bindings; [test/portable.test.ts](test/portable.test.ts) the package imports. The certificate under `test/fixtures` is public test material.
- See also [`@openknot-ts/knot-http-bun`](../knot-http-bun/README.md) for the native `Bun.serve` host.
