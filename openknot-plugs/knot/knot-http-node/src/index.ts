import type { HttpMiddleware, HttpUpgrade } from "./handler.ts";
import { httpHandler, httpMiddleware, httpUpgrade } from "./handler.ts";
import { pathname } from "./pathname.ts";
import type { UnattendedFailures } from "@openknot-ts/error-reporting";
import { unattendedFailures } from "@openknot-ts/error-reporting/wire";
import type { Logger } from "@openknot-ts/logging";
import { logger } from "@openknot-ts/logging/wire";
import type {
  CancellationOptions,
  ManagedResource,
  Provider,
  Requirements,
  RequirementsOptions,
  Resolved,
  ResolvedReferences,
  ResourceHandle,
} from "@openknot-ts/wire";
import { config, providePlugs, resource } from "@openknot-ts/wire";
import { addAbortListener, captureRejectionSymbol, once } from "node:events";
import type { IncomingMessage, RequestListener, Server, ServerOptions, ServerResponse } from "node:http";
import { createServer } from "node:http";
import { createServer as createSecureServer } from "node:https";
import type { ListenOptions } from "node:net";
import type { Duplex } from "node:stream";
import type { TlsOptions } from "node:tls";
import { z } from "zod";

export { accessLogMiddleware, httpAccessLog } from "./access-log.ts";
export { corsMiddleware, httpCors, nodeCorsMiddleware } from "./cors.ts";
export { httpCorsConfig } from "@openknot-ts/knot-cors";
export type { CorsOptions, CorsPolicy } from "@openknot-ts/knot-cors";
export { httpHandler, httpMiddleware, httpUpgrade } from "./handler.ts";
export type { HttpMiddleware, HttpUpgrade } from "./handler.ts";

function integer(maximum = Number.MAX_SAFE_INTEGER) {
  const error = `must be an integer from 0 to ${maximum}`;
  return z
    .string()
    .regex(/^\d+$/, error)
    .transform(Number)
    .pipe(z.int({ error }).min(0, { error }).max(maximum, { error }));
}

const optionalInteger = integer().optional();

/** Unset tuning variables preserve the supplied native options, then Node's defaults. */
export const httpConfig = config({
  PORT: integer(65_535).default(3000),
  HTTP_HOST: z.string().regex(/\S/, "must not be empty").default("127.0.0.1"),
  HTTP_REQUEST_TIMEOUT_MS: optionalInteger,
  HTTP_HEADERS_TIMEOUT_MS: optionalInteger,
  HTTP_KEEP_ALIVE_TIMEOUT_MS: optionalInteger,
  HTTP_KEEP_ALIVE_TIMEOUT_BUFFER_MS: optionalInteger,
  HTTP_SOCKET_TIMEOUT_MS: optionalInteger,
  HTTP_MAX_HEADER_SIZE: optionalInteger,
  HTTP_MAX_HEADERS_COUNT: optionalInteger,
  HTTP_MAX_REQUESTS_PER_SOCKET: optionalInteger,
});

export interface HttpServer {
  /** The unwrapped Node server, an `https.Server` with `tls`, for native events, tuning and WebSocket adapters. */
  readonly native: Server;
  /** The bound address, with the actual port when PORT=0. Available only while listening. */
  readonly url: string;
  readonly listening: boolean;
}

export type NodeHttpServerReferences<
  H extends Provider<RequestListener, never, "unit"> = Provider<RequestListener, never, "unit">,
> = {
  readonly handler: H;
};

type Listen<R extends Requirements> = (dependencies: ResolvedReferences<R>) => ListenOptions;

type ServerRequirements<
  H extends Provider<RequestListener, never, "unit">,
  R extends Requirements,
  Default extends boolean,
> = R & {
  readonly handler: H;
  readonly middleware: typeof httpMiddleware;
  readonly __upgrades: typeof httpUpgrade;
  readonly __failures: typeof unattendedFailures;
  readonly __logger: typeof logger;
} & (Default extends true ? { readonly __httpConfig: typeof httpConfig } : {});

export type NodeHttpServer<
  H extends Provider<RequestListener, never, "unit"> = Provider<RequestListener, never, "unit">,
  R extends Requirements = {},
  Default extends boolean = true,
> = Provider<
  ManagedResource<HttpServer>,
  ResolvedReferences<ServerRequirements<H, R, Default>>,
  "resource",
  ServerRequirements<H, R, Default>
>;

/** The upgrade that takes each path; two that name the same one could not both be reached. */
function upgradeRoutes(upgrades: readonly HttpUpgrade[]): ReadonlyMap<string, HttpUpgrade> {
  const routes = new Map<string, HttpUpgrade>();
  for (const upgrade of upgrades) {
    if (!upgrade.path.startsWith("/")) {
      throw new TypeError(`The HTTP upgrade path '${upgrade.path}' must start with /.`);
    }
    if (routes.has(upgrade.path)) {
      throw new Error(`Two HTTP upgrades take the path '${upgrade.path}'.`);
    }
    routes.set(upgrade.path, upgrade);
  }
  return routes;
}

