# @openknot-ts/knot-http-bun

A native `Bun.serve` host with Wire lifecycle, environment configuration, middleware, CORS, an access log and graceful draining. Protocols implement its Fetch handler contract; the host has no protocol, health or Node HTTP dependency.

## Usage

```ts
import { http, httpServer } from "@openknot-ts/knot-http-bun";
import { httpHandler } from "@openknot-ts/knot-http-bun/handler";
import { defineApplication, providePlugs, runApplication, unit } from "@openknot-ts/wire";

const handler = unit({
  provides: httpHandler,
  factory: () => (request) => Response.json({ path: new URL(request.url).pathname }),
});

const app = await runApplication(defineApplication({ modules: [providePlugs([handler]), http] }));
console.log(app.resolve(httpServer).url);
await app.stopped;
```

## API

| Export | Description |
| --- | --- |
| `http` | Ready module listing `httpServer`. |
| `httpServer` | The default host resource. Resolves to `HttpServer<Data>`: `{ native, url, listening }`. |
| `bunHttpServer({ handler, requirements?, options? })` | Declares another host with native `BunHttpOptions<Data, Route>` (TLS, routes, WebSockets, Unix sockets). |
| `httpConfig` | The default host's environment configuration. |
| `httpHandler`, `HttpHandler<Data>` | Contract for the fallback `fetch` handler; it receives the native `Request` and `Server<Data>`. |
| `httpMiddleware`, `HttpMiddleware` | Collection contract for `(request, server, next)` middleware. |
| `httpCors`, `corsMiddleware`, `httpCorsConfig` | Opt-in CORS module, its middleware and its environment configuration. |
| `bunCorsMiddleware({ requirements?, policy? })`, `CorsPolicy` | CORS with a policy from the application's own requirements. |
| `httpAccessLog`, `accessLogMiddleware` | Opt-in access log module and its middleware. |
| `requestUrl(request)` | The request's `URL`, also for an HTTP/1.0 request without a `Host`, whose native `url` is relative. |

The handler and middleware contracts are also exported from `@openknot-ts/knot-http-bun/handler`, without the host.

## Configuration

| Variable | Default | Meaning |
| --- | --- | --- |
| `PORT` | `3000` | TCP port; `0` picks a free port. |
| `HTTP_HOST` | `127.0.0.1` | Bind address. |
| `HTTP_IDLE_TIMEOUT_SECONDS` | `255` | `0`–`255`; `0` disables the inactivity timeout. |
| `HTTP_MAX_REQUEST_BODY_SIZE` | Bun default | Maximum request body in bytes. |

Precedence: environment, then an `options` object, then the defaults above. `development` defaults to `false`. Combining `unix` with an explicit `PORT` or `HTTP_HOST` is rejected.

## Custom hosts

An `options` object keeps the default environment tuning. An `options(dependencies)` callback replaces it entirely: `httpConfig` is not read, and the callback returns native options from the application's own validated config.

```ts
const settings = config({
  API_PORT: z.coerce.number().int().min(0).max(65_535).default(8080),
  API_HOST: z.string().default("127.0.0.1"),
});

const server = bunHttpServer({
  handler: httpHandler,
  requirements: { settings },
  options: ({ settings }) => ({ port: settings.API_PORT, hostname: settings.API_HOST, idleTimeout: 0 }),
});
```

Select it with `providePlugs([server])` instead of `http`. Route and WebSocket data types are inferred from the options:

```ts
const socketHandler = unit({
  factory: (): HttpHandler<{ userId: string }> => (request, server) => {
    if (server.upgrade(request, { data: { userId: "example" } })) return;
    return new Response("Upgrade required", { status: 426 });
  },
});

const socketServer = bunHttpServer({
  handler: socketHandler,
  options: {
    websocket: {
      message(socket, message) {
        socket.send(`${socket.data.userId}: ${message}`);
      },
    },
  },
});
```

HTTPS is the native `tls` option, `options: ({ certificates }) => ({ tls: { key: certificates.key, cert: certificates.cert } })`, and Bun's experimental `http2: true` serves HTTP/2 beside it.

## Middleware

