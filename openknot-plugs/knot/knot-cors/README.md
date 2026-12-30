# @openknot-ts/knot-cors

The CORS policy, configuration and response headers that [`@openknot-ts/knot-http-node`](../knot-http-node/README.md) and [`@openknot-ts/knot-http-bun`](../knot-http-bun/README.md) share. Applications select `httpCors` from their host; this package is for a host of your own.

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

- `preflight` is true for an `OPTIONS` request with `Origin` and `Access-Control-Request-Method`: the host answers it with 204 and the headers.
- `vary` is appended to the response's own `Vary`; `headers` are set.
- A malformed origin, or credentials with `*`, fails startup.

## Tests

`pnpm --filter @openknot-ts/knot-cors test` covers the answers; the hosts' `cors.test.ts` cover configuration and the wire.
