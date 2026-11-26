import { InputCancelledError } from "../errors.ts";
import type { GuardDefinition, GuardExecutionOptions, Guards } from "../guard.ts";
import { GuardRun, guardInputReader } from "../guard.ts";
import type { CheckSignals } from "./cancellation.ts";
import { checkSignals } from "./cancellation.ts";
import type { ExecutionEnvironment } from "./execution-runtime.ts";
import { executionError, inheritPlugFailure, requireGuardOutcome } from "./safety.ts";
import type { Failure, Outcome } from "@openknot-ts/behavior";
import { failure, success } from "@openknot-ts/behavior";
import { protectAsync } from "@openknot-ts/behavior/internal/safety";

export type RuntimeGuard = (input: unknown, options?: GuardExecutionOptions) => Promise<Outcome<void, Error>>;

/** One request's guard check: each guard receives its named input, in declaration order, failing fast. */
export type GuardCheck = (
  resolve: (definition: GuardDefinition) => RuntimeGuard,
  signal: AbortSignal,
) => Promise<Outcome<void, Error>>;

/**
 * Shared admission for every port that supports named guards, which it reads once. Admitting a request reads
 * its guard inputs at once, so a malformed request fails before a scope opens; the check runs in the scope.
 */
export function guardAdmission(guards: Guards): (request: object) => GuardCheck {
  const entries = Object.entries(guards);
  const read = guardInputReader(guards);
  return (request) => {
    const inputs = read(request);
    return async (resolve, signal) => {
      for (const [name, definition] of entries) {
        if (signal.aborted) {
          return failure(InputCancelledError(signal.reason));
        }
        const checked = await resolve(definition)(inputs[name], { signal });
        requireGuardOutcome(checked);
        if (checked.isError) {
          return checked;
        }
      }
      return success();
    };
  };
}

/**
 * The signals a guard or hook runs under, or the internal failure of a caller's signal that is none: the check
 * returns an Outcome, so what it cannot even start with is its failure, not a rejection.
 */
export function protectedSignals(
  ambient: AbortSignal | undefined,
  supplied: AbortSignal | undefined,
  fallback: AbortSignal | undefined,
): CheckSignals | Failure<Error> {
  try {
    return checkSignals(ambient, supplied, fallback);
  } catch (error) {
    return failure(executionError(error, undefined));
  }
}

/** Captures resolved dependencies, while every invocation receives its own signal. */
export function createGuardExecutor(
  definition: GuardDefinition,
  dependencies: object,
  environment?: ExecutionEnvironment,
): RuntimeGuard {
  const uow = environment?.uow;
  return async (input, options = {}) => {
    // The check's port calls follow `signal`; see `checkSignals`.
    const ambient = uow?.executionSignal;
    const signals = protectedSignals(ambient, options.signal, environment?.signal);

    if ("isError" in signals) {
      return signals;
    }

    const { lifetime, signal, visible } = signals;
    try {
      const execute = async () =>
        protectAsync(
          async () => {
            if (signal.aborted) {
              return failure(InputCancelledError(signal.reason));
            }
            const ctx = Object.freeze({
              ...dependencies,
              signal: visible,
              actor: environment?.execution.actor,
            });
            return await definition[GuardRun](input as never, ctx as never);
          },
          (error) => executionError(error, signal),
          requireGuardOutcome,
        );
      const run =
        uow === undefined
          ? execute
          : () =>
              uow.withExecution({ signal, actor: environment?.execution.actor, propagation: uow.propagation }, execute);
      const result = await (environment?.trace({ kind: "guard", reference: definition }, run, signal) ?? run());
      // A check under a signal of its own fails with what its plug threw; its caller sees that same failure.
      if (result.isError) {
        inheritPlugFailure(result.error, signal, ambient);
      }
      return result;
    } finally {
      lifetime?.end();
    }
  };
}
