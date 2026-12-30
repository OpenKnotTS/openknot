import { isThenable } from "@openknot-ts/wire/internal/synchronous";

/** Marks the `/wire` logger reference, so layers recognize it without loading Wire. */
export const LoggerMarker = Symbol.for("@openknot-ts/logging/logger");

export function isLoggerReference(value: unknown): boolean {
  return typeof value === "object" && value !== null && LoggerMarker in value;
}

/** The levels pino and OpenTelemetry share, lowest first. */
export type LogLevel = "trace" | "debug" | "info" | "warn" | "error" | "fatal";
export type LogAttributes = Readonly<Record<string, unknown>>;

/** One record as the caller wrote it; time, format and destination belong to the implementation. */
export interface LogRecord {
  readonly level: LogLevel;
  readonly message: string;
  readonly attributes: LogAttributes;
}

/** OpenKnot's logging contract: callers describe records, implementations write them. */
export interface Logging {
  write(record: LogRecord): void;
}

/** What operations, handlers and plugs log through. */
export interface Logger {
  trace(message: string, attributes?: LogAttributes): void;
  debug(message: string, attributes?: LogAttributes): void;
  info(message: string, attributes?: LogAttributes): void;
  warn(message: string, attributes?: LogAttributes): void;
  error(message: string, attributes?: LogAttributes): void;
  fatal(message: string, attributes?: LogAttributes): void;
  /** A logger that adds these attributes to every record it writes. */
  child(attributes: LogAttributes): Logger;
}

export interface LoggerOptions {
  /** The lowest level written; `info` by default. */
  readonly level?: LogLevel | undefined;
  readonly attributes?: LogAttributes | undefined;
  /** Read for each record written, such as the active trace's ids; its attributes win over the caller's. */
  readonly correlation?: (() => LogAttributes | undefined) | undefined;
}

const levels: readonly LogLevel[] = Object.freeze(["trace", "debug", "info", "warn", "error", "fatal"]);

export function isLogLevel(value: unknown): value is LogLevel {
  return levels.includes(value as LogLevel);
}

/** Reads a level from configuration, such as `LOG_LEVEL`; a missing value is `info`. */
export function parseLogLevel(value: string | undefined): LogLevel {
  const level = value?.trim().toLowerCase() || "info";
  if (!isLogLevel(level)) {
    throw new TypeError(`Expected one of ${levels.join(", ")}.`);
  }
  return level;
}

function merge(inherited: LogAttributes, ...sources: readonly (LogAttributes | undefined)[]): LogAttributes {
  const added = sources.filter((source) => source !== undefined);
  return added.length === 0 ? inherited : Object.freeze(Object.assign({}, inherited, ...added));
}

/**
 * Logging never fails the work that logs: a record that cannot be built or written is reported to the console
 * together with the error.
 */
export function createLogger(logging: Logging, options: LoggerOptions = {}): Logger {
  const correlation = options.correlation;
  const minimum = levels.indexOf(options.level ?? "info");

  if (minimum === -1) {
    throw new TypeError(`Unknown log level: ${String(options.level)}`);
  }

  function create(inherited: LogAttributes): Logger {
    const write = (level: LogLevel, message: string, attributes: LogAttributes | undefined) => {
      if (levels.indexOf(level) < minimum) {
        return;
      }
      const failed = (error: unknown) => console.error("A log record could not be written.", { level, message, error });
      try {
        const record = Object.freeze({ level, message, attributes: merge(inherited, attributes, correlation?.()) });
        const writing: unknown = logging.write(record);
        if (isThenable(writing)) {
          writing.then(undefined, failed);
        }
      } catch (error) {
        failed(error);
      }
    };

    return Object.freeze({
      trace: (message: string, attributes?: LogAttributes) => write("trace", message, attributes),
      debug: (message: string, attributes?: LogAttributes) => write("debug", message, attributes),
      info: (message: string, attributes?: LogAttributes) => write("info", message, attributes),
      warn: (message: string, attributes?: LogAttributes) => write("warn", message, attributes),
      error: (message: string, attributes?: LogAttributes) => write("error", message, attributes),
      fatal: (message: string, attributes?: LogAttributes) => write("fatal", message, attributes),
      child: (attributes: LogAttributes) => create(Object.freeze({ ...inherited, ...attributes })),
    });
  }

  return create(Object.freeze({ ...options.attributes }));
}

/** `console.trace` would print a stack, and the console has no fatal method. Colors are the terminal's SGR codes. */
const consoleLevels = Object.freeze({
  trace: { method: "debug", stream: "stdout", color: "90" },
  debug: { method: "debug", stream: "stdout", color: "36" },
  info: { method: "info", stream: "stdout", color: "32" },
  warn: { method: "warn", stream: "stderr", color: "33" },
  error: { method: "error", stream: "stderr", color: "31" },
  fatal: { method: "error", stream: "stderr", color: "1;31" },
} as const satisfies Record<LogLevel, { method: keyof Console; stream: "stdout" | "stderr"; color: string }>);

const dim = "2";

function isStructured(value: unknown): boolean {
  return (typeof value === "object" && value !== null) || typeof value === "function";
}

/** A plain value as it is, quoted when it would not read as one word. */
function inline(value: unknown): string {
  const text = String(value);
  return typeof value === "string" && !/^[^\s"=]+$/.test(text) ? JSON.stringify(text) : text;
}

/** The local date and time, such as `2026-12-30 11:41:04.708`. */
function localTime(): string {
  const now = new Date();
  return new Date(now.getTime() - now.getTimezoneOffset() * 60_000).toISOString().slice(0, 23).replace("T", " ");
}

/**
 * The default implementation, for people: `time LEVEL message  name=value`, warnings and above on stderr. Errors and
 * other objects follow on lines of their own, as the console inspects them. Colors appear only on a terminal that shows
 * them, which honors `NO_COLOR`.
 */
export const consoleLogging: Logging = Object.freeze({
  write({ level, message, attributes }: LogRecord): void {
    const { method, stream, color } = consoleLevels[level];
    const colored = globalThis.process?.[stream]?.hasColors?.() === true;
    const paint = (code: string, text: string): string => (colored ? `\u001b[${code}m${text}\u001b[0m` : text);

    const entries = Object.entries(attributes);
    const values = entries
      .filter(([, value]) => !isStructured(value))
      .map(([name, value]) => ` ${paint(dim, `${name}=`)}${inline(value)}`);
    const details = entries.filter(([, value]) => isStructured(value));

    const time = paint(dim, localTime());
    const label = paint(color, level.toUpperCase().padEnd(5));
    const line = `${time} ${label} ${message}${values.length === 0 ? "" : ` ${values.join("")}`}`;

    // The line is an argument of the format, so a `%` in it stays as written.
    console[method](
      `%s${"\n  %s %O".repeat(details.length)}`,
      line,
      ...details.flatMap(([name, value]) => [paint(dim, `${name}:`), value]),
    );
  },
});
