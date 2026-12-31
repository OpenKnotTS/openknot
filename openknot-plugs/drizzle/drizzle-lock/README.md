# @openknot-ts/drizzle-lock

Implements the [lock contract](../../../openknot-capabilities/lock/README.md) over Drizzle, with the statements of [`@openknot-ts/sql-lock`](../../sql/sql-lock/README.md), whose [behavior](../../sql/sql-lock/README.md#behavior) it shares.

## Usage

```ts
import { drizzleLock } from "@openknot-ts/drizzle-lock/pg";

export const io = providePlugs([transaction, drizzleLock({ transaction })]);
```

## API

`@openknot-ts/drizzle-lock/sqlite` and `@openknot-ts/drizzle-lock/pg` each export:

| Export | Description |
| --- | --- |
| `drizzleLock({ transaction })` | The application's `lock`. `transaction` is its [`drizzleUnitOfWork()`](../drizzle-uow/README.md) unit; the lock works outside its transactions. |
| `locksTable` | `openknot_locks`, created at startup unless it exists. If Drizzle migrates your database, export it from your schema; `drizzle-kit push` would otherwise drop it. |

## Tests

[test/sqlite.test.ts](test/sqlite.test.ts) and [test/postgres.integration.ts](test/postgres.integration.ts) run the lock's contract.

```sh
DATABASE_URL=postgres://user:password@localhost:5432/db pnpm --filter @openknot-ts/drizzle-lock test:postgres
```
