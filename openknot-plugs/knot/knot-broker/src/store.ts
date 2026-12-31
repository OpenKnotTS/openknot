import { unit } from "@openknot-ts/wire";

/** One running application process: where the others reach it, and the token they must present there. */
export interface BrokerInstance {
  /** New for every process. */
  readonly id: string;
  readonly url: string;
  readonly token: string;
}

export interface BrokerMember extends BrokerInstance {
  /** Milliseconds since the instance last renewed its row, by the database's clock. */
  readonly silentMs: number;
}

/**
 * The database the instances share. No method may join a transaction of the caller: the broker calls them all outside
 * a Unit of Work. The instances that share a store are one cluster.
 */
export interface BrokerStore {
  /** Writes the instance as alive now, whether or not its row exists. */
  join(instance: BrokerInstance): Promise<void>;
  /** Marks the instance alive now. False when its row is gone, since the others took it for dead. */
  renew(id: string): Promise<boolean>;
  members(): Promise<readonly BrokerMember[]>;
  /** Removes instances, and the messages of every instance that has no row. */
  leave(ids: readonly string[]): Promise<void>;
  /** Keeps a message for an instance that cannot be reached over the network. */
  put(instance: string, message: string): Promise<void>;
  /** Removes and returns the instance's oldest messages, in the order they were put. */
  take(instance: string, limit: number): Promise<readonly string[]>;
}

/** Implemented by a store plug over the application's database, such as `@openknot-ts/drizzle-broker`. */
export const brokerStore = unit.contract<BrokerStore>();
