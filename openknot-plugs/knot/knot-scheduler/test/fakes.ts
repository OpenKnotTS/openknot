import type { ScheduleStore } from "../src/index.ts";
import { scheduleStore } from "../src/index.ts";
import type { UnattendedFailure } from "@openknot-ts/error-reporting";
import { unattendedFailures } from "@openknot-ts/error-reporting/wire";
import { composeModule, defineApplication, runApplication, unit } from "@openknot-ts/wire";
import { setTimeout as sleep } from "node:timers/promises";

/** A store the instances of a test share, with claims as short as the test needs. */
export function memorySchedules(leaseMs = 1_000) {
  const rows = new Map<string, { lastTick: number; owner: string; expires: number }>();
  /** The methods that fail, as during an outage of the database. */
  const down = new Set<keyof ScheduleStore>();
  const answer = <T>(method: keyof ScheduleStore, work: () => T): T => {
    if (down.has(method)) {
      throw new Error(`Database unavailable: ${method}`);
    }
    return work();
  };
  const owned = (name: string, owner: string) => {
    const row = rows.get(name);
    return row?.owner === owner ? row : undefined;
  };
  const store: ScheduleStore = {
    read: async (name) =>
      answer("read", () => {
        const now = Date.now();
        const row = rows.get(name) ?? { lastTick: now, owner: "", expires: 0 };
        rows.set(name, row);
        return { now, lastTick: row.lastTick, heldMs: Math.max(0, row.expires - now) };
      }),
    claim: async (name, tick, owner) =>
      answer("claim", () => {
        const row = rows.get(name);
        if (row === undefined || row.lastTick >= tick || row.expires > Date.now()) {
          return undefined;
        }
        Object.assign(row, { owner, expires: Date.now() + leaseMs });
        return leaseMs;
      }),
    renew: async (name, owner) =>
      answer("renew", () => {
        const row = owned(name, owner);
        if (row !== undefined) {
          row.expires = Date.now() + leaseMs;
        }
        return row !== undefined;
      }),
    finish: async (name, tick, owner) =>
      answer("finish", () => void Object.assign(owned(name, owner) ?? {}, { lastTick: tick, expires: 0 })),
    release: async (name, owner) =>
      answer("release", () => void Object.assign(owned(name, owner) ?? {}, { expires: 0 })),
  };
  return { store, rows, down };
}

/** Starts one application instance and keeps the failures that nobody received. */
export async function instance(definitions: readonly object[], store: ScheduleStore, stopTimeoutMs = 5_000) {
  const failures: UnattendedFailure[] = [];
  const app = await runApplication(
    defineApplication({
      modules: [
        composeModule({
          providers: [
            ...definitions,
            unit({ provides: scheduleStore, factory: () => store }),
            unit({ provides: unattendedFailures, factory: () => (failure) => void failures.push(failure) }),
          ].map((source) => ({ source })) as never,
        }),
      ],
    }),
    { stopOn: [], env: { LOG_LEVEL: "fatal" }, stopTimeoutMs },
  );
  return { app, failures };
}

export async function until(reached: () => boolean): Promise<void> {
  while (!reached()) {
    await sleep(5);
  }
}
