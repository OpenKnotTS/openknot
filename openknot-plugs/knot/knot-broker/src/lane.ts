import { withSignal } from "./signal.ts";
import type { UnattendedFailures } from "@openknot-ts/error-reporting";
import { InputUnavailableError, PostCommitError } from "@openknot-ts/flow";
import type { ExecutionInvoker, ListenerRequest } from "@openknot-ts/flow";
import type { Logger } from "@openknot-ts/logging";
import type { ClaimedRecord, OutboxStore } from "@openknot-ts/outbox";
import { randomUUID } from "node:crypto";

/** The failures after which an event is set aside, a bit more than five minutes after the first. */
const attemptLimit = 10;

/** The wait after so many failures in a row: 2 seconds, doubling up to a minute. */
export const retryMs = (failures: number): number => Math.min(1_000 * 2 ** failures, 60_000);

type Outcome = "done" | "failed" | "refused" | "lost";

function describe(error: unknown): string {
  return error instanceof Error ? `${error.name}: ${error.message}` : String(error);
}

/** What a queue's lanes run with. */
export interface QueueWork<Message> {
  readonly queue: string;
  readonly store: OutboxStore;
  readonly invoke: ExecutionInvoker<ListenerRequest<Message>, unknown>;
  readonly logger: Logger;
  readonly failures: UnattendedFailures;
}

export interface Lane {
  /** Reads the lane now. */
  readonly wake: () => void;
  /** Stops after the record in hand. */
  readonly stop: () => Promise<void>;
}

/**
 * Runs a lane's records through the queue's listener, one at a time and in order across all instances: one owner holds
 * a lane at a time. A record leaves the store once its listener succeeded. One that fails is tried again and holds back
 * the later ones, until it is set aside. Once `overdue` aborts, the shutdown's limit has passed: the listener is
 * cancelled and its record left to others.
 */
export function runLane<Message>(work: QueueWork<Message>, lane: number, overdue: AbortSignal): Lane {
  const { queue, store, invoke, logger, failures } = work;
  const owner = randomUUID();
  let running: Promise<void> | undefined;
  let requested = false;
  let stopping = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let leaseMs: number | undefined;
  /** How often in a row the store failed. */
  let outages = 0;
  /** The record whose listener succeeded; it is only removed if it comes back because its removal failed. */
  let finished: string | undefined;

  /**
   * Runs work while renewing the claim of its record; the signal aborts once another owner took the record over, and past
   * the shutdown's limit. The claim is then left to end, whether the work ends or not.
   */
  async function holding<T>(id: string, work: (signal: AbortSignal) => Promise<T>): Promise<T> {
    // To any other owner, the store tells how long this claim still lasts.
    leaseMs ??= await store.heldFor(queue, `${owner}:lease`, lane);
    const everyMs = Math.max(100, (leaseMs ?? 0) / 3);
    return withSignal(overdue, async (signal, abort) => {
      let held = true;
      let renewal: ReturnType<typeof setTimeout>;
      const renew = async () => {
        // A renewal that fails is tried again while the lease lasts.
        const ours = await store.renew([id], owner).catch(() => true);
        if (!held || signal.aborted) {
          return;
        }
        if (ours) {
          renewal = setTimeout(renew, everyMs);
        } else {
          abort(new Error(`Another instance took over the record of broker queue '${queue}'`));
        }
      };
      renewal = setTimeout(renew, everyMs);
      try {
        return await work(signal);
      } finally {
        held = false;
        clearTimeout(renewal);
      }
    });
  }

  function handle({ id, message, propagation, attempts }: ClaimedRecord): Promise<Outcome> {
    return holding(id, async (signal) => {
      try {
        await invoke({
          input: message as Message,
          signal,
          trigger: { messageId: id, attempt: attempts + 1 },
          traceAttributes: {
            "messaging.system": "openknot",
            "messaging.destination.name": queue,
            "messaging.operation.name": "process",
            "messaging.operation.type": "process",
            "messaging.message.id": id,
          },
          ...(propagation === undefined ? {} : { propagation }),
        } as ListenerRequest<Message>);
        return "done";
      } catch (error) {
        // The work is committed: running it again would repeat it.
        if (PostCommitError.is(error)) {
          return "done";
        }
        // Intake has closed, so nothing ran, or the shutdown cancelled the listener.
        if (InputUnavailableError.is(error) || overdue.aborted) {
          return "refused";
        }
        if (signal.aborted) {
          return "lost";
        }
        const failures = attempts + 1;
        if (failures < attemptLimit) {
          // The wait is the lane's, in the store: neither another instance nor a new event cuts it short.
          await store.attempted(id, owner, describe(error), retryMs(failures));
        } else {
          await store.setAside(id, owner, describe(error));
          logger.error(`An event failed ${failures} times and was set aside`, {
            "messaging.destination.name": queue,
            "messaging.message.id": id,
          });
        }
        return "failed";
      }
    });
  }

  /**
   * Runs records until none can be claimed; resolves with the time until one can. An empty lane waits for nothing: the
   * queue finds its next record.
   */
  async function drain(): Promise<number | undefined> {
    while (!stopping) {
      const [record] = await store.claim(queue, owner, 1, lane);
      outages = 0;
      if (record === undefined) {
        const held = await store.heldFor(queue, owner, lane);
        if (held === 0) {
          continue;
        }
        return held;
      }
      if (record.id !== finished) {
        const outcome = stopping ? "refused" : await handle(record);
        if (outcome === "refused") {
          await store.release([record.id], owner);
          return undefined;
        }
        if (outcome !== "done") {
          continue;
        }
        finished = record.id;
      }
      await store.complete([record.id]);
    }
    return undefined;
  }

  /** One round after the other while they are requested; no request can arrive between the last check and the end. */
  async function rounds(): Promise<void> {
    let waitMs: number | undefined;
    while (requested && !stopping) {
      requested = false;
      try {
        waitMs = await drain();
      } catch (error) {
        failures({
          error,
          source: "openknot.broker",
          attributes: { "messaging.destination.name": queue },
        });
        waitMs = retryMs(++outages);
      }
    }
    running = undefined;
    if (!stopping && waitMs !== undefined) {
      timer = setTimeout(wake, waitMs);
    }
  }

  function wake(): void {
    if (stopping) {
      return;
    }
    clearTimeout(timer);
    requested = true;
    running ??= rounds();
  }

  return {
    wake,
    async stop() {
      stopping = true;
      clearTimeout(timer);
      await running;
    },
  };
}
