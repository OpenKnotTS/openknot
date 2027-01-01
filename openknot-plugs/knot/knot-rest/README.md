# @openknot-ts/knot-rest

Serves Flow exposures as plain HTTP routes: matching, input validation, forms and uploads, bearer and cookie authentication, JSON, files and redirects, HTTP caching and error-to-status mapping. It imports no HTTP host; [`@openknot-ts/knot-rest-http-node`](../knot-rest-http-node/README.md), [`@openknot-ts/knot-rest-http-bun`](../knot-rest-http-bun/README.md) and [`@openknot-ts/knot-rest-fastify`](../knot-rest-fastify/README.md) serve the same routes natively.

## Usage

```ts
import { expose } from "@openknot-ts/flow";
import { restRoutes } from "@openknot-ts/knot-rest";
import { providePlugs } from "@openknot-ts/wire";

export const roleRoutes = restRoutes({
  port: expose.compose({ createRole: createRoleExposure, getRole: getRoleExposure }),
  authenticate: true,
  errors: { AccessDenied: 403 },
  routes: {
    createRole: {
      post: "/roles",
      input: roleSchema,
      status: 201,
      guards: (request) => ({ access: request.headers.get("x-access") ?? undefined }),
      errors: { RoleNameTaken: (error) => ({ status: 409, body: { role: error.role } }) },
    },
    getRole: { get: "/roles/:id", input: z.object({ id: z.string() }), errors: { RoleNotFound: 404 } },
  },
});

export const transport = providePlugs([roleRoutes]);
// container: modules [..., transport, http, restNodeHttp]
```

## Routes

- `port` is one exposure or an `expose.compose({ ... })` composition, as in `plug()`. One exposure takes its route directly (`restRoutes({ port: renameUser, routes: { post: "/users/rename", input } })`); a composition takes one route per member, checked at compile time.
- Each route has exactly one method key, `get`, `post`, `put`, `patch` or `delete`, whose value is the path: static segments and `:name` parameters.
- Selected route sets merge into `restRouter` at startup. Duplicate method and path, or different parameter names at one position, fail startup.
- `HEAD` is answered wherever `GET` is, without the body. An empty segment, as in `/roles/`, is no value of a parameter.
- A path parameter must be a field of the input schema that takes text, and an `output` schema must take what the exposure answers; both are checked at compile time. A path that is only a `string` is checked at the first request.
- Unknown paths answer 404; a known path with another method answers 405 with `Allow`. Literal segments win over parameters.

## Input

The route's Standard Schema `input` validates each request once, as tRPC's `.input()` does; exposures carry no schema. The validated value is the path parameters plus the query (`GET`, `DELETE`) or the body (`POST`, `PUT`, `PATCH`). Query values are strings, repeated keys arrays. Failures answer 400 with `{ type: "InvalidInput", message, issues }`.

### Forms and uploads

`body` says how a `POST`, `PUT` or `PATCH` route takes its body, and `maxBodySize` gives it a limit in bytes of its own:

| `body` | Takes | The input gets |
| --- | --- | --- |
| `"json"` (default) | `application/json` | its fields |
| `"form"` | `multipart/form-data`, `application/x-www-form-urlencoded` | its fields as strings and its files as `File`, repeated names as arrays; all of it is held in memory |
| `"stream"` | any type | the query, and `body` as a `RestUpload`: `{ content, type, size? }`, whose `content` is a `ReadableStream` that nothing holds in memory |

```ts
storePhoto: {
  put: "/roles/:id/photo",
  body: "stream",
  maxBodySize: 50 * 1024 * 1024,
  input: z.object({
    id: z.string(),
    body: z.custom<RestUpload>().refine(({ type }) => type === "image/png", "Only PNG files."),
  }),
},
```

The command states what it needs of an upload in its own input, without a type of this package, and hands the bytes to a writer, whose plug reads them to their end:

```ts
const storePhoto = command<{ readonly id: string; readonly body: { readonly content: ReadableStream<Uint8Array> } }>()({
  requirements: { storeFile },
  run: async ({ id, body }, ctx) => {
    await ctx.storeFile(id, body.content);
    return success();
  },
});
```

A page sends a file to it as `fetch(url, { method: "PUT", body: file })`. `type` and `size` are what the client declared. Reading past the limit fails the stream, and the route answers 413 whatever the plug makes of that failure; a plug that keeps what came before it has stored a part.

