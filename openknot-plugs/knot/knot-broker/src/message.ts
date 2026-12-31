import type { BrokerInstance } from "./store.ts";

/** What one instance tells another: a message of a channel, in its JSON form, or that a lane of a queue has a new record. */
export type Delivery =
  | { readonly channel: string; readonly text: string }
  | { readonly queue: string; readonly lane: number };

/** An instance numbers its batches, so one that arrives both over HTTP and through the database counts once. */
export interface Batch {
  readonly from: string;
  readonly number: number;
  readonly deliveries: readonly Delivery[];
}

export type Frame =
  /** `stored` when the sender left messages in the database, to be read before those it sends from now on. */
  | { readonly kind: "hello"; readonly from: BrokerInstance; readonly stored: boolean }
  | { readonly kind: "bye"; readonly from: string }
  | ({ readonly kind: "batch" } & Batch);

/** The JSON form every subscriber receives. JSON writes NaN and Infinity as null, which would change the message. */
export function encode(message: unknown): string {
  const text = JSON.stringify(message, (_key, value: unknown) => {
    if (typeof value === "number" && !Number.isFinite(value)) {
      throw new TypeError("Broker messages must be JSON values");
    }
    return value;
  }) as string | undefined;
  if (text === undefined) {
    throw new TypeError("Broker messages must be JSON values");
  }
  return text;
}
