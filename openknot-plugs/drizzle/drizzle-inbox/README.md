# @openknot-ts/drizzle-inbox

Implements the [`@openknot-ts/inbox`](../../../openknot-capabilities/inbox/README.md) store over Drizzle, with the statements of [`@openknot-ts/sql-inbox`](../../sql/sql-inbox/README.md). Receipts are recorded in the transaction of the application's [`drizzleUnitOfWork()`](../drizzle-uow/README.md), so a message and the work it caused commit or roll back together.

## Usage

```ts
import { drizzleInbox } from "@openknot-ts/drizzle-inbox/sqlite";

export const io = providePlugs([roleWriters, drizzleInbox({ transaction })]);
```

## API

`@openknot-ts/drizzle-inbox/sqlite` and `@openknot-ts/drizzle-inbox/pg` each export:

| Export | Description |
| --- | --- |
| `drizzleInbox({ transaction })` | The store plug. `transaction` is the application's `drizzleUnitOfWork()` unit. |
| `inboxTable` | The table definition for the application's schema. |

## Behavior

- The table is created at startup unless it exists. If Drizzle migrates your database, export `inboxTable` from your schema, so its migrations create it first; `drizzle-kit push` would otherwise drop it.
- A receipt outside the Unit of Work's transaction fails, and the message is not handled.
- Recording is one `INSERT … ON CONFLICT DO NOTHING` on the key `(consumer, message_id)`. On PostgreSQL it waits for a transaction that is inserting the same key, and holds a connection meanwhile. On SQLite the whole transactions [take turns](../drizzle-uow/README.md#behavior).
- `received_at` is the database's clock in epoch milliseconds, indexed for `forgetReceived`.

## Example and tests

`pnpm --filter @openknot-ts/drizzle-inbox example` runs [examples/inbox.ts](examples/inbox.ts): a message delivered twice to SQLite and handled once.

[test/sqlite.test.ts](test/sqlite.test.ts) and [test/postgres.integration.ts](test/postgres.integration.ts) run the store's contract, and check that the schema's table is the one the store creates:

```sh
DATABASE_URL=postgres://user:password@localhost:5432/db pnpm --filter @openknot-ts/drizzle-inbox test:postgres
```
