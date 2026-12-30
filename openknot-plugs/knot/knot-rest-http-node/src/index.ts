import { httpHandler } from "@openknot-ts/knot-http-node/handler";
import { restNodeAnswer } from "@openknot-ts/knot-rest";
import type { RestBodyOptions } from "@openknot-ts/knot-rest";
import { providePlugs, unit } from "@openknot-ts/wire";
import type { Requirements } from "@openknot-ts/wire";
import type { RequestListener } from "node:http";

/** The Node host's handler for the selected REST routes. */
export function nodeRestHandler<const R extends Requirements = {}>(
  options: RestBodyOptions<R> = {} as RestBodyOptions<R>,
) {
  return unit({
    requirements: { answer: restNodeAnswer(options) },
    factory:
      ({ answer }): RequestListener =>
      async (request, response) => {
        const { status, headers, body } = await answer(request, response);
        // A native middleware that does not wait for the route, such as a timeout, may have answered the request first.
        if (!response.headersSent) {
          response.writeHead(status, headers).end(body);
        }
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
