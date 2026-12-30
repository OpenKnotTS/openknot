import { rabbitConnectionOf } from "./watch.ts";
import type { ErrorReport } from "@openknot-ts/error-reporting";
import { unattendedFailures } from "@openknot-ts/error-reporting/wire";
import type { Logger } from "@openknot-ts/logging";
import { logger } from "@openknot-ts/logging/wire";
import { config, resource, unit } from "@openknot-ts/wire";
import type { CancellationOptions, Requirements, RequirementsOptions, ResolvedReferences } from "@openknot-ts/wire";
import { addAbortListener } from "node:events";
import { Connection } from "rabbitmq-client";
import { z } from "zod";

const integer = z.string().regex(/^\d+$/).transform(Number);
// Node timers accept at most a signed 32-bit number of milliseconds.
const timerMs = integer.pipe(z.int().positive().max(2_147_483_647));

export const rabbitConfig = config({
  RABBITMQ_URL: z.url({ protocol: /^amqps?$/, error: "must be an amqp:// or amqps:// URL" }),
  RABBITMQ_STARTUP_TIMEOUT_MS: timerMs.default(10_000),
  RABBITMQ_HEARTBEAT_SECONDS: integer.pipe(z.int().nonnegative()).default(60),
  RABBITMQ_ACQUIRE_TIMEOUT_MS: timerMs.default(20_000),
});

/** A failure no caller receives, with what identifies the delivery it concerns. */
export type RabbitErrors = (error: unknown, attributes?: ErrorReport["attributes"]) => void;

/**
 * Receives the failures the integration cannot return to a caller: connection errors, topology recovery and listener
 * deliveries that never reached Flow. By default each goes to the application's `unattendedFailures`, which logs and
 * reports it; bind it with `unit({ provides: rabbitErrors, factory })` to handle them elsewhere.
 */
export const rabbitErrors = unit({
  requirements: { failures: unattendedFailures },
  factory:
    ({ failures }): RabbitErrors =>
    (error, attributes) =>
      failures({ error, source: "openknot.rabbitmq", attributes }),
});

/**
 * What a connection is for. A broker under a memory or disk alarm stops reading from every connection that publishes, so
 * a consumer that shared one could not even acknowledge, and the queues that caused the alarm would never drain.
 */
export type RabbitRole = "consuming" | "publishing";

/** The two connections of an application; each opens only when a selected binding needs it. */
export interface RabbitConnections<C> {
  readonly consuming: C;
  readonly publishing: C;
}

/** Owns the native connections create returns, one for each role, with every SDK option and inferred custom member. */
export function rabbitClient<const R extends Requirements = {}, C extends Connection = Connection>(
  options: RequirementsOptions<R> & {
    readonly create: (dependencies: ResolvedReferences<R>, acquisition: CancellationOptions) => C;
    readonly startupTimeoutMs?: (dependencies: ResolvedReferences<R>) => number;
  },
) {
  return Object.freeze({
    consuming: rabbitConnection(options, "consuming"),
    publishing: rabbitConnection(options, "publishing"),
  });
}

function rabbitConnection<R extends Requirements, C extends Connection>(
  options: RequirementsOptions<R> & {
    readonly create: (dependencies: ResolvedReferences<R>, acquisition: CancellationOptions) => C;
    readonly startupTimeoutMs?: (dependencies: ResolvedReferences<R>) => number;
  },
  role: RabbitRole,
) {
  return resource({
    requirements: { ...options.requirements, __report: rabbitErrors, __logger: logger } as R & {
      readonly __report: typeof rabbitErrors;
      readonly __logger: typeof logger;
    },
    async initialize(dependencies, acquisition) {
      const { signal } = acquisition;
      signal.throwIfAborted();
      const failures = dependencies.__report as RabbitErrors;
      const report = (error: unknown) => failures(error, { "openknot.rabbitmq.connection": role });
      const log = dependencies.__logger as Logger;
      const timeoutMs = options.startupTimeoutMs?.(dependencies) ?? 10_000;
      if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 2_147_483_647) {
        throw new TypeError("Rabbit startup timeout must be a positive signed 32-bit integer.");
      }
      const connection = options.create(dependencies, acquisition);
      connection.on("error", report);
      let failure: unknown;
      const onFailure = (error: unknown) => {
        failure = error;
      };
      connection.on("error", onFailure);

      const connected = Promise.withResolvers<void>();
      const onConnection = () => connected.resolve();

      connection.on("connection", onConnection);

      // The client goes on trying, as while the broker still starts, so only the limit says that its failure is final.
      const timer = setTimeout(
        () => connected.reject(new Error("RabbitMQ connection startup timed out", { cause: failure })),
        timeoutMs,
      );

      const cancelled = Promise.withResolvers<never>();

      const abort = () => {
        connection.unsafeDestroy();
        cancelled.reject(signal.reason);
      };

      signal.addEventListener("abort", abort, { once: true });

      try {
        signal.throwIfAborted();
        if (!connection.ready) {
          await Promise.race([connected.promise, cancelled.promise]);
        }
        signal.throwIfAborted();
        log.info(`Connected to RabbitMQ for ${role}`);
        // The connection reports its own errors, but the broker's block is none: it is logged here, as is the end of both.
        const blocked = (reason: string) => log.warn(`RabbitMQ blocked the ${role} connection`, { reason });
        connection.on("connection.blocked", blocked);
        const unwatch = rabbitConnectionOf(connection).watch({
          lost: () => undefined,
          restored: () => log.info(`RabbitMQ ${role} connection restored`),
        });
        return {
          value: connection,
          async release({ signal }) {
            unwatch();
            connection.off("connection.blocked", blocked);
            // The broker answers a close only on a connection that it reads from.
            if (!connection.ready) {
              connection.unsafeDestroy();
              return;
            }
            addAbortListener(signal, () => connection.unsafeDestroy());
            await connection.close();
          },
        };
      } catch (error) {
        connection.unsafeDestroy();
        throw error;
      } finally {
        clearTimeout(timer);
        connection.off("connection", onConnection);
        connection.off("error", onFailure);
        signal.removeEventListener("abort", abort);
      }
    },
  });
}

/** Each acquired once per application, automatically through topology requirements. */
export const rabbit = rabbitClient({
  requirements: { config: rabbitConfig },
  create: ({ config }) =>
    new Connection({
      url: config.RABBITMQ_URL,
      heartbeat: config.RABBITMQ_HEARTBEAT_SECONDS,
      acquireTimeout: config.RABBITMQ_ACQUIRE_TIMEOUT_MS,
    }),
  startupTimeoutMs: ({ config }) => config.RABBITMQ_STARTUP_TIMEOUT_MS,
});
