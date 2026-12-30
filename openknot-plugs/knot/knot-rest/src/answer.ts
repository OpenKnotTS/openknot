import type { RestBodyOptions, RestRequest, RestResponse } from "./router.ts";
import { readJsonBody, restBodyLimit, restFailure, restHeaders, restRouter, restUrl } from "./router.ts";
import { unattendedFailures } from "@openknot-ts/error-reporting/wire";
import { unit } from "@openknot-ts/wire";
import type { Requirements } from "@openknot-ts/wire";
import type { IncomingMessage, ServerResponse } from "node:http";

/** A host's request as its adapter hands it over; the body stays unread unless the route takes one. */
export interface RestHostRequest extends Pick<RestRequest, "method" | "headers" | "signal"> {
  readonly url: URL;
  readonly body: AsyncIterable<Uint8Array> | null;
}

/** Answers every request: the router's own failure, which no execution logged, is reported and answers 500. */
export function restAnswer<const R extends Requirements = {}>(options: RestBodyOptions<R> = {} as RestBodyOptions<R>) {
  return unit({
    requirements: { router: restRouter, limit: restBodyLimit(options), failures: unattendedFailures },
    factory:
      ({ router, limit, failures }) =>
      ({ method, url, headers, body, signal }: RestHostRequest): Promise<RestResponse> =>
        router
          .handle({
            method,
            path: url.pathname,
            query: url.searchParams,
            headers,
            readBody: () => readJsonBody(headers, body, limit),
            signal,
          })
          .catch((failure: unknown) => restFailure(failures, failure)),
  });
}

/** `restAnswer` for hosts over Node's own request and response; the adapter still writes the answer. */
export function restNodeAnswer<const R extends Requirements = {}>(
  options: RestBodyOptions<R> = {} as RestBodyOptions<R>,
) {
  return unit({
    requirements: { answer: restAnswer(options) },
    factory:
      ({ answer }) =>
      async (request: IncomingMessage, response: ServerResponse): Promise<RestResponse> => {
        let url: URL;
        try {
          url = restUrl(request.url ?? "/");
        } catch {
          return { status: 400 };
        }
        // The signal follows the client only; a stopping host still answers what it admitted.
        const client = new AbortController();
        response.once("close", () => {
          if (!response.writableFinished) {
            client.abort();
          }
        });
        const result = await answer({
          method: request.method ?? "GET",
          url,
          headers: restHeaders(request.headers),
          body: request,
          signal: client.signal,
        });
        // A body the route did not read stays unread, so the connection cannot carry another request.
        return result.status === 413 || result.status === 415
          ? { ...result, headers: { ...result.headers, connection: "close" } }
          : result;
      },
  });
}
