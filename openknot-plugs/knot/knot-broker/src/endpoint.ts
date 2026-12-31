import type { Frame } from "./message.ts";
import { withSignal } from "./signal.ts";
import type { BrokerInstance } from "./store.ts";
import { createHash, timingSafeEqual } from "node:crypto";
import { once } from "node:events";
import type { IncomingMessage, ServerResponse } from "node:http";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { json } from "node:stream/consumers";

/** How long an instance has to take a frame before it counts as unreachable. */
const answerMs = 2_000;

const digest = (value: string) => createHash("sha256").update(value).digest();

export interface Endpoint {
  readonly port: number;
  close(signal: AbortSignal): Promise<void>;
}

/** The instance's own HTTP endpoint, apart from the application's public one: it takes frames that carry its token. */
export async function listen(options: {
  readonly host: string;
  readonly port: number;
  readonly token: string;
  readonly signal: AbortSignal;
  readonly receive: (frame: Frame) => Promise<void>;
  readonly onError: (error: unknown) => void;
}): Promise<Endpoint> {
  const { host, port, token, signal, receive, onError } = options;
  const expected = digest(`Bearer ${token}`);

  async function answer(request: IncomingMessage, response: ServerResponse): Promise<void> {
    if (request.method !== "POST" || !timingSafeEqual(digest(request.headers.authorization ?? ""), expected)) {
      response.writeHead(401, { connection: "close" }).end();
      return;
    }
    let frame: Frame;
    try {
      frame = (await json(request)) as Frame;
    } catch {
      // The sender went away or sent no frame; either way the failure is its own to handle.
      response.writeHead(400, { connection: "close" }).end();
      return;
    }
    try {
      await receive(frame);
      response.writeHead(204).end();
    } catch (error) {
      onError(error);
      response.writeHead(500).end();
    }
  }

  const server = createServer((request, response) => void answer(request, response));
  server.listen({ host, port });
  await once(server, "listening", { signal }).catch((error: unknown) => {
    server.close();
    throw error;
  });

  return {
    port: (server.address() as AddressInfo).port,
    async close(signal) {
      const force = () => server.closeAllConnections();
      signal.addEventListener("abort", force, { once: true });
      const closed = once(server, "close");
      server.close();
      if (signal.aborted) {
        force();
      }
      await closed;
      signal.removeEventListener("abort", force);
    },
  };
}

/** Hands a frame to another instance; resolves once that instance has processed it. */
export function post(to: BrokerInstance, frame: Frame, closing: AbortSignal): Promise<void> {
  return withSignal(closing, async (signal, abort) => {
    const limit = setTimeout(
      () => abort(new Error(`Broker instance at ${to.url} did not answer within ${answerMs} ms`)),
      answerMs,
    );
    try {
      const response = await fetch(to.url, {
        method: "POST",
        headers: { authorization: `Bearer ${to.token}`, "content-type": "application/json" },
        body: JSON.stringify(frame),
        redirect: "error",
        signal,
      });
      await response.body?.cancel();
      if (!response.ok) {
        throw new Error(`Broker instance at ${to.url} answered ${response.status}`);
      }
    } finally {
      clearTimeout(limit);
    }
  });
}
