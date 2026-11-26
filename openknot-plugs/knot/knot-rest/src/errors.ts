import type { InternalBehaviorError } from "@openknot-ts/behavior";
import { error } from "@openknot-ts/behavior";
import type {
  ActorAuthenticationError,
  InputCancelledError,
  InputUnavailableError,
  InternalFlowError,
  PostCommitError,
  UnitOfWorkError,
} from "@openknot-ts/flow";

export interface Issue {
  readonly message: string;
  readonly path?: readonly string[];
}

/** An adapter's body failure: 400 for malformed JSON, 413 above its limit, 415 for another content type. */
export const RestBodyError = error("RestBodyError", (status: 400 | 413 | 415, message: string) => ({
  message,
  status,
}));
export interface RestBodyError extends ReturnType<typeof RestBodyError> {}

/** The router's own answer to a request its route's input schema, or its path parameters, reject. */
export const InvalidInput = error("InvalidInput", (message: string, issues?: readonly Issue[]) => ({
  message,
  ...(issues === undefined ? {} : { issues }),
}));

/**
 * The errors the framework answers itself, Flow's among them. A router cannot map one that no exposure declares, since
 * the answer would change the framework's own, or leak what it hides.
 */
export type ReservedErrorType =
  | InternalBehaviorError["type"]
  | InternalFlowError["type"]
  | UnitOfWorkError["type"]
  | PostCommitError["type"]
  | InputCancelledError["type"]
  | InputUnavailableError["type"]
  | ActorAuthenticationError["type"]
  | (typeof InvalidInput)["type"]
  | RestBodyError["type"];
