# OpenKnot logging

`@openknot-ts/logging` is OpenKnot's own logging contract. Operations, handlers and plugs declare `logger` in their requirements like any other dependency; an implementation writes the records. The console writes them until a plug provides another implementation.

```text
operation, handler, plug   → requirements: { logger } → Logger { trace, debug, info, warn, error, fatal, child }
@openknot-ts/logging       → LOG_LEVEL filter → Logging { write(record) }
implementation             → console (default) or a plug, such as pino
```

## Log

```ts
import { logger } from "@openknot-ts/logging/wire";

const renameRole = operation<RenameRole, RoleState>()({
  requirements: { findRole, logger },
  run: async (input, { findRole, logger }) => {
    logger.debug("renaming role", { roleId: input.id });
    // ...
  },
});

const createRole = command<CreateRole>()({
  requirements: { saveRole, logger },
  run: async (input, ctx) => {
    ctx.logger.info("role created", { roleId: input.id });
    // ...
  },
});
```

- Each method takes a message and optional attributes. Pass a failure as the `error` attribute: `logger.error("delivery failed", { error })`.
- `child(attributes)` returns a logger that adds those attributes to every record.
- The console writes the local time, the level and the message, then plain attributes as `name=value`; errors and other objects follow below. An implementation such as pino writes each attribute as a field.
- `LOG_LEVEL` (`trace`, `debug`, `info`, `warn`, `error` or `fatal`, the levels pino and OpenTelemetry share; `info` by default) is read at `runApplication()`; any other value stops startup. The console writes `trace` with `console.debug` and `fatal` with `console.error`, in color on a terminal unless `NO_COLOR` is set.
- With a [tracing](../tracing/README.md) implementation bound, such as [`provideOpenTelemetry()`](../../openknot-plugs/opentelemetry/opentelemetry-tracing/README.md), every written record carries the active span's `traceId` and `spanId`, as Spring Sleuth adds them to the MDC. Records outside a span carry neither, records filtered by their level never ask, and nothing changes without tracing.
- Logging never fails the work that logs: a record the implementation cannot write is reported on the console with the implementation's error.
- Flow also logs its own executions per kind. No failure is silent by default: exposures and subscriptions write their defects, listeners and schedulers every failure; other kinds are set like `LOG_LEVEL_COMMAND=debug` with `LOG_DURATION=true`: see [execution logs](../../openknot-flow/README.md#actors-tracing-and-logging).
- Behavior operations may require `logger` beside readers and operations. `standalone()` uses the console logger unless `override(logger, value)` supplies one.

## Lifecycle logs

List `lifecycleLogs` and the application writes its own start and stop through the same `logger`:

```ts
import { lifecycleLogs } from "@openknot-ts/logging/wire";

defineApplication({ inputs: [createRoleExposure], modules: [io, transport, http, lifecycleLogs] });
```

```text
2026-12-30 12:00:00.000 INFO  OpenKnot v0.0.6-preview
2026-12-30 12:00:00.000 INFO  Starting application
2026-12-30 12:00:00.035 INFO  HTTP server listening on http://127.0.0.1:3000
2026-12-30 12:00:00.041 INFO  Application started in 0.041 seconds
2026-12-30 12:05:12.300 INFO  Stopping application: Received SIGTERM.
2026-12-30 12:05:12.312 INFO  Application stopped in 0.012 seconds
```

- The HTTP hosts write their address themselves, whether or not `lifecycleLogs` is listed.
- A failed startup writes `Application failed to start` at `fatal` with the error, then `Application stopped` once it has unwound. A startup that a signal cancels is a stop with its reason, not a failure.
- A stop whose steps failed writes `Application stopped with errors` at `error`, with all of them.
- What the logger needs, such as a pino instance in a `resource`, opens before the other resources and closes after them, so the last record is still written.
- An invalid graph or configuration, or a logger that cannot open, only rejects `runApplication()`: there is no logger yet.

The events come from Wire's [`lifecycleObservers`](../../openknot-wire/README.md#application-status-and-connections).

## Implement and bind

`logging` is a unit whose own declaration writes on the console; one binding replaces it:

```ts
import type { Logging } from "@openknot-ts/logging";
import { logging } from "@openknot-ts/logging/wire";

const jsonLines = unit({
  provides: logging,
  factory: (): Logging => ({
    write: (record) => process.stdout.write(`${JSON.stringify(record)}\n`),
  }),
});
```

A record carries `level`, `message` and frozen `attributes`; time, format and destination belong to the implementation. [`@openknot-ts/pino-logging`](../../openknot-plugs/pino/pino-logging/README.md) writes through the application's pino instance.

## API

| Entry | Export | Description |
| --- | --- | --- |
| root | `Logger`, `Logging`, `LogRecord`, `LogLevel`, `LogAttributes` | The contract types. |
| root | `createLogger(logging, { level?, attributes?, correlation? })` | A logger over an implementation, without Wire; `correlation()` adds attributes to each written record. |
| root | `consoleLogging`, `parseLogLevel(value)`, `isLogLevel(value)` | The console implementation and level parsing. |
| root | `isLoggerReference(value)`, `LoggerMarker` | Recognizes the `/wire` logger without loading Wire, as Behavior does. |
| `/wire` | `logger`, `logging`, `loggingConfig` | What consumers require, what implementations provide, and `LOG_LEVEL`. |
| `/wire` | `lifecycleLogs` | Writes the application's start, readiness, failure and stop. |
