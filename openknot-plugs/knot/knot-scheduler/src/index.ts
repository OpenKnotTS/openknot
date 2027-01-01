import { runSchedule } from "./runner.ts";
import { scheduleStore } from "./store.ts";
import { ticksOf } from "./ticks.ts";
import { unattendedFailures } from "@openknot-ts/error-reporting/wire";
import type { InputPortDefinition, InputResult, Requirements, Scheduler } from "@openknot-ts/flow";
import "@openknot-ts/flow/wire";
import type { Plug } from "@openknot-ts/wire";
import { plug, unit } from "@openknot-ts/wire";

export { scheduleStore } from "./store.ts";
export type { ScheduleState, ScheduleStore } from "./store.ts";

const schedules = unit({ factory: () => new Set<string>() });

const scheduling = { schedules, store: scheduleStore, failures: unattendedFailures };

export interface SchedulerPlugOptions {
  /** Stable across deployments: the last tick is kept under it. Each scheduler of the application has its own. */
  readonly name: string;
}

/** Runs each tick of a scheduler once, on one of the instances that share the store. */
export function schedulerPlug<R extends Requirements, O extends InputResult>(
  options: SchedulerPlugOptions,
  port: Scheduler<R, O>,
): Plug<Scheduler<R, O>, typeof scheduling>;

export function schedulerPlug(
  { name }: SchedulerPlugOptions,
  port: Scheduler<Requirements, InputResult>,
): Plug<InputPortDefinition, typeof scheduling> {
  if (typeof name !== "string" || name.trim().length === 0) {
    throw new TypeError("schedulerPlug() requires a name.");
  }
  const ticks = ticksOf(port.schedule);
  return plug({
    port,
    requirements: scheduling,
    bind: ({ schedules, store, failures, invoke }) => {
      // Two schedulers of one name would skip each other's ticks.
      if (schedules.has(name)) {
        throw new TypeError(`schedulerPlug() name '${name}' is declared more than once.`);
      }
      schedules.add(name);
      return runSchedule({ name, ticks, store, invoke, failures });
    },
  });
}
