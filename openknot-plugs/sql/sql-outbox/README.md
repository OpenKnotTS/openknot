# @openknot-ts/sql-outbox

Implements the [`@openknot-ts/outbox`](../../../openknot-capabilities/outbox/README.md) store in plain SQL. Records are saved in the transaction of the application's Unit of Work, so a change and its publications commit or roll back together.

## Usage

```ts
import { sqlOutbox } from "@openknot-ts/sql-outbox/pg";

export const io = providePlugs([roleReaders, roleWriters, sqlOutbox({ transaction })]);
```

`transaction` is the application's [`sqlUnitOfWork()`](../sql-uow/README.md). With Drizzle, use [`@openknot-ts/drizzle-outbox`](../../drizzle/drizzle-outbox/README.md), which runs the same statements.

## API

| Export | Description |
| --- | --- |
| `sqlOutbox({ transaction, requirements?, leaseMs? })` from `/pg` and `/sqlite` | The store. `leaseMs` is a number or `(dependencies) => number`, default 30 seconds. |
| `sqlOutboxOver(dialect, driver)`, `postgres`, `sqlite`, `postgresClaimLock` | The store over another driver, which runs SQL whose values are `$1`, `$2`, and one claim of a lane at a time. |

## Table

`openknot_outbox` is created at startup unless it exists, also when several instances start at once. A database role that may not create tables needs it from a migration: its definition is in [src/index.ts](src/index.ts).

## Behavior

- A publication outside the Unit of Work's transaction fails.
- A claim is one `UPDATE … RETURNING`: the oldest records of a name's lane for one owner, unless another owner holds an unexpired claim. On PostgreSQL it runs in a short transaction of its own behind an advisory lock of the lane, so that instances claim it one after the other.
- Leases follow the database clock.
- Delivered records are deleted; undelivered ones keep their attempt count and last error, and `set_aside_at` once they are set aside.

## Tests

[test/sqlite.test.ts](test/sqlite.test.ts) and [test/postgres.integration.ts](test/postgres.integration.ts) run the store's contract, and on PostgreSQL also racing claims, simultaneous starts and a role without the right to create tables.

```sh
DATABASE_URL=postgres://user:password@localhost:5432/db pnpm --filter @openknot-ts/sql-outbox test:postgres
```
