# @openknot-ts/sql-inbox

Implements the [`@openknot-ts/inbox`](../../../openknot-capabilities/inbox/README.md) store in plain SQL. Receipts are recorded in the transaction of the application's Unit of Work, so a message and the work it caused commit or roll back together.

## Usage

```ts
import { sqlInbox } from "@openknot-ts/sql-inbox/pg";

export const io = providePlugs([roleWriters, sqlInbox({ transaction })]);
```

`transaction` is the application's [`sqlUnitOfWork()`](../sql-uow/README.md). With Drizzle, use [`@openknot-ts/drizzle-inbox`](../../drizzle/drizzle-inbox/README.md), which runs the same statements.

## API

| Export | Description |
| --- | --- |
| `sqlInbox({ transaction })` from `/pg` and `/sqlite` | The store plug. |
| `sqlInboxOver(dialect, rows)`, `postgres`, `sqlite` | The store over another driver, which runs SQL whose values are `$1`, `$2`, and returns its rows. |

## Table

`openknot_inbox` is created at startup unless it exists, also when several instances start at once. A database role that may not create tables needs it from a migration: its definition is in [src/index.ts](src/index.ts).

## Behavior

- A receipt outside the Unit of Work's transaction fails, and the message is not handled.
- Recording is one `INSERT … ON CONFLICT DO NOTHING` on the key `(consumer, message_id)`. On PostgreSQL it waits for a transaction that is inserting the same key, and holds a connection meanwhile. On SQLite the whole transactions [take turns](../sql-uow/README.md#behavior).
- `received_at` is the database's clock in epoch milliseconds, indexed for `forgetReceived`.

## Tests

[test/sqlite.test.ts](test/sqlite.test.ts) and [test/postgres.integration.ts](test/postgres.integration.ts) run the store's contract, and on PostgreSQL also two deliveries of one message at the same time, simultaneous starts and a role without the right to create tables.

```sh
DATABASE_URL=postgres://user:password@localhost:5432/db pnpm --filter @openknot-ts/sql-inbox test:postgres
```
