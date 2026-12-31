# @openknot-ts/sql-broker

Implements the [`@openknot-ts/knot-broker`](../../knot/knot-broker/README.md) store in plain SQL: which instances of the application are running, and the messages of those that cannot be reached over the network.

## Usage

```ts
import { sqlBroker } from "@openknot-ts/sql-broker/pg";
import { sqlOutbox } from "@openknot-ts/sql-outbox/pg";

export const io = providePlugs([transaction, sqlBroker({ transaction }), sqlOutbox({ transaction })]);
```

`transaction` is the application's [`sqlUnitOfWork()`](../sql-uow/README.md). Queues also need the store of [`@openknot-ts/sql-outbox`](../sql-outbox/README.md). With Drizzle, use [`@openknot-ts/drizzle-broker`](../../drizzle/drizzle-broker/README.md), which runs the same statements.

## API

| Export | Description |
| --- | --- |
| `sqlBroker({ transaction })` from `/pg` and `/sqlite` | The store. It uses the database of `transaction`, outside its transactions. |
| `sqlBrokerOver(dialect, statement)`, `postgres`, `sqlite` | The store over another driver: `statement(database, text, values)` runs SQL whose values are `$1`, `$2`, and returns its rows. |

## Tables

`openknot_instances` and `openknot_instance_messages` are created at startup unless they exist, also when several instances start at once. A database role that may not create tables needs them from a migration: their definitions are in [src/index.ts](src/index.ts).

## Behavior

- Each instance runs two small statements every heartbeat, and reads its waiting messages.
- An instance's silence is measured by the database's clock.
- Removing an instance removes its messages.
- SQLite is for processes on one machine that share the file. `node:sqlite` blocks its process while it waits for a lock, so give the connections a short `timeout`.

## Tests

[test/sqlite.test.ts](test/sqlite.test.ts) and [test/postgres.integration.ts](test/postgres.integration.ts) run the store's contract, and on PostgreSQL also simultaneous starts and a role without the right to create tables. Delivery between processes is tested in [`@openknot-ts/drizzle-broker`](../../drizzle/drizzle-broker/README.md).

```sh
DATABASE_URL=postgres://user:password@localhost:5432/db pnpm --filter @openknot-ts/sql-broker test:postgres
```