## Guards and authentication

`guards(request)` builds the exposure's named guard inputs from `params`, `query`, `headers` and `cookies`. `authenticate: true`, router-wide or per route, reads `Authorization: Bearer <token>` and resolves the actor through Flow's `executionActorResolver`; a missing or rejected credential answers 401.

`authenticate: { cookie: "session" }` takes the token from that cookie when the request has no bearer token, so browsers and other clients share the routes. The token is whatever `executionActorResolver` resolves, a JWT or the id of a session. A route signs in by setting the cookie:

```ts
signIn: {
  post: "/session",
  input: credentialsSchema,
  respond: ({ token, expiresInSeconds }) => ({
    cookies: [{ name: "session", value: token, maxAgeSeconds: expiresInSeconds }],
  }),
},
```

### Other origins

Any page can have a browser send a request, with the application's cookies. So a write without a bearer token, on every route, also one that signs in, must come from the application's own origin, as `Sec-Fetch-Site`, or `Origin` against `Host` or HTTP/2's `:authority`, tells; another page's answers 403 with `{ type: "CrossOriginRequest" }`. Clients that are no browser send neither header and are not affected.

`HTTP_TRUSTED_ORIGINS` names other origins that may write, comma-separated, such as `https://app.example.com` for a front end on its own subdomain, which also needs [CORS](../knot-http-node/README.md#cors), with credentials when it sends cookies.

## Errors

`errors` maps an error `type` to a status, answering `{ type, message }`, or to `(error) => ({ status, body?, headers?, cookies? })`, as Spring maps exceptions with `@ExceptionHandler`.

- **Declared errors.** Each authored error of the exposure (handler, `view` and guards) needs a status in the route's `errors` or the router's; a new error fails compilation until it has one.
- **Plug failures.** The router's `errors` also takes the typed failures that plugs throw and no exposure declares, such as a capability's own: `errors: { VersionConflict: 409 }`. Always map the ones your routes can receive. Flow keeps their identity, and an unmapped one answers 500 without its message. A failure its factory declared expected is reported as expected and logged at `warn` only where its kind's level allows: with the default `LOG_LEVEL_EXPOSE=error` an exposure writes nothing for it at all. Unmapped, it leaves no error log and, with a default reporter such as Sentry's, no issue; any other plug failure is a defect that Flow logs at `error` and reports as unexpected, once.
- **Reserved names.** The router answers the framework's own errors itself, so the types reject them as keys of the router's `errors` unless an exposure declares them: Flow's `InternalFlowError`, `UnitOfWorkError`, `PostCommitError`, `InputCancelledError`, `InputUnavailableError` and `ActorAuthenticationError`, Behavior's `InternalBehaviorError`, which Flow classifies, and the router's `InvalidInput`, `CrossOriginRequest` and `RestBodyError`. Nothing rejects them at runtime, and keys must be literal types.
- **Declared under a reserved name.** The types then require a status, but the router's own answer wins for the names it answers itself: `ActorAuthenticationError` 401, `InvalidInput` 400, `CrossOriginRequest` 403, `InputCancelledError` 499, `InputUnavailableError` 503, and a declared `RestBodyError` by its own `status`. Other names, such as `UnitOfWorkError`, are mapped like any other.
- **Lookalikes.** A plug's error named `InvalidInput`, `CrossOriginRequest` or `RestBodyError` is an unmapped failure, answered 500, unless the application maps that name for the route or the router, as it must for an exposure that declares it; the router then takes it for the declared error. A plug's error named like a Flow error is wrapped by Flow as an `InternalFlowError`, so the router answers 500.

Framework failures have fixed answers:

| Failure | Status | Body |
| --- | --- | --- |
| invalid input, malformed path, JSON or form | 400 | `{ type: "InvalidInput", … }` |
| `ActorAuthenticationError` | 401, with `WWW-Authenticate: Bearer` | `{ type, message }` |
| a write by another origin's page without a bearer token | 403 | `{ type: "CrossOriginRequest", message }` |
| body above the limit | 413 | none |
| body of another type than the route takes | 415 | none |
| `InputCancelledError`: the client went away, also while its actor resolves or its body uploads, when nothing is reported | 499 | none |
| `InputUnavailableError`: the application is stopping | 503 | none |
| any other failure | 500 | `{ type: "InternalError" }` |

A failed execution is logged and reported by Flow, as the plug failures above describe. A failure of the router's own, such as an output its schema rejects, a header that HTTP does not take or a mapping that fails, is logged and reported once through `unattendedFailures` and answers 500.

## Responses

The body is the exposure's value as JSON. `status` defaults to 200; `undefined` answers 204. An optional `output` schema encodes the response. Each request carries the client's signal, the actor, trace propagation from the request headers and the `http.request.method` and `http.route` attributes.

`respond(answer, request)` replaces that, and the `output` schema, for a route that answers with more than its value:

| Field | Meaning |
| --- | --- |
| `status` | 2xx, or 3xx for a redirect, which needs a `location` header; the route's `status` by default, 204 without a body. |
| `headers` | Response headers by name; they win over the ones below. |
| `cookies` | `{ name, value, maxAgeSeconds?, path?, domain?, httpOnly?, secure?, sameSite? }`. A cookie is `HttpOnly`, `Secure`, `SameSite=Lax` and for every path unless it says otherwise; `maxAgeSeconds: 0` removes it. |
| `body` | A JSON value. |
| `content` | A `Blob` or a `ReadableStream` of bytes, instead of `body`. |
| `download` | The file name under which a browser saves the content. |

```ts
moved: { get: "/old", respond: () => ({ status: 308, headers: { location: "/new" } }) },
report: {
  get: "/reports/:id",
  input: z.object({ id: z.string() }),
  errors: { ReportNotFound: 404 },
  respond: ({ file, name, version }) => ({ headers: { etag: `"${version}"` }, content: file, download: name }),
},
```

- **Files.** The reader's plug opens the file: `openAsBlob(path)` on Node, `Bun.file(path)` on Bun; neither reads it into memory. A `Blob` is sent under its own `type`, with its length, and answers `Range` requests with 206 or 416, so downloads resume and media seeks. Content is `application/octet-stream` without a type and always `X-Content-Type-Options: nosniff`.
- **Streams.** What has no `Blob` is a stream, sent as it comes; it ends as soon as the client goes away. One that fails breaks the connection off and is logged and reported, since its answer has begun. One that is not sent, as for `HEAD`, a 304 or an answer that `respond` describes wrongly, is cancelled.
- **HTTP caching.** `headers: { "cache-control": "private, no-cache" }` lets a client keep the answer. Such JSON gets an `ETag` of its content, and a client that has it already is answered 304. Content is compared by the `etag` or `last-modified` that `respond` gives it. Without `cache-control`, or with `no-store`, nothing is added.

## Writing an adapter

| Export | Description |
| --- | --- |
| `restAnswer({ requirements?, maxBodySize? })` | A unit: `({ method, url, headers, body, signal })` resolves to `{ status, headers?, cookies?, body? }` for the adapter to write: `cookies` are whole `Set-Cookie` headers, `body` text, a `Blob` or a `ReadableStream`; a failure of the router's own answers 500. |
| `restNodeAnswer({ requirements?, maxBodySize? })` | The same over Node's `(request, response)`: its content is a Node `Readable`, which the adapter destroys when it does not send it. It derives the client's signal, answers 400 to a malformed target and closes an HTTP/1 connection after a body that was refused or left unread halfway. `//host/path` is a path and matches no route, so it cannot reach `/path` past a proxy's rules. |
| `RestBodyOptions` | The options of both. A body is read only for routes that take one, up to `REST_MAX_BODY_SIZE` (bytes, default 1 MiB, from `restConfig`) unless `maxBodySize`, or the route's own, selects another limit. |
| `restRouter` | The merged router that both call. |

The signal should abort only when the client goes away, so admitted requests drain while the host stops.

## Tests

[test/web.test.ts](test/web.test.ts) covers headers, cookies, cookie authentication, caching, ranges, streams, forms and uploads; [test/content-tests.ts](test/content-tests.ts) is the suite that every host runs; [test/routes.test.ts](test/routes.test.ts) covers matching, input, authentication, guards, framework defaults, error maps, 201/204, output, propagation and collisions; [test/routes-types.ts](test/routes-types.ts) route keys, inputs, guards and exhaustive error maps.
