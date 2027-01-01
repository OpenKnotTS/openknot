import type { Schedule, Timestamp } from "@openknot-ts/flow";
import { intervalMilliseconds } from "@openknot-ts/flow";
import { Cron } from "croner";

/** The moments of a schedule. Every instance computes the same ones, so a moment identifies a tick. */
export interface Ticks {
  /** The latest tick at a moment or before it. */
  readonly latest: (moment: Timestamp) => Timestamp | undefined;
  /** The first tick after a moment. */
  readonly next: (moment: Timestamp) => Timestamp | undefined;
}

export function ticksOf(schedule: Schedule): Ticks {
  if (schedule.every !== undefined) {
    const every = Math.round(intervalMilliseconds(schedule.every));
    const latest = (moment: Timestamp) => moment - (moment % every);
    return { latest, next: (moment) => latest(moment) + every };
  }
  const cron = new Cron(schedule.cron, { timezone: schedule.timeZone });
  const ticks: Ticks = {
    // The search leaves out the moment that it starts from.
    latest: (moment) => cron.previousRuns(1, new Date(moment + 1))[0]?.getTime(),
    next: (moment) => cron.nextRun(new Date(moment))?.getTime(),
  };
  const now = Date.now();
  if (ticks.latest(ticks.next(now) ?? now) === undefined) {
    throw new TypeError(`The cron expression '${schedule.cron}' has no ticks.`);
  }
  return ticks;
}