async function listenNodeHttpServer(
  handler: RequestListener,
  settings: Resolved<typeof httpConfig> | undefined,
  options: ServerOptions,
  tls: TlsOptions | undefined,
  address: ListenOptions,
  middleware: readonly HttpMiddleware[],
  upgrades: readonly HttpUpgrade[],
  failures: UnattendedFailures,
  logger: Logger,
  { signal }: CancellationOptions,
): Promise<ResourceHandle<HttpServer>> {
  const routes = upgradeRoutes(upgrades);
  let stopping = false;
  const pending = new Set<ServerResponse>();
  const connections = new Set<Duplex>();
  const report = (error: unknown) => failures({ error, source: "openknot.http" });

  // Each stage answers for its own failure, so one that calls next() without returning it, as Connect middleware does,
  // loses none.
  const run = (index: number, request: IncomingMessage, response: ServerResponse): unknown => {
    // Answers as Node's own rejection capture does, which an application would otherwise have to enable process-wide.
    const failed = (error: unknown) => {
      report(error);
      server[captureRejectionSymbol]?.(error as Error, "request", request, response);
    };
    const next = (error?: unknown) =>
      error === undefined || error === null ? run(index + 1, request, response) : failed(error);
    const current = middleware[index];

    try {
      const result: unknown =
        current === undefined ? handler.call(server, request, response) : current.call(server, request, response, next);
      return Promise.resolve(result).catch(failed);
    } catch (error) {
      return failed(error);
    }
  };

  const selected: ServerOptions = {
    ...options,
    requestTimeout: settings?.HTTP_REQUEST_TIMEOUT_MS ?? options.requestTimeout,
    headersTimeout: settings?.HTTP_HEADERS_TIMEOUT_MS ?? options.headersTimeout,
    keepAliveTimeout: settings?.HTTP_KEEP_ALIVE_TIMEOUT_MS ?? options.keepAliveTimeout,
    keepAliveTimeoutBuffer: settings?.HTTP_KEEP_ALIVE_TIMEOUT_BUFFER_MS ?? options.keepAliveTimeoutBuffer,
    maxHeaderSize: settings?.HTTP_MAX_HEADER_SIZE ?? options.maxHeaderSize,
    ...(routes.size === 0
      ? {}
      : {
          // What no upgrade takes, and what arrives during draining, is answered as an ordinary request.
          shouldUpgradeCallback: (request) =>
            !stopping && routes.has(pathname(request)) && (options.shouldUpgradeCallback?.(request) ?? true),
        }),
  };

  const listener: RequestListener = (request, response) => {
    // A new request on an existing connection must not enter the application during draining.
    if (stopping) {
      response.writeHead(503, { connection: "close" }).end();
      return;
    }
    pending.add(response);
    response.once("close", () => pending.delete(response));
    void run(0, request, response);
  };

  const server: Server =
    tls === undefined ? createServer(selected, listener) : createSecureServer({ ...selected, ...tls }, listener);

  server.on("connection", (socket: Duplex) => {
    connections.add(socket);
    socket.once("close", () => connections.delete(socket));
  });

  if (routes.size > 0) {
    server.on("upgrade", async (request: IncomingMessage, socket: Duplex, head: Buffer) => {
      // A client that goes away before the protocol listens for errors must not end the process.
      socket.on("error", () => socket.destroy());
      try {
        await routes.get(pathname(request))?.upgrade(request, socket, head);
      } catch (error) {
        report(error);
        socket.destroy();
      }
    });
  }

  if (settings?.HTTP_SOCKET_TIMEOUT_MS !== undefined) {
    server.setTimeout(settings.HTTP_SOCKET_TIMEOUT_MS);
  }

  if (settings?.HTTP_MAX_HEADERS_COUNT !== undefined) {
    server.maxHeadersCount = settings.HTTP_MAX_HEADERS_COUNT;
  }

  if (settings?.HTTP_MAX_REQUESTS_PER_SOCKET !== undefined) {
    server.maxRequestsPerSocket = settings.HTTP_MAX_REQUESTS_PER_SOCKET;
  }

  const value: HttpServer = Object.freeze({
    native: server,
    get url(): string {
      const address = server.address();
      if (address === null) {
        throw new Error("The server is stopped.");
      }
      if (typeof address === "string") {
        return address;
      }
      const host = address.family === "IPv6" ? `[${address.address}]` : address.address;
      return `${tls === undefined ? "http" : "https"}://${host}:${address.port}`;
    },
    get listening(): boolean {
      return server.listening;
    },
  });

  const listening = new AbortController();
  const cancel = () => listening.abort(signal.reason);
  const combined =
    address.signal === undefined ? listening.signal : AbortSignal.any([listening.signal, address.signal]);

  signal.addEventListener("abort", cancel, { once: true });

  try {
    signal.throwIfAborted();
    server.listen({ ...address, signal: combined });
    await once(server, "listening", { signal: combined });
  } catch (error) {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    throw combined.aborted ? combined.reason : error;
  } finally {
    // Startup cancellation must not close a running host outside its graceful shutdown phase.
    signal.removeEventListener("abort", cancel);
  }

  logger.info(`HTTP server listening on ${value.url}`);

  return {
    value,
    async release({ signal }): Promise<void> {
      stopping = true;
      for (const response of pending) {
        response.shouldKeepAlive = false;
        if (!response.headersSent) {
          response.setHeader("connection", "close");
        }
      }
      // Native listen signals can already have closed the server; close() still emits its close event.
      const closed = once(server, "close");
      server.close();
      const closeConnections = () => {
        for (const connection of connections) {
          connection.destroy();
        }
      };
      // Past the application's limit an admitted request, such as an upload that stalled, is not waited for.
      addAbortListener(signal, closeConnections);
      // Admitted responses and upgraded connections finish first. Any other connection, such as one still sending its
      // headers or its TLS handshake, has nothing to drain.
      await Promise.all([
        ...[...pending].map((response) => once(response, "close")),
        ...upgrades.map(async (upgrade) => {
          try {
            await upgrade.close();
          } catch (error) {
            report(error);
          }
        }),
      ]);
      closeConnections();
      await closed;
    },
  };
}

