import type { HttpMiddleware } from "./handler.ts";
import { httpMiddleware } from "./handler.ts";
import { pathname } from "./pathname.ts";
import { logger } from "@openknot-ts/logging/wire";
import { providePlugs, unit } from "@openknot-ts/wire";

/**
 * Writes one record for each request once its response is closed. The query is left out, since it may carry secrets;
 * `aborted` marks a response the client did not wait for.
 */
export const accessLogMiddleware = unit({
  provides: httpMiddleware,
  requirements: { logger },
  factory:
    ({ logger }): HttpMiddleware =>
    (request, response, next) => {
      const started = performance.now();
      const method = request.method ?? "";
      const path = pathname(request);

      response.once("close", () => {
        logger.info(`${method} ${path} ${response.statusCode}`, {
          method,
          path,
          status: response.statusCode,
          durationMs: Math.round((performance.now() - started) * 100) / 100,
          ...(response.writableFinished ? {} : { aborted: true }),
        });
      });

      return next();
    },
});

/** Opt-in access log: the middleware selected before it, such as the health probes, stays out of the log. */
export const httpAccessLog = providePlugs([accessLogMiddleware]);
