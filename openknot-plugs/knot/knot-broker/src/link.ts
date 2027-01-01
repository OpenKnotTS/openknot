import type { Batch, Delivery, Frame } from "./message.ts";
import type { BrokerInstance } from "./store.ts";

/** Deliveries one request carries at most. */
const batchSize = 256;

export interface Link {
  readonly to: BrokerInstance;
  send(delivery: Delivery): void;
  /** Introduces this instance, which also finds out whether the other one can be reached. */
  greet(): void;
  /** The other instance renewed its row `silentMs` ago. */
  alive(silentMs: number): void;
  /** Resolves once nothing is left to send. */
  settled(): Promise<void>;
  close(): void;
}

/**
 * The way to one other instance: HTTP, one request at a time so that messages keep their order. After a failed request
 * its messages go through the database, until a greeting succeeds; the other instance takes what was stored for it before
 * it answers that greeting, so the messages sent over HTTP afterwards stay behind the stored ones.
 */
export function link(options: {
  readonly to: BrokerInstance;
  readonly self: BrokerInstance;
  /** The other instance ran before this link, so messages for it may be lost already. */
  readonly late: boolean;
  /** Numbers this instance's batches, across all of its links. */
  readonly next: () => number;
  readonly post: (frame: Frame) => Promise<void>;
  /** Stores a batch for the other instance; false when the database did not take it. */
  readonly put: (batch: Batch) => Promise<boolean>;
  /** Runs work in the broker's own context instead of the caller's. */
  readonly detached: <T>(work: () => T) => T;
  /** The instance is alive and yet out of reach, or was and is reached again. */
  readonly onIsolated: (isolated: boolean) => void;
}): Link {
  const { to, self, next, post, put, detached, onIsolated } = options;
  let waiting: Delivery[] = [];
  let greeting = false;
  let closed = false;
  let failedAt: number | undefined;
  let isolated = false;
  let stored = false;
  /** Deliveries were lost, and the other instance does not know. */
  let lost = options.late;
  let running: Promise<void> | undefined;

  const batch = (deliveries: readonly Delivery[]): Batch => ({
    from: self.id,
    number: next(),
    lost,
    deliveries,
  });
  const keep = async (each: Batch): Promise<void> => {
    stored = true;
    lost = !(await put(each));
  };

  async function introduce(): Promise<void> {
    try {
      await post({ kind: "hello", from: self, stored, lost, again: failedAt !== undefined });
      failedAt = undefined;
      stored = false;
      lost = false;
      if (isolated) {
        isolated = false;
        onIsolated(false);
      }
    } catch {
      // An empty batch tells the other instance to read the database often from now on, or that messages were lost.
      if (failedAt === undefined || lost) {
        failedAt ??= performance.now();
        await keep(batch([]));
      }
    }
  }

  async function deliver(deliveries: readonly Delivery[]): Promise<void> {
    const numbered = batch(deliveries);
    if (failedAt === undefined) {
      try {
        await post({ kind: "batch", ...numbered });
        lost = false;
        return;
      } catch {
        failedAt = performance.now();
      }
    }
    if (!closed) {
      await keep(numbered);
    }
  }

  async function run(): Promise<void> {
    while (!closed && (greeting || waiting.length > 0)) {
      if (greeting) {
        greeting = false;
        await introduce();
      } else {
        await deliver(waiting.splice(0, batchSize));
      }
    }
    running = undefined;
  }

  const start = () => {
    if (!closed) {
      running ??= detached(run);
    }
  };

  return {
    to,
    send(delivery) {
      waiting.push(delivery);
      start();
    },
    greet() {
      greeting = true;
      start();
    },
    alive(silentMs) {
      if (failedAt === undefined) {
        return;
      }
      // A dead instance is out of reach as well; only one that renewed its row since then is isolated.
      if (!isolated && silentMs < performance.now() - failedAt) {
        isolated = true;
        onIsolated(true);
      }
      greeting = true;
      start();
    },
    async settled() {
      await running;
    },
    close() {
      closed = true;
      waiting = [];
    },
  };
}