/**
 * A native host: it listens once acquired, and release stops intake and drains admitted requests. Native
 * constructor options remain available. Omitting listen selects the default environment config; an explicit listen
 * uses only the declared requirements. Selected native middleware runs before the application's handler. `tls` serves
 * HTTPS.
 */
type HostOptions<
  H extends Provider<RequestListener, never, "unit">,
  R extends Requirements,
> = NodeHttpServerReferences<H> &
  RequirementsOptions<R> & {
    readonly options?: ServerOptions | ((dependencies: ResolvedReferences<R>) => ServerOptions);
    readonly tls?: TlsOptions | ((dependencies: ResolvedReferences<R>) => TlsOptions);
  };

export function nodeHttpServer<
  const H extends Provider<RequestListener, never, "unit">,
  const R extends Requirements = {},
>(declaration: HostOptions<H, R> & { readonly listen: Listen<R> }): NodeHttpServer<H, R, false>;

export function nodeHttpServer<
  const H extends Provider<RequestListener, never, "unit">,
  const R extends Requirements = {},
>(declaration: HostOptions<H, R> & { readonly listen?: never }): NodeHttpServer<H, R>;

export function nodeHttpServer<
  const H extends Provider<RequestListener, never, "unit">,
  const R extends Requirements = {},
>({
  handler,
  requirements: declared,
  listen,
  options = {},
  tls,
}: HostOptions<H, R> & {
  readonly listen?: Listen<R>;
}): NodeHttpServer<H, R, boolean> {
  const nativeOptions = typeof options === "function" ? options : { ...options };
  const nativeTls = typeof tls === "object" ? { ...tls } : tls;
  const requirements = {
    ...(listen === undefined ? { __httpConfig: httpConfig } : {}),
    ...declared,
    handler,
    middleware: httpMiddleware,
    __upgrades: httpUpgrade,
    __failures: unattendedFailures,
    __logger: logger,
  } as ServerRequirements<H, R, boolean>;
  return resource({
    requirements,
    initialize: (dependencies, acquisition) => {
      const values = dependencies as ResolvedReferences<R> & {
        readonly handler: RequestListener;
        readonly middleware: readonly HttpMiddleware[];
        readonly __upgrades: readonly HttpUpgrade[];
        readonly __httpConfig: Resolved<typeof httpConfig>;
        readonly __failures: UnattendedFailures;
        readonly __logger: Logger;
      };
      const settings = listen === undefined ? values.__httpConfig : undefined;
      const address =
        listen === undefined ? { port: values.__httpConfig.PORT, host: values.__httpConfig.HTTP_HOST } : listen(values);
      const selectedOptions = typeof nativeOptions === "function" ? nativeOptions(values) : nativeOptions;
      return listenNodeHttpServer(
        values.handler,
        settings,
        selectedOptions,
        typeof nativeTls === "function" ? nativeTls(values) : nativeTls,
        address,
        values.middleware,
        values.__upgrades,
        values.__failures,
        values.__logger,
        acquisition,
      );
    },
  });
}

/** Ready-made host; its handler is selected by the application's ordinary DI bindings. */
export const httpServer = nodeHttpServer({ handler: httpHandler });
export const http = providePlugs([httpServer]);
