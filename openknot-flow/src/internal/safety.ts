import type { FlowExecutionError } from "../errors.ts";
import {
  ActorAuthenticationError,
  InputCancelledError,
  InputUnavailableError,
  InternalFlowError,
  PostCommitError,
  UnitOfWorkError,
} from "../errors.ts";
import type { Outcome } from "@openknot-ts/behavior";
import type { TypedError } from "@openknot-ts/behavior";
import { InternalBehaviorError, isExpectedError, isTypedError } from "@openknot-ts/behavior";
import type { Classification, ErrorKind } from "@openknot-ts/behavior/internal/safety";
import { classify, requireOutcome } from "@openknot-ts/behavior/internal/safety";

/** Where Flow hands a result to a plug: Flow keeps Outcomes, a plug sees the value or the classified failure thrown. */
export function requireSuccess<T>(result: Outcome<T, Error>): T {
  if (result.isError) {
    throw result.error;
  }
  return result.value;
}

/** Also used for overridden guards, which bypass the original executor. */
export function requireGuardOutcome(value: unknown): asserts value is Outcome<void, Error> {
  requireVoidOutcome(value, "Guard run() must return an Outcome with a void success");
}

export function requireVoidOutcome(value: unknown, message: string): asserts value is Outcome<void, Error> {
  requireOutcome(value, message);
  if (!value.isError && value.value !== undefined) {
    throw new TypeError(message);
  }
}

/** Failures a framework boundary already classified, Behavior's included; a later Flow boundary keeps them. */
const flowErrors: readonly ErrorKind<FlowExecutionError>[] = [
  InternalBehaviorError,
  InternalFlowError,
  InputCancelledError,
  UnitOfWorkError,
  PostCommitError,
];

/**
 * A typed error a plug throws, made with `error()`: a capability's own failure, which the caller narrows with the
 * factory's `is()`. It is not part of the inferred error unions, as no thrown error is.
 */
type PlugFailure = TypedError<string>;

/** Every error Flow itself defines: another execution's failure, which a plug may carry but never declares. */
const flowOwnErrors: readonly ErrorKind<Error>[] = [...flowErrors, InputUnavailableError, ActorAuthenticationError];

function isFlowError(error: unknown): boolean {
  return flowOwnErrors.some((kind) => kind.is(error));
}

/**
 * The typed errors plugs threw in an execution, by identity and by that execution's signal. Only the plug boundary
 * declares a failure: the same error rethrown by that execution's work keeps it, while a typed error work throws on
 * its own, even one instance reused by a plug elsewhere, is a throw like any other, and unexpected.
 */
const fromPlugs = new WeakMap<AbortSignal, WeakSet<object>>();

/**
 * A nested execution that lives under a signal of its own fails with what its plug threw; its caller sees that same
 * failure, so it belongs to the caller's execution as well.
 */
export function inheritPlugFailure(error: unknown, from: AbortSignal | undefined, to: AbortSignal | undefined): void {
  if (from !== undefined && to !== undefined && plugFailuresOf(from).is(error)) {
    registerPlugFailure(to, error);
  }
}

function registerPlugFailure(signal: AbortSignal, error: object): void {
  fromPlugs.set(signal, (fromPlugs.get(signal) ?? new WeakSet<object>()).add(error));
}

function plugFailuresOf(signal: AbortSignal | undefined): ErrorKind<PlugFailure> {
  const thrown = signal === undefined ? undefined : fromPlugs.get(signal);
  return {
    is: (error): error is PlugFailure => typeof error === "object" && error !== null && thrown?.has(error) === true,
  };
}

const defects = [InternalBehaviorError, InternalFlowError, UnitOfWorkError, PostCommitError];

/**
 * A failure no business rule anticipates, as opposed to an authored failure, a cancellation or a typed failure a plug
 * threw that its factory declared expected: an execution log writes it at `error` with the error itself, and an error
 * reporter receives it as unexpected. Every place that tells the two apart asks here, with the signal of the
 * execution that failed, since only that execution knows a plug threw the error.
 */
export function isDefect(error: unknown, signal: AbortSignal | undefined): boolean {
  return defects.some((kind) => kind.is(error)) || (plugFailuresOf(signal).is(error) && !isExpectedError(error));
}

const isCancelled = (signal: AbortSignal | undefined): boolean => signal?.aborted === true;

/** Cancellation takes precedence over a port call failure. */
export function unlessCancelled(error: unknown, signal: AbortSignal | undefined): unknown {
  return isCancelled(signal) ? signal?.reason : error;
}

/**
 * A plug's failure is infrastructure for the execution that called it: a classified Flow error it carries belongs to
 * another execution, so it becomes this one's internal failure. A typed error made with `error()` is the plug's
 * own failure and keeps its identity, wherever the execution rethrows it, though it is a defect unless its factory
 * declared it expected; any other throw is unexpected. While this execution is cancelled, any failure of its port
 * calls, including Unit of Work failures, is that cancellation. A writer plug's failure is classified by this rule under
 * the signal of the execution that is running when it is called, whoever calls it; outside any execution there is no
 * signal, so only a Flow error of another execution is changed.
 */
export function plugFailure(error: unknown, signal: AbortSignal | undefined): unknown {
  if (isCancelled(signal)) {
    return signal?.reason;
  }
  if (isFlowError(error)) {
    return InternalFlowError(error);
  }

  if (signal !== undefined && isTypedError(error)) {
    registerPlugFailure(signal, error);
  }

  return error;
}

/** Flow's classification of a failure its work throws, given the execution's signal. */
export function executionError(error: unknown, signal: AbortSignal | undefined): FlowExecutionError | PlugFailure {
  const classification: Classification<FlowExecutionError | PlugFailure> = {
    classified: [...flowErrors, plugFailuresOf(signal)],
    internal: InternalFlowError,
    cancelled: InputCancelledError,
  };
  return classify(error, classification, signal);
}

/**
 * A scope cleanup failure after the execution settled. It never hides what the execution established: when its
 * result stands, as a committed execution's does, it is a PostCommitError, otherwise an internal failure; both
 * keep the settled failure in their cause.
 */
export function cleanupError(
  settled: Outcome<unknown, Error>,
  error: unknown,
  stands = !settled.isError || PostCommitError.is(settled.error),
): PostCommitError | InternalFlowError {
  const cause = settled.isError
    ? new AggregateError([settled.error, error], "Execution failed and scope cleanup also failed", { cause: error })
    : error;
  return stands ? PostCommitError("completion", cause) : InternalFlowError(cause);
}
