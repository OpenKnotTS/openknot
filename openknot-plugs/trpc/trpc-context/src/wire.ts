import { isRejectedByFlow } from "./failures.ts";
import type { ActorAuthenticationMiddleware, TrpcContext, TrpcContextFactory } from "./index.ts";
import { actorAuthentication, createTrpcContext } from "./index.ts";
import { unattendedFailures } from "@openknot-ts/error-reporting/wire";
import type { ExecutionActor } from "@openknot-ts/flow";
import { executionActorResolver } from "@openknot-ts/flow/wire";
import { trace } from "@openknot-ts/tracing/wire";
import type { Provider, ResolvedReferences } from "@openknot-ts/wire";
import { optional, providePlugs, unit } from "@openknot-ts/wire";
import type { TRPCError } from "@trpc/server";

/** Keep application actor augmentation intact across declaration emission. */
export interface TrpcAuthenticationMiddleware extends ActorAuthenticationMiddleware<ExecutionActor> {}

/** Shared native context reference; each application resolves its own optional capabilities. */
export const trpcContextFactory = unit({
  requirements: { tracing: optional(trace) },
  factory: ({ tracing }): TrpcContextFactory => createTrpcContext({ tracing }),
});

/** Optional to select, but a protected procedure always requires its configured identity implementation. */
export const trpcAuthentication = unit({
  requirements: { resolve: executionActorResolver },
  factory: ({ resolve }): TrpcAuthenticationMiddleware => actorAuthentication(resolve),
});

/** What tRPC's native `onError` tells about a failed request, whatever its router's context is. */
export interface TrpcFailure {
  readonly error: TRPCError;
  readonly path?: string | undefined;
  readonly ctx?: unknown;
}

type FailureRequirements = { readonly failures: typeof unattendedFailures };

/**
 * An `onError` for tRPC's adapters: a server error that no Flow execution logged, such as one of an actor resolver or
 * of a procedure's own code, goes to `unattendedFailures`. One that only followed the client leaving does not.
 */
export const trpcFailures: Provider<
  (failure: TrpcFailure) => void,
  ResolvedReferences<FailureRequirements>,
  "unit",
  FailureRequirements
> = unit({
  requirements: { failures: unattendedFailures },
  factory:
    ({ failures }) =>
    ({ error, path, ctx }) => {
      const left = (ctx as Partial<TrpcContext> | null | undefined)?.signal?.aborted === true;
      if (error.code !== "INTERNAL_SERVER_ERROR" || left || isRejectedByFlow(error.cause)) {
        return;
      }
      failures({ error, source: "openknot.trpc", ...(path === undefined ? {} : { attributes: { path } }) });
    },
});

/** Lists the context factory for adapters that resolve it from the application, such as a Fastify plugin. */
export const trpcContext = providePlugs([trpcContextFactory]);
