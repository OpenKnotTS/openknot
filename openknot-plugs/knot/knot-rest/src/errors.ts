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

/**
 * An adapter's body failure: 400 for a malformed body, 413 above its limit, 415 for another content type. It is the
 * client's, also when a plug meets it while it reads an upload.
 */
export const RestBodyError = error(
  "RestBodyError",
  (status: 400 | 413 | 415, message: string) => ({
    message,
    status,
  }),
  { expected: true },
);
export interface RestBodyError extends ReturnType<typeof RestBodyError> {}

/** The router's own answer to a request its route's input schema, or its path parameters, reject. */
export const InvalidInput = error("InvalidInput", (message: string, issues?: readonly Issue[]) => ({
  message,
  ...(issues === undefined ? {} : { issues }),
}));

/** The router's own answer to a write that a page of another origin had a browser send. */
export const CrossOriginRequest = error("CrossOriginRequest", () => ({
  message: "A page of another origin sent this request.",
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
  | (typeof CrossOriginRequest)["type"]
  | RestBodyError["type"];
