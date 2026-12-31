# @openknot-ts/drizzle-broker

Implements the [`@openknot-ts/knot-broker`](../../knot/knot-broker/README.md) store over Drizzle, with the statements of [`@openknot-ts/sql-broker`](../../sql/sql-broker/README.md): which instances of the application are running, and the messages of those that cannot be reached over the network.

## Usage

```ts
import { drizzleBroker } from "@openknot-ts/drizzle-broker/pg";

export const io = providePlugs([transaction, drizzleBroker({ transaction }), drizzleOutbox({ transaction })]);
```

## API

`@openknot-ts/drizzle-broker/sqlite` and `@openknot-ts/drizzle-broker/pg` each export:

| Export | Description |
| --- | --- |
| `drizzleBroker({ transaction })` | The store. `transaction` is the application's [`drizzleUnitOfWork()`](../drizzle-uow/README.md) unit; the broker uses its database, outside its transactions. |
| `instancesTable` | `openknot_instances`: one row for each running instance, with the token of its endpoint. |
| `instanceMessagesTable` | `openknot_instance_messages`: messages waiting for unreachable instances. |

## Behavior

- The tables are created at startup unless they exist. If Drizzle migrates your database, export both from your schema, so its migrations create them first; `drizzle-kit push` would otherwise drop them.
- Each instance runs two small statements every heartbeat, and reads its waiting messages.
- An instance's silence is measured by the database's clock.
- Removing an instance removes its messages.
- SQLite is for processes on one machine that share the file. `node:sqlite` blocks its process while it waits for a lock, so give the connections a short `timeout`.

## Tests

[test/sqlite.test.ts](test/sqlite.test.ts) and [test/postgres.integration.ts](test/postgres.integration.ts) run the same scenarios: the store, delivery between three processes, a killed process whose event runs on another one, and an [inbox](../drizzle-inbox/README.md) whose process dies just before or just after its commit.

```sh
DATABASE_URL=postgres://user:password@localhost:5432/db pnpm --filter @openknot-ts/drizzle-broker test:postgres
```
