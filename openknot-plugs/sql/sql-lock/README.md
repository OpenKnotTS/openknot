# @openknot-ts/sql-lock

Implements the [lock contract](../../../openknot-capabilities/lock/README.md) in plain SQL over the application's own database, so its instances exclude each other without another server.

## Usage

```ts
import { sqlLock } from "@openknot-ts/sql-lock/pg";

export const io = providePlugs([transaction, sqlLock({ transaction })]);
```

`transaction` is the application's [`sqlUnitOfWork()`](../sql-uow/README.md). With Drizzle, use [`@openknot-ts/drizzle-lock`](../../drizzle/drizzle-lock/README.md), which runs the same statements.

## API

| Export | Description |
| --- | --- |
| `sqlLock({ transaction })` from `/pg` and `/sqlite` | The application's `lock`. |
| `sqlLockOver(dialect, statement)`, `postgres`, `sqlite` | The lock over another driver, which runs SQL whose values are `$1`, `$2`, and returns its rows. |

## Table

`openknot_locks` holds one row for each name. It is created at startup unless it exists, also when several instances start at once. A database role that may not create tables needs it from a migration: its definition is in [src/index.ts](src/index.ts). Each start deletes the names that nobody has locked for a day.

## Behavior

- Acquisition is one statement, so one of several attempts gets the lock. Leases end by the database's clock; nothing renews or polls.
- Tokens grow from holder to holder. The clock in milliseconds is their floor, so they keep growing after a name is deleted, unless the clock was set back.
- The lock works outside the caller's transaction: the others see it at once, and a rollback does not release it.
- On SQLite take the lock before the command that writes, not inside it: an open transaction holds the file, and the lock could not write to it.
- A release that fails goes to [`unattendedFailures`](../../../openknot-capabilities/error-reporting/README.md#failures-no-caller-receives) as `openknot.sql-lock failed`, with the lock's name; the caller still gets the work's result.

## Tests

[test/sqlite.test.ts](test/sqlite.test.ts) and [test/postgres.integration.ts](test/postgres.integration.ts) run the lock's contract, and on PostgreSQL also instances that race for a lock, a lock inside a transaction and a role without the right to create tables.

```sh
DATABASE_URL=postgres://user:password@localhost:5432/db pnpm --filter @openknot-ts/sql-lock test:postgres
```
