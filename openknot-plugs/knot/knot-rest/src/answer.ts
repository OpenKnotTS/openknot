import { readBody } from "./body.ts";
import type { RestResponse } from "./response.ts";
import type { RestBodyOptions, RestRequest } from "./router.ts";
import { restBodyLimit, restFailure, restHeaders, restRouter, restUrl } from "./router.ts";
import type { UnattendedFailures } from "@openknot-ts/error-reporting";
import { unattendedFailures } from "@openknot-ts/error-reporting/wire";
import { unit } from "@openknot-ts/wire";
import type { Requirements } from "@openknot-ts/wire";
import type { IncomingMessage, ServerResponse } from "node:http";
import { Readable } from "node:stream";

/** A host's request as its adapter hands it over; the body stays unread unless the route takes one. */
export interface RestHostRequest extends Pick<RestRequest, "method" | "headers" | "signal"> {
  readonly url: URL;
  readonly body: AsyncIterable<Uint8Array> | null;
}

/**
 * A stream whose failure is reported, since the answer has begun and no longer tells it; a client that went away ends
 * it instead. Its reader lets go of the source at once, also while a chunk is awaited.
 */
function reported(
  stream: ReadableStream<Uint8Array>,
  failures: UnattendedFailures,
  signal: AbortSignal,
): ReadableStream<Uint8Array> {
  const reader = stream.getReader();
  return new ReadableStream<Uint8Array>(
    {
      async pull(controller) {
        try {
          const { done, value } = await reader.read();
          if (done) {
            controller.close();
          } else {
            controller.enqueue(value);
          }
        } catch (error) {
          if (!signal.aborted) {
            failures({ error, source: "openknot.rest" });
          }
          controller.error(error);
        }
      },
      cancel: (reason) => reader.cancel(reason),
    },
    { highWaterMark: 0 },
  );
}

/** Answers every request: the router's own failure, which no execution logged, is reported and answers 500. */
export function restAnswer<const R extends Requirements = {}>(options: RestBodyOptions<R> = {} as RestBodyOptions<R>) {
  return unit({
    requirements: { router: restRouter, limit: restBodyLimit(options), failures: unattendedFailures },
    factory:
      ({ router, limit, failures }) =>
      async ({ method, url, headers, body, signal }: RestHostRequest): Promise<RestResponse> => {
        const response = await router
          .handle({
            method,
            path: url.pathname,
            query: url.searchParams,
            headers,
            readBody: (route) => readBody(route, headers, body, limit),
            signal,
          })
          .catch((failure: unknown) => restFailure(failures, failure));
        return response.body instanceof ReadableStream
          ? { ...response, body: reported(response.body, failures, signal) }
          : response;
      },
  });
}

/** `RestResponse` with its content as Node's own stream, which the adapter destroys when it does not send it. */
export interface RestNodeResponse extends Omit<RestResponse, "body"> {
  readonly body?: string | Readable;
}

/** `restAnswer` for hosts over Node's own request and response; the adapter still writes the answer. */
export function restNodeAnswer<const R extends Requirements = {}>(
  options: RestBodyOptions<R> = {} as RestBodyOptions<R>,
) {
  return unit({
    requirements: { answer: restAnswer(options), failures: unattendedFailures },
    factory:
      ({ answer, failures }) =>
      async (request: IncomingMessage, response: ServerResponse): Promise<RestNodeResponse> => {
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
        const { body, ...result } = await answer({
          method: request.method ?? "GET",
          url,
          headers: restHeaders(request.headers),
          // An upload the route leaves halfway must not take the connection with it before the answer is written.
          body: request.iterator({ destroyOnReturn: false }),
          signal: client.signal,
        });
        // What is left of a body the route refused, or stopped reading, would be taken for the connection's next request.
        // HTTP/2 gives each request a stream of its own, and knows no such header.
        const unread = request.readableDidRead && !request.readableEnded;
        const headers =
          request.httpVersionMajor === 1 && (unread || result.status === 413 || result.status === 415)
            ? { ...result.headers, connection: "close" }
            : result.headers;
        const stream = body instanceof Blob ? reported(body.stream(), failures, client.signal) : body;
        return {
          ...result,
          ...(headers === undefined ? {} : { headers }),
          ...(stream === undefined ? {} : { body: typeof stream === "string" ? stream : Readable.fromWeb(stream) }),
        };
      },
  });
}
