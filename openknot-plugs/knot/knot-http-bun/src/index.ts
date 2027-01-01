import type { HttpHandler, HttpMiddleware } from "./handler.ts";
import { httpHandler, httpMiddleware } from "./handler.ts";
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
import type { Serve, Server, ServerWebSocket, WebSocketHandler } from "bun";
import { addAbortListener } from "node:events";
import { z } from "zod";

export { accessLogMiddleware, httpAccessLog } from "./access-log.ts";
export { bunCorsMiddleware, corsMiddleware, httpCors } from "./cors.ts";
export { httpCorsConfig } from "@openknot-ts/knot-cors";
export type { CorsOptions, CorsPolicy } from "@openknot-ts/knot-cors";
export { httpHandler, httpMiddleware, requestUrl } from "./handler.ts";
export type { HttpHandler, HttpMiddleware } from "./handler.ts";

function integer(maximum = Number.MAX_SAFE_INTEGER) {
  const error = `must be an integer from 0 to ${maximum}`;
  return z
    .string()
    .regex(/^\d+$/, error)
    .transform(Number)
    .pipe(z.int({ error }).min(0, { error }).max(maximum, { error }));
}

/** Explicit environment values override native options; unset tuning keeps the host's defaults. */
export const httpConfig = config({
  PORT: integer(65_535).optional(),
  HTTP_HOST: z.string().regex(/\S/, "must not be empty").optional(),
  HTTP_IDLE_TIMEOUT_SECONDS: integer(255).optional(),
  HTTP_MAX_REQUEST_BODY_SIZE: integer().optional(),
});

export interface HttpServer<Data = undefined> {
  /** The native server, for its native events, tuning and WebSocket publishing. */
  readonly native: Server<Data>;
  /** The native bound URL, including the chosen port when port=0; available while listening. */
  readonly url: string;
  readonly listening: boolean;
}

// Each branch retains Bun's TCP/Unix and WebSocket/route option constraints.
type WithoutFetch<O> = O extends unknown ? Omit<O, "fetch"> & { readonly fetch?: never } : never;
export type BunHttpOptions<Data = undefined, Route extends string = string> = WithoutFetch<Serve.Options<Data, Route>>;

type HandlerReference = Provider<HttpHandler<any>, never, "unit">;
type HandlerData<H extends HandlerReference> = Resolved<H> extends HttpHandler<infer Data> ? Data : never;

export type BunHttpServerReferences<H extends HandlerReference = Provider<HttpHandler, never, "unit">> = {
  readonly handler: H;
};

type ServerRequirements<H extends HandlerReference, R extends Requirements, Default extends boolean> = R &
  BunHttpServerReferences<H> & {
    readonly middleware: typeof httpMiddleware;
    readonly __failures: typeof unattendedFailures;
    readonly __logger: typeof logger;
  } & (Default extends true ? { readonly __httpConfig: typeof httpConfig } : {});

export type BunHttpServer<
  H extends HandlerReference = Provider<HttpHandler, never, "unit">,
  R extends Requirements = {},
  Default extends boolean = true,
> = Provider<
  ManagedResource<HttpServer<HandlerData<H>>>,
  ResolvedReferences<ServerRequirements<H, R, Default>>,
  "resource",
  ServerRequirements<H, R, Default>
>;

/**
 * A callback that fails is reported and costs only its own message. Bun hands its native `error` what a callback throws,
 * and leaves what an async one rejects with to end the process.
 */
function reportedWebSocket<Data>(
  native: WebSocketHandler<Data>,
  report: (error: unknown) => void,
): WebSocketHandler<Data> {
  const error = (error: Error, socket: ServerWebSocket<Data>) => {
    report(error);
    return native.error?.(error, socket);
  };
  type Callback = (this: unknown, socket: ServerWebSocket<Data>, ...values: unknown[]) => void | Promise<void>;
  const reported = (callback: Callback): Callback =>
    function (socket, ...values) {
      const result = callback.call(this, socket, ...values);
      return result instanceof Promise ? result.catch((reason) => error(reason, socket)) : result;
    };
  const callbacks = Object.fromEntries(
    Object.entries(native).map(([name, option]) => [
      name,
      typeof option === "function" ? reported(option as Callback) : option,
    ]),
  ) as unknown as WebSocketHandler<Data>;
  return { ...callbacks, error };
}

