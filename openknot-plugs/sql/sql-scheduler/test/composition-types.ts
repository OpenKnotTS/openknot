import { sqlScheduler } from "../src/sqlite.ts";
import { success } from "@openknot-ts/behavior";
import { scheduler } from "@openknot-ts/flow";
import { schedulerPlug } from "@openknot-ts/knot-scheduler";
import type { sqlUnitOfWork } from "@openknot-ts/sql-uow/sqlite";
import { defineApplication, providePlugs, runApplication, unit } from "@openknot-ts/wire";

declare const unitOfWork: ReturnType<typeof sqlUnitOfWork>;

const nightly = scheduler({
  schedule: { cron: "0 3 * * *", timeZone: "Europe/Athens" },
  requirements: {},
  run: () => success(),
});
const transaction = unit({ factory: () => unitOfWork });
const channels = providePlugs([schedulerPlug({ name: "nightly" }, nightly)]);
const io = providePlugs([transaction, sqlScheduler({ transaction })]);

/** An application that lists the plug and a store is complete. */
export const complete = () => runApplication(defineApplication({ inputs: [nightly], modules: [channels, io] }));

export const withoutStore = () =>
  // @ts-expect-error The scheduler's store has no implementation.
  runApplication(defineApplication({ inputs: [nightly], modules: [channels] }));
