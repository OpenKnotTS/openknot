# @openknot-ts/trpc-context

The native tRPC request context: it keeps credentials private, resolves the actor in native middleware before protected procedures enter Flow, and selects trace propagation fields. The root entry works with plain tRPC, without Wire.

## API

| Entry | Export | Description |
| --- | --- | --- |
| `@openknot-ts/trpc-context` | `createTrpcContext({ tracing? })` | Context factory returning `TrpcAuthenticationContext`. |
| | `actorAuthentication(resolve, credential?)` | Native middleware that supplies a verified `ctx.actor`. `credential({ method, headers })` reads the token of a request that names none itself. |
| | `authenticationErrorFormatter` | Adds public authentication failures to `error.data.authenticationError`, and replaces the message of every `INTERNAL_SERVER_ERROR` with `Internal server error`. |
| | `invokeFlow(ctx, invoke, request?)`, `flowInput(reference, value)` | Call a Flow input from a procedure. |
| | `TrpcContext`, `TrpcAuthenticationContext`, `TrpcContextFactory`, `TrpcContextInput` | Types. |
| `@openknot-ts/trpc-context/wire` | `trpcContextFactory` | The context factory as a unit, using `optional(trace)`. |
| | `trpcContext` | Module for custom adapters that resolve the factory. |
| | `trpcFailures` | An `onError` for tRPC's adapters that hands server errors to `unattendedFailures`. |
| | `trpcAuthentication` | `actorAuthentication` over the application's `executionActorResolver`. |
| | `trpcCookieAuthentication(cookie)` | The same, which also takes the token from this cookie. |

The [Knot server handler](../trpc-knot-server-handler/README.md) and [`@openknot-ts/trpc-fastify`](../trpc-fastify/README.md) require the factory themselves.

## Calling Flow

Routes declared with [`trpcRouter()`](../trpc-router/README.md) receive exposures as native resolvers. Other routers use `invokeFlow`, which forwards only the context's `signal`, `actor` and `propagation`:

```ts
createRole: trpc.procedure.input(createRoleSchema).mutation(({ input, ctx }) => invokeFlow(ctx, createRoleExposure, { input })),
getState: trpc.procedure.query(({ ctx }) => invokeFlow(ctx, getStateExposure)),
```

A cancelled input becomes `CLIENT_CLOSED_REQUEST` and an unavailable one (during shutdown) `SERVICE_UNAVAILABLE`, with the Flow error as `cause`. Other errors reach tRPC unchanged.

## Server errors

- **To the client.** An error without a tRPC code of its own, an authored one included, is an `INTERNAL_SERVER_ERROR` and answers without its message. For the client to see an authored error, map it: `throw new TRPCError({ code: "CONFLICT", message, cause })`.
- **To the application.** Flow logs and reports the failures of the executions it runs. `trpcFailures` hands every other server error, such as one of an actor resolver or of a procedure's own code, to `unattendedFailures` as `openknot.trpc` with its `path`, unless the client had left. The Knot and Fastify handlers include it.

## Protected procedures

Supply an actor resolver with `actorResolver({ requirements, resolve })` from `@openknot-ts/flow/wire` or [`provideAuth0`](../../auth0/auth0-actor/README.md), then use `trpcAuthentication`:

```ts
const router = trpcRouter({
  requirements: { authentication: trpcAuthentication, getProfileExposure },
  routes: ({ trpc, authentication, getProfileExposure }) => {
    const protectedProcedure = trpc.procedure.use(authentication);
    return { me: protectedProcedure.query(getProfileExposure) };
  },
});
```

- Missing or invalid credentials answer `UNAUTHORIZED` before Flow admission, with `ActorAuthenticationError` as cause. Infrastructure failures stay server errors.
- Verification is shared within one HTTP request or WebSocket connection. A verification that could not finish, such as an unreachable key set, is retried by the next procedure.
- Public procedures keep `actor: undefined` and verify nothing.
- `trpcCookieAuthentication("session")` in place of `trpcAuthentication` lets a browser sign in with a cookie, such as one that a [REST route](../../knot/knot-rest/README.md#guards-and-authentication) set. A bearer header or a `connectionParams.token` wins over it. A page of another origin that sends a mutation, or opens a WebSocket, with the cookie gets `FORBIDDEN`, unless `HTTP_TRUSTED_ORIGINS` names it.
- HTTP and SSE use the bearer header, or that cookie. Only tRPC's WebSocket adapter reads `connectionParams.token`; an explicit header wins. URL credentials never authenticate an HTTP or SSE request.
- A WebSocket closes with code 1008 when its token ends, if the resolver tells it, as Auth0's does and `actorResolver()` can with `ctx.expiresAt(milliseconds)`. tRPC's client connects again and resumes its subscriptions, so give it `connectionParams` as a function that returns a fresh token. A query or mutation in flight at that moment fails as with any lost connection.
- An SSE subscription keeps the token of its request: tRPC's own `sse.maxDurationMs` limits how long before the client connects again.
- The middleware protects procedures and subscription admission, not the WebSocket handshake.
- [`@openknot-ts/auth0-authentication`](../middleware/auth0-authentication/README.md) builds the same middleware from Auth0 options.

Augment `ExecutionTypes` from `@openknot-ts/flow` with `readonly actor: AppActor` to type `ctx.actor` everywhere. `propagation` carries only the configured propagator's fields (`traceparent`/`tracestate` by default).

## Custom adapters

`TrpcContextInput` takes native request headers, `info.signal`, optional `info.connectionParams` and `info.url` (`null` from the WebSocket adapter, whose `res` is the socket), which the standalone Node, Fastify and WebSocket adapters supply.

```ts
import { fastifyTRPCPlugin } from "@trpc/server/adapters/fastify";

await server.register(fastifyTRPCPlugin, {
  prefix: "/trpc",
  trpcOptions: {
    router: app.resolve(router),
    createContext: app.resolve(trpcContextFactory),
    onError: app.resolve(trpcFailures),
  },
});
```

## Tests

`pnpm --filter @openknot-ts/trpc-context test` covers context isolation, cookies over HTTP and WebSocket, the WebSocket gate, verification retries, imports without a host and Fastify integration.
