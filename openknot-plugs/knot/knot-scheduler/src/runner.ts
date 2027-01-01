import type { ScheduleStore } from "./store.ts";
import type { Ticks } from "./ticks.ts";
import type { UnattendedFailures } from "@openknot-ts/error-reporting";
import type { ExecutionInvoker, SchedulerRequest, Timestamp } from "@openknot-ts/flow";
import { InputUnavailableError, PostCommitError } from "@openknot-ts/flow";
import type { CancellationOptions } from "@openknot-ts/wire";
import { randomUUID } from "node:crypto";

/** The longest wait before the database's clock is read again, since this machine's may drift, jump or sleep. */
const longestWaitMs = 300_000;

/** The wait after so many failures of the store in a row: 2 seconds, doubling up to a minute. */
const retryMs = (failures: number): number => Math.min(1_000 * 2 ** failures, 60_000);

export interface ScheduleWork {
  readonly name: string;
  readonly ticks: Ticks;
  readonly store: ScheduleStore;
  readonly invoke: ExecutionInvoker<SchedulerRequest, unknown>;
  readonly failures: UnattendedFailures;
}

export interface ScheduleRunner {
  /** Stops after the tick in hand; once the signal aborts, the tick is cancelled and left to another instance. */
  readonly release: (options: CancellationOptions) => Promise<void>;
}

/**
 * Waits for each tick of a schedule and runs those that this instance claims, one at a time. A tick that failed is
 * over, as Flow has reported it; one whose instance stopped or died is taken by another.
 */
export function runSchedule({ name, ticks, store, invoke, failures }: ScheduleWork): ScheduleRunner {
  const owner = randomUUID();
  const overdue = new AbortController();
  let stopping = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  /** A tick that ran and is not recorded yet; it is recorded before anything else, so it does not run again. */
  let finished: Timestamp | undefined;
  /** How often in a row the store failed. */
  let outages = 0;

  /** Runs a claimed tick while renewing its claim. False when it was cut short, and another instance may run it. */
  async function run(tick: Timestamp, leaseMs: number): Promise<boolean> {
    const execution = new AbortController();
    const cancel = () => execution.abort(overdue.signal.reason);
    overdue.signal.addEventListener("abort", cancel, { once: true });
    let ended = false;
    let renewal: ReturnType<typeof setTimeout>;
    const renew = async () => {
      // A renewal that fails is tried again: while the database is away, nobody else can take the claim either.
      const ours = await store.renew(name, owner).catch(() => true);
      if (ended) {
        return;
      }
      if (ours) {
        renewal = setTimeout(renew, leaseMs / 3);
      } else {
        execution.abort(new Error(`Another instance took over the schedule '${name}'`));
      }
    };
    renewal = setTimeout(renew, leaseMs / 3);
    try {
      await invoke({
        trigger: { scheduledAt: tick },
        signal: execution.signal,
        traceAttributes: { "openknot.scheduler.name": name },
      });
      return true;
    } catch (error) {
      // What was committed is not repeated, and what a stop kept from starting or a cancellation ended is not over.
      const cutShort = execution.signal.aborted || (stopping && InputUnavailableError.is(error));
      return PostCommitError.is(error) || !cutShort;
    } finally {
      ended = true;
      clearTimeout(renewal);
      overdue.signal.removeEventListener("abort", cancel);
    }
  }

  async function record(): Promise<void> {
    if (finished !== undefined) {
      await store.finish(name, finished, owner);
      finished = undefined;
    }
  }

  /** Runs what is due; resolves with the time until something may be due again. */
  async function round(): Promise<number> {
    await record();
    while (!stopping) {
      const { now, lastTick, heldMs } = await store.read(name);
      outages = 0;
      const tick = ticks.latest(now);
      const nextMs = (ticks.next(now) ?? Infinity) - now;
      if (tick === undefined || tick <= lastTick) {
        return nextMs;
      }
      if (heldMs > 0) {
        return Math.min(heldMs, nextMs);
      }
      const leaseMs = await store.claim(name, tick, owner);
      if (leaseMs === undefined) {
        continue;
      }
      if (!stopping && (await run(tick, leaseMs))) {
        finished = tick;
        await record();
      } else {
        await store.release(name, owner);
      }
    }
    return Infinity;
  }

  async function wake(): Promise<void> {
    let waitMs: number;
    try {
      waitMs = await round();
    } catch (error) {
      failures({ error, source: "openknot.scheduler", attributes: { "openknot.scheduler.name": name } });
      waitMs = retryMs(++outages);
    }
    if (!stopping) {
      timer = setTimeout(start, Math.min(waitMs, longestWaitMs));
    }
  }

  let running: Promise<void>;
  function start(): void {
    running = wake();
  }
  start();

  return {
    async release({ signal }) {
      stopping = true;
      clearTimeout(timer);
      const cancel = () => overdue.abort(signal.reason);
      signal.addEventListener("abort", cancel, { once: true });
      if (signal.aborted) {
        cancel();
      }
      await running;
      signal.removeEventListener("abort", cancel);
    },
  };
}
