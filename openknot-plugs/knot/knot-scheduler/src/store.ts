import type { Timestamp } from "@openknot-ts/flow";
import { unit } from "@openknot-ts/wire";

/** What the database knows of a schedule, by its own clock. */
export interface ScheduleState {
  readonly now: Timestamp;
  /** The last tick that ran; for a schedule that has not run yet, the moment it was first read. */
  readonly lastTick: Timestamp;
  /** How long the claim of the instance that runs a tick still lasts; `0` when there is none. */
  readonly heldMs: number;
}

/**
 * The database the instances share. No method may join a transaction of the caller, and every moment is of the
 * database's clock, so the clocks of the instances do not matter.
 */
export interface ScheduleStore {
  /** A schedule that is not known yet starts now. */
  read(name: string): Promise<ScheduleState>;
  /**
   * Takes a tick that is later than the last one, unless another claim lasts. Returns for how many milliseconds the
   * claim lasts without a renewal, or undefined when it was not taken.
   */
  claim(name: string, tick: Timestamp, owner: string): Promise<number | undefined>;
  /** Makes the owner's claim last from now. False when another owner took the schedule over. */
  renew(name: string, owner: string): Promise<boolean>;
  /** Records the tick as the last one and ends the claim, if the owner still has it. */
  finish(name: string, tick: Timestamp, owner: string): Promise<void>;
  /** Ends the owner's claim and leaves the tick to another instance. */
  release(name: string, owner: string): Promise<void>;
}

/** Implemented by a store plug over the application's database, such as `@openknot-ts/drizzle-scheduler`. */
export const scheduleStore = unit.contract<ScheduleStore>();
