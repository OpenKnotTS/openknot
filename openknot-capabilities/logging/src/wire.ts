import type { Logger, Logging } from "./index.ts";
import { consoleLogging, createLogger, LoggerMarker, parseLogLevel } from "./index.ts";
import { traceCorrelation } from "@openknot-ts/tracing";
import { trace } from "@openknot-ts/tracing/wire";
import { config, lifecycleObservers, optional, unit } from "@openknot-ts/wire";
import type { LifecycleObserver, OptionalDependency, Provider } from "@openknot-ts/wire";
import wirePackage from "@openknot-ts/wire/package.json" with { type: "json" };

export const loggingConfig = config({ LOG_LEVEL: parseLogLevel });

/** Writes records on the console until an implementation provides it. */
export const logging = unit({ factory: (): Logging => consoleLogging });

export interface LoggerReference extends Provider<
  Logger,
  never,
  "unit",
  {
    readonly logging: typeof logging;
    readonly loggingConfig: typeof loggingConfig;
    readonly tracing: OptionalDependency<typeof trace>;
  }
> {
  readonly [LoggerMarker]: true;
}

/**
 * What operations, handlers and plugs declare: `requirements: { logger }`. With a tracing implementation bound, each
 * record carries the active span's `traceId` and `spanId`.
 */
export const logger: LoggerReference = Object.freeze({
  ...unit({
    requirements: { logging, loggingConfig, tracing: optional(trace) },
    factory: ({ logging, loggingConfig, tracing }) =>
      createLogger(logging, {
        level: loggingConfig.LOG_LEVEL,
        correlation: tracing === undefined ? undefined : () => traceCorrelation(tracing),
      }),
  }),
  [LoggerMarker]: true as const,
});

const seconds = (durationMs: number): string => `${(durationMs / 1000).toFixed(3)} seconds`;

/**
 * Writes the application's own lifecycle through its `logger`, a sentence for each step: the OpenKnot version, its
 * start, readiness and stop at `info`, a stop whose steps failed at `error` and a failed startup at `fatal`. An
 * application lists it in its modules.
 */
export const lifecycleLogs = unit({
  provides: lifecycleObservers,
  requirements: { logger },
  factory:
    ({ logger }): LifecycleObserver =>
    (event) => {
      switch (event.type) {
        case "starting":
          logger.info(`OpenKnot v${wirePackage.version}`);
          return logger.info("Starting application");
        case "ready":
          return logger.info(`Application started in ${seconds(event.durationMs)}`);
        case "failed":
          return logger.fatal("Application failed to start", { error: event.error });
        case "stopping": {
          const { reason } = event;
          return logger.info(
            reason === undefined
              ? "Stopping application"
              : `Stopping application: ${reason instanceof Error ? reason.message : String(reason)}`,
          );
        }
        case "stopped":
          return event.error === undefined
            ? logger.info(`Application stopped in ${seconds(event.durationMs)}`)
            : logger.error(`Application stopped with errors in ${seconds(event.durationMs)}`, { error: event.error });
      }
    },
});
