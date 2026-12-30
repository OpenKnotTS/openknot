import type { HttpMiddleware } from "./handler.ts";
import { httpMiddleware } from "./handler.ts";
import type { CorsOptions } from "@openknot-ts/knot-cors";
import { corsAnswer } from "@openknot-ts/knot-cors";
import type { Requirements } from "@openknot-ts/wire";
import { providePlugs, unit } from "@openknot-ts/wire";

/** Answers preflights and lets the policy's origins read the responses. A policy of its own replaces `httpCorsConfig`. */
export function bunCorsMiddleware<const R extends Requirements = {}>(options: CorsOptions<R> = {} as CorsOptions<R>) {
  return unit({
    provides: httpMiddleware,
    requirements: { answer: corsAnswer(options) },
    factory:
      ({ answer }): HttpMiddleware =>
      async (request, _server, next) => {
        const { preflight, vary, headers } = answer({
          method: request.method,
          header: (name) => request.headers.get(name),
        });
        const response = preflight ? new Response(null, { status: 204 }) : await next();
        if (response instanceof Response) {
          if (vary !== undefined) {
            response.headers.append("vary", vary);
          }
          for (const [name, value] of Object.entries(headers)) {
            response.headers.set(name, value);
          }
        }
        return response;
      },
  });
}
export const corsMiddleware = bunCorsMiddleware();

/** Opt-in CORS for browsers on other origins. */
export const httpCors = providePlugs([corsMiddleware]);
