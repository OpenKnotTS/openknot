# @openknot-ts/sql-scheduler

Stores the schedules of [`@openknot-ts/knot-scheduler`](../../knot/knot-scheduler/README.md) in plain SQL, in the application's own database.

## Usage

```ts
import { sqlScheduler } from "@openknot-ts/sql-scheduler/pg";

export const io = providePlugs([transaction, sqlScheduler({ transaction })]);
```

`transaction` is the application's [`sqlUnitOfWork()`](../sql-uow/README.md). With Drizzle, use [`@openknot-ts/drizzle-scheduler`](../../drizzle/drizzle-scheduler/README.md), which runs the same statements.

## API

| Export | Description |
| --- | --- |
| `sqlScheduler({ transaction })` from `/pg` and `/sqlite` | The scheduler's store. |
| `sqlSchedulerOver(dialect, statement)`, `postgres`, `sqlite` | The store over another driver, which runs SQL whose values are `$1`, `$2`, and returns its rows. |

## Table

`openknot_schedules` holds one row for each schedule: its last tick, and the claim of the instance that runs the next one. It is created at startup unless it exists, also when several instances start at once. A database role that may not create tables needs it from a migration: its definition is in [src/index.ts](src/index.ts). The row of a scheduler that was removed or renamed stays, and may be deleted.

A claim is one statement, so one of several instances gets it. It lasts 30 seconds by the database's clock, and its instance renews it every 10. On SQLite a renewal that finds the file held by a command is tried again 10 seconds later, so keep commands well below 30.

## Tests

[test/sqlite.test.ts](test/sqlite.test.ts) and [test/postgres.integration.ts](test/postgres.integration.ts) run the store's contract and several instances of one scheduler, and on PostgreSQL also a role without the right to create tables.

```sh
DATABASE_URL=postgres://user:password@localhost:5432/db pnpm --filter @openknot-ts/sql-scheduler test:postgres
```
