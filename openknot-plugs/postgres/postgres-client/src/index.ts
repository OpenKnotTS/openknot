import type { UnattendedFailures } from "@openknot-ts/error-reporting";
import { unattendedFailures } from "@openknot-ts/error-reporting/wire";
import type { HealthCheckDefinition } from "@openknot-ts/health";
import { healthCheck } from "@openknot-ts/health";
import type { Logger } from "@openknot-ts/logging";
import { logger } from "@openknot-ts/logging/wire";
import type {
  CancellationOptions,
  ManagedResource,
  Provider,
  Requirements,
  RequirementsOptions,
  ResolvedReferences,
} from "@openknot-ts/wire";
import { resource } from "@openknot-ts/wire";
import type { Pool } from "pg";

/**
 * Ends a pool once every connection it opened has closed. `end()` settles once no client is checked out,
 * before their sockets close, so connections are counted from `connect` to their own `remove`.
 */
function closing(pool: Pool): () => Promise<void> {
  // Connections the application opened in `create`, before these listeners attached, count as well; one that it is still
  // opening is not idle yet and has its `connect` ahead.
  let open = pool.idleCount;
  const closed = Promise.withResolvers<void>();
  let ended = false;
  const settle = () => {
    if (ended && open <= 0) {
      closed.resolve();
    }
  };
  pool.on("connect", () => {
    open++;
  });
  pool.on("remove", () => {
    open--;
    settle();
  });
  return async () => {
    await pool.end();
    ended = true;
    settle();
    await closed.promise;
  };
}

/**
 * Hands the pool's lost connections, which no caller receives, to `unattendedFailures`, once per outage: only the first
 * is reported until the pool connects again, which is logged as the outage's end. An `error` event without a listener
 * ends the process; the pool emits it for an idle connection, and only the connection itself for one in use.
 */
function reportOutages(pool: Pool, report: UnattendedFailures, logger: Logger): void {
  let lost = false;
  const onError = (error: unknown) => {
    if (!lost) {
      lost = true;
      report({ error, source: "openknot.postgres" });
    }
  };
  pool.on("error", onError);
  pool.on("connect", (connection) => {
    connection.on("error", onError);
    if (lost) {
      lost = false;
      logger.info("PostgreSQL connection restored");
    }
  });
}

/**
 * Settles with the work, or rejects as soon as the signal aborts. The work goes on, and a failure it reports after the
 * abort is ignored.
 */
function untilAborted<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const abort = () => reject(signal.reason);
    if (signal.aborted) {
      work.catch(() => undefined);
      abort();
      return;
    }
    signal.addEventListener("abort", abort, { once: true });
    work.then(resolve, reject).finally(() => signal.removeEventListener("abort", abort));
  });
}

/**
 * A native node-postgres pool as an application resource. The application creates the pool with its own settings;
 * acquisition checks out one connection, so an unreachable server fails startup, a connection lost afterwards is
 * reported, and a failed or cancelled startup and the release end the pool once.
 */
export function postgresClient<const R extends Requirements = {}, P extends Pool = Pool>(
  options: RequirementsOptions<R> & {
    readonly create: (dependencies: ResolvedReferences<R>, options: CancellationOptions) => P | PromiseLike<P>;
  },
) {
  return resource({
    ...options,
    requirements: { ...options.requirements, __failures: unattendedFailures, __logger: logger } as R & {
      readonly __failures: typeof unattendedFailures;
      readonly __logger: typeof logger;
    },
    async initialize(dependencies, acquisition) {
      const log = dependencies.__logger as Logger;
      const pool = await options.create(dependencies, acquisition);
      reportOutages(pool, dependencies.__failures as UnattendedFailures, log);
      const close = closing(pool);
      let ending: Promise<void> | undefined;
      const end = () => (ending ??= close());

      // node-postgres cannot cancel a connection attempt, and `end()` waits for it, so a cancelled startup stops
      // waiting at once and the pool ends when the attempt settles, within the pool's `connectionTimeoutMillis`.
      try {
        acquisition.signal.throwIfAborted();
        await untilAborted(
          pool.connect().then((connection) => connection.release()),
          acquisition.signal,
        );
      } catch (error) {
        await untilAborted(end(), acquisition.signal).catch(() => undefined);
        throw error;
      }

      log.info("Connected to PostgreSQL");
      return { value: pool, release: end };
    },
  });
}

/** An active check of a PostgreSQL resource: `SELECT 1` succeeds within the check's deadline. */
export function postgresHealthCheck(options: {
  readonly postgres: Provider<ManagedResource<Pick<Pool, "query">>, never, "resource">;
  readonly name?: string;
  readonly timeoutMs?: number;
}): HealthCheckDefinition<{ readonly postgres: typeof options.postgres }> {
  const { postgres, name = "postgres", timeoutMs } = options;
  return healthCheck({
    name,
    requirements: { postgres },
    ...(timeoutMs === undefined ? {} : { timeoutMs }),
    check: async ({ postgres }) => {
      await postgres.query("SELECT 1");
      return "up";
    },
  });
}
