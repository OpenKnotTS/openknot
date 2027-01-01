# @openknot-ts/knot-cors

What the HTTP hosts and protocols share about browsers: the CORS policy of [`@openknot-ts/knot-http-node`](../knot-http-node/README.md) and [`@openknot-ts/knot-http-bun`](../knot-http-bun/README.md), and the trusted origins and cookies of [`@openknot-ts/knot-rest`](../knot-rest/README.md) and [`@openknot-ts/trpc-context`](../../trpc/trpc-context/README.md). Applications select `httpCors` from their host; this package is for a host or protocol of your own.

## Usage

```ts
import { corsAnswer } from "@openknot-ts/knot-cors";
import { unit } from "@openknot-ts/wire";

export const cors = unit({
  requirements: { answer: corsAnswer() },
  factory:
    ({ answer }) =>
    (request: Request) =>
      answer({ method: request.method, header: (name) => request.headers.get(name) }),
});
```

| Export | Description |
| --- | --- |
| `corsAnswer({ requirements?, policy? })` | Unit that answers `{ preflight, vary, headers }` for a request. Without `policy` it reads `httpCorsConfig`. |
| `CorsPolicy` | `{ origins, credentials?, exposedHeaders?, maxAgeSeconds? }`. |
| `httpCorsConfig` | The environment configuration, described in the hosts' READMEs. |
| `httpOriginConfig` | `HTTP_TRUSTED_ORIGINS`: the other origins whose pages may write, comma-separated, such as `https://app.example.com`; none by default. |
| `isForged({ method, header }, trusted)` | Whether a page of an origin that is neither the application's own nor trusted made a browser send this write. |
| `parseCookies(header)`, `isToken(name)` | A `Cookie` header's cookies by name, and whether HTTP takes a name. |
| `headerOf(headers)` | The `header` lookup over a Node-style header record, HTTP/2's included. |

CORS says whose pages may read the answers, `HTTP_TRUSTED_ORIGINS` whose may write. A front end on an origin of its own needs both.

- `preflight` is true for an `OPTIONS` request with `Origin` and `Access-Control-Request-Method`: the host answers it with 204 and the headers.
- `vary` is appended to the response's own `Vary`; `headers` are set.
- A malformed origin, or credentials with `*`, fails startup.

## Tests

`pnpm --filter @openknot-ts/knot-cors test` covers the answers, trusted origins and cookies; the hosts' `cors.test.ts` cover configuration and the wire.