Units that provide `httpMiddleware` run in module order and return a response or `next()`'s result. **Middleware wraps the fallback `fetch`; native `routes` bypass it.** A middleware reached only as a dependency does not join. [`@openknot-ts/knot-health-bun`](../knot-health-bun/README.md) serves the health probes this way.

### CORS

Select `httpCors` before the middleware that answers requests. It answers preflights itself and lets the named origins read the responses:

```ts
modules: [transport, httpAccessLog, httpCors, http, restBunHttp];
```

| Variable | Default | Meaning |
| --- | --- | --- |
| `HTTP_CORS_ORIGINS` | required | Comma-separated origins, such as `https://app.example.com`, or `*`. |
| `HTTP_CORS_CREDENTIALS` | `false` | Lets those pages send cookies; rejected with `*`. |
| `HTTP_CORS_EXPOSED_HEADERS` | none | Comma-separated response headers a page may read. |
| `HTTP_CORS_MAX_AGE_SECONDS` | browser default | How long a browser keeps a preflight's answer. |

`bunCorsMiddleware({ requirements, policy })` takes the policy from the application's own settings instead, and reads none of these. The routes still decide which methods and headers they take.

### Access log

`httpAccessLog` writes one `info` record for each request once its response is ready, as `GET /roles 200` with `method`, `path`, `status`, `durationMs` and, when the client went away, `aborted`. A streamed body is sent after its record. A request that fails is logged as `GET /roles failed`, since the host's error handler answers it later. The query is left out, and middleware selected before it, such as the health probes, stays out of the log.

## Lifecycle

- Once it listens, the host writes its address through the application's `logger`, as `HTTP server listening on http://127.0.0.1:3000`.
- A handler, middleware or native route that throws fails only its own request: the host hands the failure to `unattendedFailures`, which logs it and reports it when a reporter is bound, and answers 500 unless a native `error` option answers it. A handler answers the failures of the executions it invokes, as `trpcHttp` and `restRouter` do: Flow has already logged and reported them, so one it lets through is logged and reported twice.
- A request whose `Host` is not an authority, such as `a/b`, is answered 400 before any middleware: it would change the path that they read.
- A WebSocket callback that throws or rejects is reported the same way and leaves its connection open; the native `websocket.error` runs after the report.
- `Bun.serve()` listens when constructed, inside the resource's `initialize`, so `native` is available from then on. Missing handlers and invalid configuration fail before acquisition; bind failures and cancelled startups unwind.
- `url` is the bound URL with a trailing slash; build paths with `new URL("/path", server.url)`.
- `app.stop()` awaits native `server.stop()`, which waits for active responses until the application's `stopTimeoutMs` passes and then closes them. Open WebSockets are closed with 1001 (going away). Other indefinite streams end in shutdown tasks.
- Bun counts the time without a byte in either direction as idle, also while a handler works, where Node counts only the time between requests. So the host waits for the longest that Bun takes, not for its default of 10 seconds. A handler that works for longer calls `server.timeout(request, 0)`, as `restBunHttp` does; the host puts its timeout back once it answers. A stream that pauses for longer also answers with `Connection: close`, which leaves its connection untimed until it ends. See [Bun's server documentation](https://bun.sh/docs/runtime/http/server).

## Examples and tests

Requires Bun 1.4.4+ next to Node and pnpm.

```sh
pnpm build
pnpm --filter @openknot-ts/knot-http-bun test
pnpm --filter @openknot-ts/knot-http-bun example
```

- [examples/http.ts](examples/http.ts) serves JSON with its own `API_PORT`/`API_HOST`.
- [test/server.test.ts](test/server.test.ts) lifecycle and drain; [test/config.test.ts](test/config.test.ts) custom configuration; [test/native.test.ts](test/native.test.ts) middleware, WebSockets and Unix sockets; [test/cors.test.ts](test/cors.test.ts) CORS; [test/access-log.test.ts](test/access-log.test.ts) the access log; [test/error-reporting.test.ts](test/error-reporting.test.ts) failures; [test/tls.test.ts](test/tls.test.ts) HTTPS; [test/types.ts](test/types.ts) inference; [test/integration.test.ts](test/integration.test.ts) tRPC's Fetch adapter calling Flow exposures with health middleware. The certificate under `test/fixtures` is public test material.
- See [`@openknot-ts/knot-http-node`](../knot-http-node/README.md) for the Node host.
