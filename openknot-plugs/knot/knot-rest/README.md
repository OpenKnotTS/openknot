# @openknot-ts/knot-rest

Serves Flow exposures as plain HTTP/JSON routes: route declarations, matching, input validation, authentication and error-to-status mapping. It imports no HTTP host; [`@openknot-ts/knot-rest-http-node`](../knot-rest-http-node/README.md), [`@openknot-ts/knot-rest-http-bun`](../knot-rest-http-bun/README.md) and [`@openknot-ts/knot-rest-fastify`](../knot-rest-fastify/README.md) serve the same routes natively.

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

The route's Standard Schema `input` validates each request once, as tRPC's `.input()` does; exposures carry no schema. The validated value is the path parameters plus the query (`GET`, `DELETE`) or the JSON body (`POST`, `PUT`, `PATCH`). Query values are strings, repeated keys arrays. Failures answer 400 with `{ type: "InvalidInput", message, issues }`.

## Guards and authentication

`guards(request)` builds the exposure's named guard inputs from `params`, `query` and `headers`. `authenticate: true`, router-wide or per route, reads `Authorization: Bearer <token>` and resolves the actor through Flow's `executionActorResolver`; a missing or rejected credential answers 401.

## Errors

`errors` maps an error `type` to a status, answering `{ type, message }`, or to `(error) => ({ status, body })`, as Spring maps exceptions with `@ExceptionHandler`.

- **Declared errors.** Each authored error of the exposure (handler, `view` and guards) needs a status in the route's `errors` or the router's; a new error fails compilation until it has one.
- **Plug failures.** The router's `errors` also takes the typed failures that plugs throw and no exposure declares, such as a capability's own: `errors: { VersionConflict: 409 }`. Always map the ones your routes can receive. Flow keeps their identity, and an unmapped one answers 500 without its message. A failure its factory declared expected is reported as expected and logged at `warn` only where its kind's level allows: with the default `LOG_LEVEL_EXPOSE=error` an exposure writes nothing for it at all. Unmapped, it leaves no error log and, with a default reporter such as Sentry's, no issue; any other plug failure is a defect that Flow logs at `error` and reports as unexpected, once.
- **Reserved names.** The router answers the framework's own errors itself, so the types reject them as keys of the router's `errors` unless an exposure declares them: Flow's `InternalFlowError`, `UnitOfWorkError`, `PostCommitError`, `InputCancelledError`, `InputUnavailableError` and `ActorAuthenticationError`, Behavior's `InternalBehaviorError`, which Flow classifies, and the router's `InvalidInput` and `RestBodyError`. Nothing rejects them at runtime, and keys must be literal types.
- **Declared under a reserved name.** The types then require a status, but the router's own answer wins for the names it answers itself: `ActorAuthenticationError` 401, `InvalidInput` 400, `InputCancelledError` 499, `InputUnavailableError` 503, and a declared `RestBodyError` by its own `status`. Other names, such as `UnitOfWorkError`, are mapped like any other.
- **Lookalikes.** A plug's error named `InvalidInput` or `RestBodyError` is an unmapped failure, answered 500, unless the application maps that name for the route or the router, as it must for an exposure that declares it; the router then takes it for the declared error. A plug's error named like a Flow error is wrapped by Flow as an `InternalFlowError`, so the router answers 500.

Framework failures have fixed answers:

| Failure | Status | Body |
| --- | --- | --- |
| invalid input, malformed path or JSON | 400 | `{ type: "InvalidInput", … }` |
| `ActorAuthenticationError` | 401, with `WWW-Authenticate: Bearer` | `{ type, message }` |
| body above the limit (adapter) | 413 | none |
| body that is not `application/json` (adapter) | 415 | none |
| `InputCancelledError`: the client went away, also while its actor resolves or its body uploads, when nothing is reported | 499 | none |
| `InputUnavailableError`: the application is stopping | 503 | none |
| any other failure | 500 | `{ type: "InternalError" }` |

A failed execution is logged and reported by Flow, as the plug failures above describe. A failure of the router's own, such as an output its schema rejects or a mapping that fails, is logged and reported once through `unattendedFailures` and answers 500.

## Responses

The body is the exposure's value as JSON. `status` defaults to 200; `undefined` answers 204. An optional `output` schema encodes the response. Each request carries the client's signal, the actor, trace propagation from the request headers and the `http.request.method` and `http.route` attributes.

## Writing an adapter

| Export | Description |
| --- | --- |
| `restAnswer({ requirements?, maxBodySize? })` | A unit: `({ method, url, headers, body, signal })` resolves to `{ status, headers?, body? }` for the adapter to write; a failure of the router's own answers 500. |
| `restNodeAnswer({ requirements?, maxBodySize? })` | The same over Node's `(request, response)`: it derives the client's signal, answers 400 to a malformed target and closes the connection after 413 and 415. `//host/path` is a path and matches no route, so it cannot reach `/path` past a proxy's rules. |
| `RestBodyOptions` | The options of both. A body is read only for routes that take one, up to `REST_MAX_BODY_SIZE` (bytes, default 1 MiB, from `restConfig`) unless `maxBodySize` selects another limit. |
| `restRouter` | The merged router that both call. |

The signal should abort only when the client goes away, so admitted requests drain while the host stops.

## Tests

[test/routes.test.ts](test/routes.test.ts) covers matching, input, authentication, guards, framework defaults, error maps, 201/204, output, propagation and collisions; [test/routes-types.ts](test/routes-types.ts) route keys, inputs, guards and exhaustive error maps.
