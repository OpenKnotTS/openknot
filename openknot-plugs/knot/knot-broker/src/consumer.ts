import type { Lane, QueueWork } from "./lane.ts";
import { retryMs, runLane } from "./lane.ts";
import type { CancellationOptions } from "@openknot-ts/wire";
import { AsyncLocalStorage } from "node:async_hooks";

/** How often an idle queue is read, for what an instance that crashed or could not say so left in it. */
const idleMs = 30_000;

export interface Consumer {
  /** Reads a lane now, or every lane that has a record. */
  readonly wake: (lane?: number) => void;
  /** Stops after the records in hand; once the signal aborts, their listeners are cancelled. */
  readonly release: (options: CancellationOptions) => Promise<void>;
}

/** Runs a queue: each lane that has records on its own, beside the others. */
export function consumeQueue<Message>(work: QueueWork<Message>): Consumer {
  const { queue, store, failures } = work;
  // A commit wakes the consumer from the request that made it; the listeners run in the consumer's own context.
  const detached = AsyncLocalStorage.snapshot();
  const overdue = new AbortController();
  const lanes = new Map<number, Lane>();
  /** How often in a row the store failed. */
  let outages = 0;
  let stopping = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let reading: Promise<void> = Promise.resolve();

  function run(number: number): void {
    let lane = lanes.get(number);
    if (lane === undefined) {
      lane = runLane(work, number, overdue.signal);
      lanes.set(number, lane);
    }
    lane.wake();
  }

  /** Finds the lanes that have records, then waits for the next time to look. */
  async function read(): Promise<void> {
    if (stopping) {
      return;
    }
    clearTimeout(timer);
    let waitMs = idleMs;
    try {
      const found = await store.lanes(queue);
      outages = 0;
      if (!stopping) {
        found.forEach(run);
      }
    } catch (error) {
      failures({ error, source: "openknot.broker", attributes: { "messaging.destination.name": queue } });
      waitMs = retryMs(++outages);
    }
    if (!stopping) {
      timer = setTimeout(wake, waitMs);
    }
  }

  function wake(lane?: number): void {
    if (stopping) {
      return;
    }
    detached(() => {
      if (lane === undefined) {
        reading = reading.then(read);
      } else {
        run(lane);
      }
    });
  }

  return {
    wake,
    async release({ signal }) {
      stopping = true;
      clearTimeout(timer);
      const cancel = () => overdue.abort(signal.reason);
      signal.addEventListener("abort", cancel, { once: true });
      if (signal.aborted) {
        cancel();
      }
      await Promise.all([reading, ...[...lanes.values()].map((lane) => lane.stop())]);
      signal.removeEventListener("abort", cancel);
    },
  };
}
