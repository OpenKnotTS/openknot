# @openknot-ts/knot-scheduler

Runs each tick of a `scheduler` once, on one of the application's instances. There is nothing to install: the instances agree through the application's own database.

## Usage

```ts
import { drizzleScheduler } from "@openknot-ts/drizzle-scheduler/pg";
import { schedulerPlug } from "@openknot-ts/knot-scheduler";

export const expireInvitations = scheduler({
  schedule: { cron: "0 3 * * *", timeZone: "Europe/Athens" },
  requirements: { expireInvitationsCommand },
  run: (_input, ctx) => ctx.expireInvitationsCommand({ asOf: ctx.trigger.scheduledAt }),
});

export const channels = providePlugs([schedulerPlug({ name: "expire-invitations" }, expireInvitations)]);

export const io = providePlugs([transaction, drizzleScheduler({ transaction })]);
```

The port is an ordinary Flow scheduler: another timer replaces these plugs, not the scheduler or its commands.

## API

| Export | Description |
| --- | --- |
| `schedulerPlug({ name }, scheduler)` | Runs the scheduler's ticks. The last tick is kept under `name`, so it stays the same across deployments and is unique in the application; a duplicate fails the startup. |
| `scheduleStore`, `ScheduleStore`, `ScheduleState` | The store contract, implemented by [`@openknot-ts/drizzle-scheduler`](../../drizzle/drizzle-scheduler/README.md) and, in plain SQL, [`@openknot-ts/sql-scheduler`](../../sql/sql-scheduler/README.md). |

## Ticks

```text
tick is due → one instance claims it → run → record it as the last tick
            → the others wait for the next one
```

- Every moment is read from the database's clock, so instances whose clocks differ agree on what is due.
- The ticks of `{ every }` are counted from 1970-01-01 UTC: every 5 minutes runs at 12:00, 12:05 and so on, and every day at 00:00 UTC. Use a cron expression for another hour or time zone.
- [croner](https://github.com/hexagon/croner) computes the ticks of `{ cron, timeZone }`. A daily one has one tick on the days when the clock changes. An expression that is invalid or never comes fails where the plug is declared.
- A new schedule waits for its next tick. After a change of `schedule` under the same name, a tick of the new one that passed since the last run counts as missed.

| Case | What happens |
| --- | --- |
| A run takes longer than the interval | It keeps its claim and runs alone. The latest tick that passed meanwhile runs after it, the ones before are skipped. |
| No instance was running | The latest tick that was missed runs once, at the next start. |
| A run fails | Flow reports the failure, and the next tick comes. It is not tried again. |
| The instance dies | Another one runs the latest tick, up to 30 seconds later. |
| The application stops | It waits for the run in hand. Past `stopTimeoutMs` the run's `signal` aborts, and another instance runs the tick. |
| The database is away | The failure goes to [`unattendedFailures`](../../../openknot-capabilities/error-reporting/README.md#failures-no-caller-receives), and it is asked again after 2, 4, 8 … 60 seconds. |

**A tick may run again** when its instance dies after the work and before the tick is recorded. An instance that is cut off from the database for more than 30 seconds may also still be running a tick that another one took over; its `signal` aborts once it reaches the database again. Let the command take `scheduledAt` and do only what is left, as `expireInvitations` does.

The instances that share a store are one cluster. Two applications need a database, or a PostgreSQL schema, each.

## Tests

[test/scheduler.test.ts](test/scheduler.test.ts) covers several instances, missed ticks, long runs, failures, a dead instance, a claim taken over, an outage and shutdown. [test/ticks.test.ts](test/ticks.test.ts) covers intervals, cron and the days when the clock changes.