function trackedWebSocket<Data>(
  handler: WebSocketHandler<Data>,
  sockets: Set<ServerWebSocket<Data>>,
): WebSocketHandler<Data> {
  return {
    ...handler,
    open(socket) {
      sockets.add(socket);
      return handler.open?.call(this, socket);
    },
    close(socket, code, reason) {
      sockets.delete(socket);
      return handler.close?.call(this, socket, code, reason);
    },
  };
}

/** Bun puts the `Host` header before the target in `request.url`, so one that is no authority would change the path. */
function namesAuthority(host: string | null): boolean {
  return host === null || host === "" || (!/[/?#\\@\s]/.test(host) && URL.canParse(`http://${host}`));
}

async function listenBunHttpServer<Data, Route extends string>(
  handler: HttpHandler<Data>,
  settings: Resolved<typeof httpConfig> | undefined,
  options: BunHttpOptions<Data, Route>,
  middleware: readonly HttpMiddleware[],
  failures: UnattendedFailures,
  logger: Logger,
  { signal }: CancellationOptions,
): Promise<ResourceHandle<HttpServer<Data>>> {
  if (options.unix !== undefined && (settings?.PORT !== undefined || settings?.HTTP_HOST !== undefined)) {
    throw new TypeError("A Unix HTTP server cannot also configure PORT or HTTP_HOST.");
  }

  const dispatch = middleware.reduceRight<HttpHandler<Data>>(
    (next, current) =>
      function (request, server) {
        return current.call(server, request, server, () => next.call(server, request, server));
      },
    handler,
  );

  signal.throwIfAborted();

  let listening = true;
  let stopping = false;

  const report = (error: unknown) => failures({ error, source: "openknot.http" });

  // A WebSocket never ends by itself: the host tracks the open ones to close them as it stops.
  const sockets = new Set<ServerWebSocket<Data>>();
  const nativeWebSocket = (options as { readonly websocket?: WebSocketHandler<Data> }).websocket;
  const websocket =
    nativeWebSocket === undefined ? undefined : trackedWebSocket(reportedWebSocket(nativeWebSocket, report), sockets);

  // Bun counts the time that a handler works as idle, and gives it 10 seconds. This is the longest that it takes.
  const idleTimeout = settings?.HTTP_IDLE_TIMEOUT_SECONDS ?? options.idleTimeout ?? 255;

  const native = Bun.serve<Data, Route>({
    development: false,
    ...options,
    idleTimeout,
    ...(settings !== undefined && options.unix === undefined
      ? {
          port: settings.PORT ?? options.port ?? 3000,
          hostname: settings.HTTP_HOST ?? options.hostname ?? "127.0.0.1",
        }
      : {}),
    ...(settings?.HTTP_MAX_REQUEST_BODY_SIZE === undefined
      ? {}
      : { maxRequestBodySize: settings.HTTP_MAX_REQUEST_BODY_SIZE }),
    ...(websocket === undefined ? {} : { websocket }),
    // Bun hands it every failure of the fallback fetch and of the native routes; a native error handler answers instead.
    error(error) {
      report(error);
      return options.error === undefined
        ? new Response("Internal Server Error", { status: 500 })
        : options.error.call(this, error);
    },
    async fetch(request, server) {
      if (stopping) {
        return new Response("Service Unavailable", { status: 503 });
      }
      if (!namesAuthority(request.headers.get("host"))) {
        return new Response("Bad Request", { status: 400 });
      }

      let response: Response | void | undefined;
      try {
        response = await dispatch.call(server, request, server);
        return response;
      } finally {
        // A handler that works for longer stops the timeout with `server.timeout(request, 0)`. Bun would leave it so for
        // the connection's next wait; only an answer that closes its connection has no such wait.
        if (response?.headers.get("connection") !== "close") {
          server.timeout(request, idleTimeout);
        }
      }
    },
    // fetch is supplied by DI independently of the native WebSocket/route option union.
  } as Serve.Options<Data, Route>);

  logger.info(`HTTP server listening on ${native.url.href}`);

  return {
    value: Object.freeze({
      native,
      get url() {
        if (!listening) {
          throw new Error("The server is stopped.");
        }

        return native.url.href;
      },
      get listening() {
        return listening;
      },
    }),
    async release({ signal }) {
      stopping = true;
      listening = false;
      // Native stop closes intake and idle sockets and drains in-flight responses; it waits for open WebSockets, which
      // close with 1001 (going away) so that their clients reconnect elsewhere.
      const stopped = native.stop();
      // Past the application's limit an admitted request, such as an upload that stalled, is not waited for.
      addAbortListener(signal, () => void native.stop(true));
      for (const socket of sockets) {
        socket.close(1001, "Server shutting down");
      }
      await stopped;
    },
  };
}

export function bunHttpServer<
  const H extends HandlerReference,
  const R extends Requirements = {},
  Route extends string = never,
>(
  declaration: BunHttpServerReferences<H> &
    RequirementsOptions<R> & {
      readonly options: (dependencies: ResolvedReferences<R>) => BunHttpOptions<NoInfer<HandlerData<H>>, Route>;
    },
): BunHttpServer<H, R, false>;

export function bunHttpServer<
  const H extends HandlerReference,
  const R extends Requirements = {},
  Route extends string = never,
>(
  declaration: BunHttpServerReferences<H> &
    RequirementsOptions<R> & {
      readonly options?: BunHttpOptions<NoInfer<HandlerData<H>>, Route>;
    },
): BunHttpServer<H, R>;

/**
 * Native options are snapshotted and retain default environment tuning. An options callback selects only its own
 * configuration requirements, without implicitly loading the default environment config.
 */
export function bunHttpServer<
  const H extends HandlerReference,
  const R extends Requirements = {},
  Route extends string = never,
>({
  handler,
  requirements: declared,
  options = {},
}: BunHttpServerReferences<H> &
  RequirementsOptions<R> & {
    readonly options?:
      | BunHttpOptions<NoInfer<HandlerData<H>>, Route>
      | ((dependencies: ResolvedReferences<R>) => BunHttpOptions<NoInfer<HandlerData<H>>, Route>);
  }): BunHttpServer<H, R, boolean> {
  const nativeOptions = typeof options === "function" ? options : { ...options };
  const requirements = {
    ...(typeof options === "function" ? {} : { __httpConfig: httpConfig }),
    ...declared,
    handler,
    middleware: httpMiddleware,
    __failures: unattendedFailures,
    __logger: logger,
  } as ServerRequirements<H, R, boolean>;
  return resource({
    requirements,
    initialize: (dependencies, acquisition) => {
      const values = dependencies as ResolvedReferences<R> & {
        readonly handler: HttpHandler<HandlerData<H>>;
        readonly middleware: readonly HttpMiddleware[];
        readonly __failures: UnattendedFailures;
        readonly __logger: Logger;
        readonly __httpConfig: Resolved<typeof httpConfig>;
      };
      const settings = typeof nativeOptions === "function" ? undefined : values.__httpConfig;
      const selected = typeof nativeOptions === "function" ? nativeOptions(values) : nativeOptions;
      return listenBunHttpServer(
        values.handler,
        settings,
        selected,
        values.middleware,
        values.__failures,
        values.__logger,
        acquisition,
      );
    },
  });
}

export const httpServer = bunHttpServer({ handler: httpHandler });
export const http = providePlugs([httpServer]);
