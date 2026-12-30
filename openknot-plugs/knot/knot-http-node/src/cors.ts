import type { HttpMiddleware } from "./handler.ts";
import { httpMiddleware } from "./handler.ts";
import type { CorsOptions } from "@openknot-ts/knot-cors";
import { corsAnswer } from "@openknot-ts/knot-cors";
import type { Requirements } from "@openknot-ts/wire";
import { providePlugs, unit } from "@openknot-ts/wire";

/** Answers preflights and lets the policy's origins read the responses. A policy of its own replaces `httpCorsConfig`. */
export function nodeCorsMiddleware<const R extends Requirements = {}>(options: CorsOptions<R> = {} as CorsOptions<R>) {
  return unit({
    provides: httpMiddleware,
    requirements: { answer: corsAnswer(options) },
    factory:
      ({ answer }): HttpMiddleware =>
      (request, response, next) => {
        const { preflight, vary, headers } = answer({
          method: request.method,
          header: (name) => {
            const value = request.headers[name];
            return Array.isArray(value) ? value.join(", ") : value;
          },
        });
        if (vary !== undefined) {
          response.appendHeader("vary", vary);
        }
        response.setHeaders(new Map(Object.entries(headers)));
        if (!preflight) {
          return next();
        }
        response.writeHead(204).end();
      },
  });
}
export const corsMiddleware = nodeCorsMiddleware();

/** Opt-in CORS for browsers on other origins. */
export const httpCors = providePlugs([corsMiddleware]);
