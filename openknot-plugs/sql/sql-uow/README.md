# @openknot-ts/sql-uow

Implements Flow's Unit of Work over the transactions of node-postgres or `node:sqlite`, for applications that write their own SQL. The first database access in a Unit of Work opens its transaction, which readers and writers share.

## Usage

```ts
import { defaultUnitOfWork } from "@openknot-ts/flow";
import "@openknot-ts/flow/wire";
import { sqlUnitOfWork } from "@openknot-ts/sql-uow/pg";
import { plug, unit } from "@openknot-ts/wire";

const transaction = unit({
  requirements: { postgres },
  factory: ({ postgres }) => sqlUnitOfWork({ database: postgres }),
});

const unitOfWorkBinding = plug({
  port: defaultUnitOfWork,
  requirements: { transaction },
  bind: ({ transaction }) => transaction,
});

const listRolesBinding = plug({
  port: listRoles,
  requirements: { transaction },
  bind:
    ({ transaction }) =>
    async () =>
      (await (await transaction.current()).query<RoleState>("select id, name, active from roles")).rows,
});
```

`postgres` is the pool of [`@openknot-ts/postgres-client`](../../postgres/postgres-client/README.md). On SQLite, the application says how to connect to its file:

```ts
import { sqlUnitOfWork } from "@openknot-ts/sql-uow/sqlite";
import { DatabaseSync } from "node:sqlite";

const connect = () => new DatabaseSync("app.db", { timeout: 500 });
const transaction = unit({
  requirements: { database },
  factory: ({ database }) => sqlUnitOfWork({ database, connect }),
});
```

`database` is a resource that opens with `connect()` and closes at shutdown.

## API

| Export | Description |
| --- | --- |
| `sqlUnitOfWork({ database })` from `/pg` | The Unit of Work over a `pg.Pool`. SQL runs with `query(text, values)`. |
| `sqlUnitOfWork({ database, connect })` from `/sqlite` | The Unit of Work over a SQLite file. `database` is a `DatabaseSync` that the application closes, and `connect` opens another one for each transaction. SQL runs with `prepare(sql)`. |
| `sqliteUnitOfWork({ database, connect, connectionOf })` from `/sqlite` | The same for sessions that wrap a `DatabaseSync`, as a query builder's do. |
| `await transaction.current()` | The transaction inside a Unit of Work (opening it on first use), the pool or connection outside one. Read it when executing a statement, not at construction. |
| `await transaction.use(work)` | Runs `work` on what `current()` returns. Use it for statements that write outside a command: in a query, or outside a Unit of Work. |
| `await transaction.useDatabase(work)` | As `use`, on the pool or connection, also inside a Unit of Work. |
| `transaction.database` | The provided pool or connection, also inside a Unit of Work. |
| `transaction.session` | The opened transaction, or `undefined` before the first `current()`. |
| `postgresTransaction(pool, work)` from `/pg` | One transaction outside a Unit of Work. |
| `postgresRows`, `sqliteRows` | Run a statement whose values are `$1`, `$2`, and return its rows. |
| `nativeUnitOfWork({ database, transaction, singleWriter? })` | The Unit of Work over another driver: `transaction(work, options)` calls `work` once with a session, and commits or rolls back. With `singleWriter`, write transactions and what `use()` runs take turns. |
| `postgresDialect(tables)`, `sqliteDialect(tables)` | The clock of a database and the statements that create a store's tables. |
| `storeTables(transaction, dialect, rows)` | A resource that creates those tables at startup. |
| `StoreTransactionOf`, `storeTransaction(dependencies)`, `transactionSession(transaction, what)` | What a store takes of the application's Unit of Work, and the session of its transaction, which it rejects without. |

## Behavior

- Work that never calls `current()` opens no transaction and holds no connection.
- On PostgreSQL a failed statement aborts the whole transaction, also when the handler catches the failure. The command then fails with a `UnitOfWorkError` instead of reporting a success that saved nothing.
- On SQLite each transaction has a connection of its own, from `connect`, so nothing that runs outside it gets into it. The connection is closed at the end, which rolls back what was not committed.
- On SQLite a command takes the write lock as its transaction opens, so it cannot fail later because another process wrote in between. SQLite has one writer, and `node:sqlite` blocks its process while it waits for a lock, so the commands of a process, and what `use()` runs, take turns. Work that is cancelled while it waits gives up its turn.
- On SQLite a query takes no write lock. When it writes, as one that publishes to an outbox does, it writes through `use()`: its reading transaction ends, and one that writes begins in its turn.
- On SQLite a command that is writing is refused another Unit of Work that is not nested in it, `useDatabase()` and so a lock: each would wait for the other. Take the lock around the command.
- Give a SQLite file `pragma journal_mode = wal`, so that queries and commands do not lock each other out. Other processes do not take turns with this one: they wait as long as the connection's `timeout`, which is 0 by default, and fail with `database is locked` after it. Set it, and keep it short.
- `:memory:` does not work: each connection would open a database of its own.
- A connection that cannot roll back does not return to the pool.
- Cancellation is checked before the work and before opening the transaction; in-flight SQL is not interrupted.

## Tests

[test/sqlite.test.ts](test/sqlite.test.ts) runs on SQLite files, and [test/postgres.integration.ts](test/postgres.integration.ts) on a real server:

```sh
DATABASE_URL=postgres://user:password@localhost:5432/db pnpm --filter @openknot-ts/sql-uow test:postgres
```
