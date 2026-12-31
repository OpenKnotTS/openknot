# @openknot-ts/drizzle-outbox

Implements the [`@openknot-ts/outbox`](../../../openknot-capabilities/outbox/README.md) store over Drizzle, with the statements of [`@openknot-ts/sql-outbox`](../../sql/sql-outbox/README.md). Records are saved in the transaction of the application's [`drizzleUnitOfWork()`](../drizzle-uow/README.md), so a change and its publications commit or roll back together.

## Usage

```ts
import { drizzleOutbox } from "@openknot-ts/drizzle-outbox/sqlite";

export const io = providePlugs([roleReaders, roleWriters, drizzleOutbox({ transaction })]);
```

## API

`@openknot-ts/drizzle-outbox/sqlite` and `@openknot-ts/drizzle-outbox/pg` each export:

| Export | Description |
| --- | --- |
| `drizzleOutbox({ transaction, requirements?, leaseMs? })` | The store. `transaction` is the application's `drizzleUnitOfWork()` unit; `leaseMs` is a number or `(dependencies) => number`, default 30 seconds. |
| `outboxTable` | The table definition for the application's schema. |

A PostgreSQL pool comes from [`@openknot-ts/postgres-client`](../../postgres/postgres-client/README.md).

## Behavior

- The table is created at startup unless it exists. If Drizzle migrates your database, export `outboxTable` from your schema, so its migrations create it first; `drizzle-kit push` would otherwise drop it.
- A publication outside the Unit of Work's transaction fails. Delivery runs outside any transaction.
- A claim is one `UPDATE … RETURNING`: the oldest records of a name's lane for one owner, unless another owner holds an unexpired claim. On PostgreSQL it runs in a short transaction behind an advisory lock of the lane, so that instances claim it one after the other. Leases follow the database clock.
- `heldFor` is one `SELECT` with one reading of the database clock and the claim's own definition of a held lane, so its answer is consistent with the claim that follows it: `undefined` when the lane has no pending record, `0` when it has some that no other owner holds, otherwise the milliseconds until the last claim of another owner ends (at least 1).
- Before each send the dispatcher renews its claim, which also tells it whether another owner took over.
- Delivered records are deleted; undelivered ones keep their attempt count and last error, and `set_aside_at` once they are set aside.

## Example and tests

`pnpm --filter @openknot-ts/drizzle-outbox example` runs [examples/outbox.ts](examples/outbox.ts): a role and its event committed to SQLite, delivered with its `messageId`.

[test/sqlite.test.ts](test/sqlite.test.ts) covers atomic commits, rollbacks, publications outside the transaction, claims, leases and order. [test/postgres.integration.ts](test/postgres.integration.ts) covers PostgreSQL: four owners racing for the same records, and a caught statement failure that aborts the transaction:

```sh
DATABASE_URL=postgres://user:password@localhost:5432/db pnpm --filter @openknot-ts/drizzle-outbox test:postgres
```
