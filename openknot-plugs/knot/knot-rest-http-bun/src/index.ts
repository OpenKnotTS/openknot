import type { HttpHandler } from "@openknot-ts/knot-http-bun/handler";
import { httpHandler, requestUrl } from "@openknot-ts/knot-http-bun/handler";
import { restAnswer, RestBodyError } from "@openknot-ts/knot-rest";
import type { RestBodyOptions } from "@openknot-ts/knot-rest";
import { providePlugs, unit } from "@openknot-ts/wire";
import type { Requirements } from "@openknot-ts/wire";

/** The body as it arrives. The host's idle timeout ends one that stalls, and not the work that follows it. */
async function* bodyOf(
  body: ReadableStream<Uint8Array>,
  { signal }: Request,
  read: () => void,
): AsyncGenerator<Uint8Array, void> {
  try {
    yield* body;
  } catch (cause) {
    // While the client is there, only the host's own limit, `HTTP_MAX_REQUEST_BODY_SIZE`, ends a body.
    throw signal.aborted ? cause : RestBodyError(413, "The body is above the host's limit.");
  } finally {
    read();
  }
}

/** The Bun host's fallback fetch handler for the selected REST routes; native Bun routes still bypass it. */
export function bunRestHandler<const R extends Requirements = {}>(
  options: RestBodyOptions<R> = {} as RestBodyOptions<R>,
) {
  return unit({
    requirements: { answer: restAnswer(options) },
    factory:
      ({ answer }): HttpHandler =>
      async (request, server) => {
        const untimed = () => server.timeout(request, 0);
        if (request.body === null) {
          untimed();
        }
        const {
          status,
          headers: fields,
          cookies = [],
          body,
        } = await answer({
          method: request.method,
          url: requestUrl(request),
          headers: request.headers,
          body: request.body === null ? null : bodyOf(request.body, request, untimed),
          // Bun aborts the request's signal when the client goes away, not when the server stops and drains.
          signal: request.signal,
        });
        const headers = new Headers(fields);
        for (const cookie of cookies) {
          headers.append("set-cookie", cookie);
        }
        if (body instanceof ReadableStream) {
          // A stream may pause for as long as it likes, so the host leaves its connection untimed, which then ends with it.
          untimed();
          headers.set("connection", "close");
        }
        return new Response(body ?? null, { status, headers });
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
