import type { HttpMiddleware } from "./handler.ts";
import { httpMiddleware, requestUrl } from "./handler.ts";
import { logger } from "@openknot-ts/logging/wire";
import { providePlugs, unit } from "@openknot-ts/wire";

/**
 * Writes one record for each request once its response is ready, before a streamed body is sent. The query is left out,
 * since it may carry secrets; `aborted` marks a client that went away. A request without a status was upgraded, or
 * `failed` and is answered by the host's error handler.
 */
export const accessLogMiddleware = unit({
  provides: httpMiddleware,
  requirements: { logger },
  factory:
    ({ logger }): HttpMiddleware =>
    async (request, _server, next) => {
      const started = performance.now();
      const { method, signal } = request;
      const path = requestUrl(request).pathname;
      const write = (outcome: string | number, attributes: { readonly status?: number; readonly failed?: true }) =>
        logger.info(`${method} ${path} ${outcome}`, {
          method,
          path,
          ...attributes,
          durationMs: Math.round((performance.now() - started) * 100) / 100,
          ...(signal.aborted ? { aborted: true } : {}),
        });

      try {
        const response = await next();
        if (response instanceof Response) {
          write(response.status, { status: response.status });
        } else {
          write("upgraded", {});
        }
        return response;
      } catch (error) {
        write("failed", { failed: true });
        throw error;
      }
    },
});

/** Opt-in access log: the middleware selected before it, such as the health probes, stays out of the log. */
export const httpAccessLog = providePlugs([accessLogMiddleware]);
