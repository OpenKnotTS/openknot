# @openknot-ts/drizzle-scheduler

Stores the schedules of [`@openknot-ts/knot-scheduler`](../../knot/knot-scheduler/README.md) over Drizzle, with the statements and the table of [`@openknot-ts/sql-scheduler`](../../sql/sql-scheduler/README.md#table).

## Usage

```ts
import { drizzleScheduler } from "@openknot-ts/drizzle-scheduler/pg";

export const io = providePlugs([transaction, drizzleScheduler({ transaction })]);
```

## API

`@openknot-ts/drizzle-scheduler/sqlite` and `@openknot-ts/drizzle-scheduler/pg` each export:

| Export | Description |
| --- | --- |
| `drizzleScheduler({ transaction })` | The scheduler's store. `transaction` is the application's [`drizzleUnitOfWork()`](../drizzle-uow/README.md) unit; the store works outside its transactions. |
| `schedulesTable` | `openknot_schedules`, created at startup unless it exists. If Drizzle migrates your database, export it from your schema; `drizzle-kit push` would otherwise drop it. |

## Tests

[test/sqlite.test.ts](test/sqlite.test.ts) and [test/postgres.integration.ts](test/postgres.integration.ts) run the store's contract.

```sh
DATABASE_URL=postgres://user:password@localhost:5432/db pnpm --filter @openknot-ts/drizzle-scheduler test:postgres
```
