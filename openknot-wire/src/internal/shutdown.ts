import type { CancellationOptions } from "../providers.ts";

/** How long each step is still awaited after the limit: enough to close by force, as its signal asks. */
const forcedCloseMs = 1_000;

export interface ShutdownSteps {
  readonly signal: AbortSignal;
  readonly errors: unknown[];
  /** Starts the limit; the returned function ends it. */
  begin(): () => void;
  /** Runs one step; `name` says what it is only when the limit has something to report about it. */
  run(name: () => string, work: (options: CancellationOptions) => unknown): Promise<void>;
}

/**
 * The steps that close an application, bounded together by one limit. When it passes, their signal aborts, so that the
 * step in progress and the ones after it close by force instead of gracefully; a step that ignores it is left behind,
 * so that every later one still runs. Failures are collected, never thrown: none keeps another step from running.
 */
export function shutdownSteps(limitMs: number): ShutdownSteps {
  const overdue = new AbortController();
  const signal = overdue.signal;
  const errors: unknown[] = [];
  let current = () => "";

  return {
    signal,
    errors,

    begin() {
      if (limitMs === Infinity) {
        return () => undefined;
      }
      const timer = setTimeout(() => {
        const error = new Error(`Shutdown did not finish within ${limitMs} ms: it was waiting for ${current()}.`);
        errors.push(error);
        overdue.abort(error);
      }, limitMs);
      return () => clearTimeout(timer);
    },

    async run(name, work) {
      current = name;
      const abandoned = Promise.withResolvers<never>();
      let timer: ReturnType<typeof setTimeout> | undefined;
      const force = (): void => {
        timer = setTimeout(() => abandoned.reject(new Error(`Shutdown left ${name()} unfinished.`)), forcedCloseMs);
      };

      if (signal.aborted) {
        force();
      } else {
        signal.addEventListener("abort", force, { once: true });
      }

      try {
        await Promise.race([work({ signal }), abandoned.promise]);
      } catch (error) {
        // A step that ends with the limit's own reason adds nothing to it.
        if (!signal.aborted || error !== signal.reason) {
          errors.push(error);
        }
      } finally {
        signal.removeEventListener("abort", force);
        clearTimeout(timer);
      }
    },
  };
}
