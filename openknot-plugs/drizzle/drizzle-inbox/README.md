# @openknot-ts/drizzle-inbox

Implements the [`@openknot-ts/inbox`](../../../openknot-capabilities/inbox/README.md) store over Drizzle. Receipts are recorded in the transaction of the application's [`drizzleUnitOfWork()`](../drizzle-uow/README.md), so a message and the work it caused commit or roll back together.

## Usage

```ts
import { drizzleInbox, inboxTable } from "@openknot-ts/drizzle-inbox/sqlite";

export const io = providePlugs([roleWriters, drizzleInbox({ transaction })]);
// schema: export { inboxTable } so the application's migrations create `openknot_inbox`
```

## API

`@openknot-ts/drizzle-inbox/sqlite` and `@openknot-ts/drizzle-inbox/pg` each export:

| Export | Description |
| --- | --- |
| `drizzleInbox({ transaction })` | The store plug. `transaction` is the application's `drizzleUnitOfWork()` unit. |
| `inboxTable` | The table definition for the application's schema. |

## Behavior

- A receipt outside the Unit of Work's transaction fails, and the message is not handled.
- Recording is one `INSERT … ON CONFLICT DO NOTHING` on the key `(consumer, message_id)`. On PostgreSQL it waits for a transaction that is inserting the same key, and holds a connection meanwhile.
- `received_at` is the database's clock in epoch milliseconds, indexed for `forgetReceived`.

## Example and tests

`pnpm --filter @openknot-ts/drizzle-inbox example` runs [examples/inbox.ts](examples/inbox.ts): a message delivered twice to SQLite and handled once.

[test/sqlite.test.ts](test/sqlite.test.ts) covers atomic commits, rollbacks, receipts outside the transaction and forgetting. [test/postgres.integration.ts](test/postgres.integration.ts) covers PostgreSQL, with two deliveries of one message at the same time:

```sh
DATABASE_URL=postgres://user:password@localhost:5432/db pnpm --filter @openknot-ts/drizzle-inbox test:postgres
```
