import type { Requirements, RequirementsOptions, Resolved, ResolvedReferences } from "@openknot-ts/wire";
import { config, unit } from "@openknot-ts/wire";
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

/** A host's request: its method and a lookup of its headers. */
export interface CorsRequest {
  readonly method: string | undefined;
  header(name: string): string | null | undefined;
}

/** What a response carries. A preflight is answered with it alone; `vary` joins what the response varies on already. */
export interface CorsAnswer {
  readonly preflight: boolean;
  readonly vary: string | undefined;
  readonly headers: Readonly<Record<string, string>>;
}

function cors({ origins, credentials = false, exposedHeaders = [], maxAgeSeconds }: CorsPolicy) {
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

  return ({ method, header }: CorsRequest): CorsAnswer => {
    const origin = header("origin") ?? undefined;
    const requested = header("access-control-request-method") ?? undefined;
    const preflight = method === "OPTIONS" && origin !== undefined && requested !== undefined;
    const vary = [
      ...(named === undefined ? [] : ["Origin"]),
      ...(preflight ? ["Access-Control-Request-Method", "Access-Control-Request-Headers"] : []),
    ];
    const headers: Record<string, string> = {};

    // A refused origin gets no permission, which the browser enforces.
    if (origin !== undefined && (named === undefined || named.has(origin))) {
      headers["access-control-allow-origin"] = named === undefined ? "*" : origin;
      if (credentials) {
        headers["access-control-allow-credentials"] = "true";
      }
      if (!preflight) {
        if (exposedHeaders.length > 0) {
          headers["access-control-expose-headers"] = exposedHeaders.join(", ");
        }
      } else {
        // The routes decide which methods and headers they take.
        headers["access-control-allow-methods"] = requested;
        const requestedHeaders = header("access-control-request-headers") ?? undefined;
        if (requestedHeaders !== undefined) {
          headers["access-control-allow-headers"] = requestedHeaders;
        }
        if (maxAgeSeconds !== undefined) {
          headers["access-control-max-age"] = String(maxAgeSeconds);
        }
      }
    }

    return { preflight, vary: vary.length === 0 ? undefined : vary.join(", "), headers };
  };
}

/** Answers what a host's middleware writes for a request. A policy of its own replaces `httpCorsConfig`. */
export function corsAnswer<const R extends Requirements = {}>(options: CorsOptions<R> = {} as CorsOptions<R>) {
  const { policy } = options;
  const requirements = {
    ...options.requirements,
    ...(policy === undefined ? { __settings: httpCorsConfig } : {}),
  } as R;
  return unit({
    requirements,
    factory: (dependencies) => {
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
