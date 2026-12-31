/** Completion belongs to no call site. Share one reason without changing the process-wide stack settings. */
const completed = new DOMException("The execution completed.", "AbortError");
completed.stack = completed.toString();
Object.freeze(completed);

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
  let attached = 0;

  const forward = (event: Event): void => controller.abort((event.target as AbortSignal).reason);

  const detach = (): void => {
    while (attached > 0) {
      sources[--attached]?.removeEventListener("abort", forward);
    }
  };

  try {
    for (; attached < sources.length; attached++) {
      const source = sources[attached];
      if (source === undefined) {
        continue;
      }

      if (source.aborted) {
        controller.abort(source.reason);
        break;
      }

      source.addEventListener("abort", forward, { once: true });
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

const collected = new FinalizationRegistry<ExecutionLifetime>((lifetime) => lifetime.end());

/**
 * A stream's signal, which follows its caller and the application. Nobody reports a stream's end, so the application is
 * followed until the signal is collected, which a listener on it prevents. AbortSignal.any() over the application's own
 * signal would leave a record with it for every stream there ever was, since Node.js drops those with the source.
 */
export function streamSignal(caller: AbortSignal, stopping: AbortSignal): AbortSignal {
  const application = executionLifetime(stopping);
  const signal = AbortSignal.any([caller, application.signal]);
  collected.register(signal, application);
  return signal;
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
