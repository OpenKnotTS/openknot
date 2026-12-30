import type { HttpMiddleware } from "./handler.ts";
import { httpMiddleware } from "./handler.ts";
import type { Requirements, RequirementsOptions, Resolved, ResolvedReferences } from "@openknot-ts/wire";
import { config, providePlugs, unit } from "@openknot-ts/wire";
import { z } from "zod";

export interface CorsPolicy {
  /** The origins whose pages may read the responses, such as `https://app.example.com`; `*` is every origin. */
  readonly origins: "*" | readonly string[];
  /** Lets those pages send cookies and other credentials; it needs named origins. */
  readonly credentials?: boolean | undefined;
  /** The response headers a page may read beside the ones every page may. */
  readonly exposedHeaders?: readonly string[] | undefined;
  /** How long a browser keeps a preflight's answer. */
  readonly maxAgeSeconds?: number | undefined;
}

const list = z.string().transform((value) =>
  value
    .split(",")
    .map((entry) => entry.trim())
    .filter((entry) => entry !== ""),
);

/** Read only when `httpCors` is selected, which must then name its origins. */
export const httpCorsConfig = config({
  HTTP_CORS_ORIGINS: z.union([z.literal("*"), list.pipe(z.array(z.string()).min(1))]),
  HTTP_CORS_CREDENTIALS: z
    .enum(["true", "false"])
    .default("false")
    .transform((value) => value === "true"),
  HTTP_CORS_EXPOSED_HEADERS: list.optional(),
  HTTP_CORS_MAX_AGE_SECONDS: z.string().regex(/^\d+$/, "must be a non-negative integer").transform(Number).optional(),
});

export type CorsOptions<R extends Requirements = {}> = RequirementsOptions<R> & {
  readonly policy?: (dependencies: ResolvedReferences<R>) => CorsPolicy;
};

function cors({ origins, credentials = false, exposedHeaders = [], maxAgeSeconds }: CorsPolicy): HttpMiddleware {
  if (origins === "*" && credentials) {
    throw new TypeError("CORS with credentials needs named origins: browsers refuse them with '*'.");
  }
  // A browser sends scheme, host and port only, so any other form would never match.
  const malformed =
    origins === "*" ? undefined : origins.find((origin) => !/^[a-z][a-z\d+.-]*:\/\/[^/\sA-Z]+$/.test(origin));
  if (malformed !== undefined) {
    throw new TypeError(`The CORS origin '${malformed}' must look like https://app.example.com.`);
  }
  const named = origins === "*" ? undefined : new Set(origins);

  return (request, response, next) => {
    const { origin } = request.headers;
    const method = request.headers["access-control-request-method"];
    const preflight = request.method === "OPTIONS" && origin !== undefined && method !== undefined;
    const allowed = origin !== undefined && (named === undefined || named.has(origin));

    if (named !== undefined) {
      response.appendHeader("vary", "Origin");
    }
    if (allowed) {
      response.setHeader("access-control-allow-origin", named === undefined ? "*" : origin);
      if (credentials) {
        response.setHeader("access-control-allow-credentials", "true");
      }
    }

    if (!preflight) {
      if (allowed && exposedHeaders.length > 0) {
        response.setHeader("access-control-expose-headers", exposedHeaders.join(", "));
      }
      return next();
    }

    // The routes decide which methods and headers they take; a refused origin gets no permission, which the browser
    // enforces.
    if (allowed) {
      const headers = request.headers["access-control-request-headers"];
      response.setHeader("access-control-allow-methods", method);
      if (headers !== undefined) {
        response.setHeader("access-control-allow-headers", headers);
      }
      if (maxAgeSeconds !== undefined) {
        response.setHeader("access-control-max-age", maxAgeSeconds);
      }
    }
    response.appendHeader("vary", "Access-Control-Request-Method, Access-Control-Request-Headers");
    response.writeHead(204).end();
  };
}

/** Answers preflights and lets the policy's origins read the responses. A policy of its own replaces `httpCorsConfig`. */
export function nodeCorsMiddleware<const R extends Requirements = {}>(options: CorsOptions<R> = {} as CorsOptions<R>) {
  const { policy } = options;
  const requirements = {
    ...options.requirements,
    ...(policy === undefined ? { __settings: httpCorsConfig } : {}),
  } as R;
  return unit({
    provides: httpMiddleware,
    requirements,
    factory: (dependencies): HttpMiddleware => {
      if (policy !== undefined) {
        return cors(policy(dependencies));
      }
      const settings = (dependencies as { readonly __settings: Resolved<typeof httpCorsConfig> }).__settings;
      return cors({
        origins: settings.HTTP_CORS_ORIGINS,
        credentials: settings.HTTP_CORS_CREDENTIALS,
        exposedHeaders: settings.HTTP_CORS_EXPOSED_HEADERS,
        maxAgeSeconds: settings.HTTP_CORS_MAX_AGE_SECONDS,
      });
    },
  });
}
export const corsMiddleware = nodeCorsMiddleware();

/** Opt-in CORS for browsers on other origins. */
export const httpCors = providePlugs([corsMiddleware]);
