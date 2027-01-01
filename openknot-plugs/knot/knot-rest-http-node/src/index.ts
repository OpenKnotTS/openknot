import { httpHandler } from "@openknot-ts/knot-http-node/handler";
import { restNodeAnswer } from "@openknot-ts/knot-rest";
import type { RestBodyOptions } from "@openknot-ts/knot-rest";
import { providePlugs, unit } from "@openknot-ts/wire";
import type { Requirements } from "@openknot-ts/wire";
import type { RequestListener } from "node:http";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";

/** The Node host's handler for the selected REST routes. */
export function nodeRestHandler<const R extends Requirements = {}>(
  options: RestBodyOptions<R> = {} as RestBodyOptions<R>,
) {
  return unit({
    requirements: { answer: restNodeAnswer(options) },
    factory:
      ({ answer }): RequestListener =>
      async (request, response) => {
        const { status, headers, cookies = [], body } = await answer(request, response);
        const content = body instanceof Readable ? body : undefined;
        // A native middleware that does not wait for the route, such as a timeout, may have answered the request first.
        if (response.headersSent) {
          content?.destroy();
          return;
        }
        // Appended, so that the cookies a middleware set stay.
        response.appendHeader("set-cookie", cookies);
        response.writeHead(status, headers);
        if (content === undefined) {
          response.end(body);
          return;
        }
        // A source that failed is reported already, and a client that went away ends it; both close the connection.
        await pipeline(content, response).catch(() => undefined);
      },
  });
}
export const restNodeHttpHandler = unit({
  provides: httpHandler,
  requirements: { handler: nodeRestHandler() },
  factory: ({ handler }) => handler,
});

/** Opt-in REST protocol for the Node host; the selected routes join through the router it requires. */
export const restNodeHttp = providePlugs([restNodeHttpHandler]);
