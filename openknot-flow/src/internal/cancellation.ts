/**
 * The one reason every completed execution aborts with, so completion creates no error of its own. It belongs to no
 * call site, so it captures none: captured call sites would name, and keep alive, whatever first loaded this module.
 */
export const completed: DOMException = Object.freeze(
  (() => {
    const limit = Error.stackTraceLimit;
    Error.stackTraceLimit = 0;
    try {
      return new DOMException("The execution completed.", "AbortError");
    } finally {
      Error.stackTraceLimit = limit;
    }
  })(),
);

export interface ExecutionLifetime {
  readonly signal: AbortSignal;
  /** Detaches the sources and aborts the signal with the completion reason. */
  end(): void;
}

/**
 * A signal that aborts with the reason of the first source to abort, as AbortSignal.any() does. An execution
 * knows when it ends, so it detaches its listeners then instead of leaving the sources weak references to clean up.
 */
export function executionLifetime(...sources: readonly (AbortSignal | undefined)[]): ExecutionLifetime {
  const controller = new AbortController();
  const attached: AbortSignal[] = [];

  const forward = (event: Event): void => controller.abort((event.target as AbortSignal).reason);

  const detach = (): void => {
    for (const source of attached) {
      source.removeEventListener("abort", forward);
    }
  };

  try {
    for (const source of sources) {
      if (source === undefined) {
        continue;
      }

      if (source.aborted) {
        controller.abort(source.reason);
        break;
      }

      source.addEventListener("abort", forward, { once: true });
      attached.push(source);
    }
  } catch (error) {
    // A source that is no signal leaves the valid ones no listener behind.
    detach();
    throw error;
  }

  return {
    signal: controller.signal,
    end(): void {
      detach();
      controller.abort(completed);
    },
  };
}

/** The signals a guard or hook runs under. */
export interface CheckSignals {
  /** A lifetime of its own, when neither signal alone covers the check; the check ends it. */
  readonly lifetime: ExecutionLifetime | undefined;
  /** What its port calls, records and classification follow. */
  readonly signal: AbortSignal;
  /** What it reads as `ctx.signal`: the caller's own signal when that is the only one, else `signal`. */
  readonly visible: AbortSignal;
}

/**
 * A check follows both the execution that calls it (`ambient`) and the caller's signal (`supplied`), and owns a
 * lifetime only when neither alone covers it. A caller's signal is never the key of what the check records, so a
 * check with no execution around it runs under a lifetime of its own, though it still reads the caller's signal.
 */
export function checkSignals(
  ambient: AbortSignal | undefined,
  supplied: AbortSignal | undefined,
  fallback: AbortSignal | undefined,
): CheckSignals {
  if (supplied === undefined || supplied === ambient) {
    if (ambient === undefined) {
      const lifetime = executionLifetime(fallback);
      return { lifetime, signal: lifetime.signal, visible: lifetime.signal };
    }

    return { lifetime: undefined, signal: ambient, visible: ambient };
  }

  const lifetime = executionLifetime(ambient, supplied);
  return { lifetime, signal: lifetime.signal, visible: ambient === undefined ? supplied : lifetime.signal };
}
