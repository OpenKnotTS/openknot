import { InputCancelledError } from "../errors.ts";
import type { GuardDefinition, GuardExecutionOptions, Guards } from "../guard.ts";
import { GuardRun, guardInputReader } from "../guard.ts";
import type { HookDefinition, HookExecutionContext } from "../hook.ts";
import { HookRun } from "../hook.ts";
import type { CheckSignals } from "./cancellation.ts";
import { checkSignals } from "./cancellation.ts";
import type { ExecutionEnvironment } from "./execution-runtime.ts";
import { executionError, inheritPlugFailure, requireGuardOutcome, requireVoidOutcome } from "./safety.ts";
import type { Outcome } from "@openknot-ts/behavior";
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

type CheckPolicy<Context> = {
  readonly kind: "guard" | "hook";
  readonly reference: object;
  readonly signal: (context: Context) => AbortSignal | undefined;
  readonly actor: (context: Context) => HookExecutionContext["actor"];
  readonly run: (
    input: unknown,
    context: Context,
    signal: AbortSignal,
    visible: AbortSignal,
  ) => Outcome<void, Error> | PromiseLike<Outcome<void, Error>>;
  readonly require: (value: Outcome<void, Error>) => void;
};

/** Both checks follow their caller's execution and finish the lifetime they own. */
function createCheckExecutor<Context>(policy: CheckPolicy<Context>, environment?: ExecutionEnvironment) {
  const uow = environment?.uow;
  return async (input: unknown, context: Context): Promise<Outcome<void, Error>> => {
    const ambient = uow?.executionSignal;
    const supplied = policy.signal(context);
    const fallback = environment?.signal;
    // A caller's invalid signal is a failed check, not a rejected promise.
    let signals: CheckSignals;
    try {
      signals = checkSignals(ambient, supplied, fallback);
    } catch (error) {
      return failure(executionError(error, undefined));
    }
    const { lifetime, signal, visible } = signals;
    try {
      const execute = () =>
        protectAsync(
          () => policy.run(input, context, signal, visible),
          (error) => executionError(error, signal),
          policy.require,
        );
      const run =
        uow === undefined
          ? execute
          : () => uow.withExecution({ signal, actor: policy.actor(context), propagation: uow.propagation }, execute);
      const result = await (environment?.trace({ kind: policy.kind, reference: policy.reference }, run, signal) ??
        run());
      // A check under a signal of its own passes its plug's failure to the caller's execution.
      if (result.isError) {
        inheritPlugFailure(result.error, signal, ambient);
      }
      return result;
    } finally {
      lifetime?.end();
    }
  };
}

/** Captures resolved dependencies, while every guard invocation receives its own signal. */
export function createGuardExecutor(
  definition: GuardDefinition,
  dependencies: object,
  environment?: ExecutionEnvironment,
): RuntimeGuard {
  const execute = createCheckExecutor<GuardExecutionOptions>(
    {
      kind: "guard",
      reference: definition,
      signal: (options) => options.signal,
      actor: () => environment?.execution.actor,
      run: async (input, _options, signal, visible) => {
        if (signal.aborted) {
          return failure(InputCancelledError(signal.reason));
        }
        return await definition[GuardRun](
          input as never,
          Object.freeze({ ...dependencies, signal: visible, actor: environment?.execution.actor }) as never,
        );
      },
      require: requireGuardOutcome,
    },
    environment,
  );
  return async (input, options = {}) => execute(input, options);
}

/** Hooks use the caller's context, even when its signal is already aborted. */
export function createHookExecutor(
  definition: HookDefinition,
  dependencies: object,
  environment: ExecutionEnvironment,
) {
  const execute = createCheckExecutor<HookExecutionContext>(
    {
      kind: "hook",
      reference: definition,
      signal: (context) => context.signal,
      actor: (context) => context.actor,
      run: (input, context, _signal, visible) =>
        definition[HookRun](input as never, Object.freeze({ ...dependencies, ...context, signal: visible }) as never),
      require: (result) => requireVoidOutcome(result, "Hook run() must return a void Outcome"),
    },
    environment,
  );
  return async (input: unknown, context: HookExecutionContext) => execute(input, context);
}
