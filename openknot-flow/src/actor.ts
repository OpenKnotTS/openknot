import type { ExecutionActor } from "./execution.ts";

export interface ActorResolutionOptions {
  readonly signal?: AbortSignal | undefined;
  /** Told, in epoch milliseconds, when the token ends by a resolver that knows it: a long connection ends with it. */
  readonly expiresAt?: ((time: number) => void) | undefined;
}

/** Authentication and actor shape belong to the supplied implementation. */
export type ActorResolver<Actor = ExecutionActor> = (
  token: string,
  options?: ActorResolutionOptions,
) => Promise<Actor | undefined>;
