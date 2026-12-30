import type { HttpHandler } from "@openknot-ts/knot-http-bun/handler";
import { httpHandler, requestUrl } from "@openknot-ts/knot-http-bun/handler";
import { restAnswer } from "@openknot-ts/knot-rest";
import type { RestBodyOptions } from "@openknot-ts/knot-rest";
import { providePlugs, unit } from "@openknot-ts/wire";
import type { Requirements } from "@openknot-ts/wire";

/** The Bun host's fallback fetch handler for the selected REST routes; native Bun routes still bypass it. */
export function bunRestHandler<const R extends Requirements = {}>(
  options: RestBodyOptions<R> = {} as RestBodyOptions<R>,
) {
  return unit({
    requirements: { answer: restAnswer(options) },
    factory:
      ({ answer }): HttpHandler =>
      async (request) => {
        const { status, headers, body } = await answer({
          method: request.method,
          url: requestUrl(request),
          headers: request.headers,
          body: request.body,
          // Bun aborts the request's signal when the client goes away, not when the server stops and drains.
          signal: request.signal,
        });
        return new Response(body ?? null, { status, ...(headers === undefined ? {} : { headers }) });
      },
  });
}
export const restBunHttpHandler = unit({
  provides: httpHandler,
  requirements: { handler: bunRestHandler() },
  factory: ({ handler }) => handler,
});

/** Opt-in REST protocol for the Bun host; the selected routes join through the router it requires. */
export const restBunHttp = providePlugs([restBunHttpHandler]);
