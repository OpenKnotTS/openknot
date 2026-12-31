# @openknot-ts/drizzle-uow

Implements Flow's Unit of Work over native Drizzle transactions. The first database access in a Unit of Work opens its transaction, which readers and writers share through an async context. The application owns the database and its driver; supported are Drizzle's asynchronous PostgreSQL and MySQL databases, and SQLite through `drizzle-orm/node-sqlite`.

## Usage

```ts
import { drizzleUnitOfWork } from "@openknot-ts/drizzle-uow";
import { defaultUnitOfWork } from "@openknot-ts/flow";
import "@openknot-ts/flow/wire";
import { plug, unit } from "@openknot-ts/wire";

const transaction = unit({
  requirements: { database },
  factory: ({ database }) => drizzleUnitOfWork({ database }),
});

const unitOfWorkBinding = plug({
  port: defaultUnitOfWork,
  requirements: { transaction },
  bind: ({ transaction }) => transaction,
});

const saveRoleBinding = plug({
  port: saveRoleWriter,
  requirements: { transaction },
  bind:
    ({ transaction }) =>
    async (role) => {
      await (await transaction.current()).insert(roles).values(role);
    },
});

const listRolesBinding = plug({
  port: listRoles,
  requirements: { transaction },
  bind:
    ({ transaction }) =>
    async () =>
      (await transaction.current()).select().from(roles),
});
```

`database` is an ordinary Wire resource. The [quick-start](../../../example/quick-start/src/plugs/io/drizzle.ts) and [modular](../../../example/modular/plugs/io/src/drizzle.ts) examples show complete bindings.

## API

| Member | Description |
| --- | --- |
| `drizzleUnitOfWork({ database, transactionConfig? })` | The Unit of Work implementation. `transactionConfig(options)` maps Flow's mode, signal and metadata to the driver's native transaction config. |
| `drizzleUnitOfWork({ database, connect })` from `/sqlite` | The implementation for SQLite. `connect` opens the database again, for one transaction: `() => drizzle({ client: new DatabaseSync("app.db", { timeout: 500 }) })`. |
| `await transaction.current()` | The native transaction inside a Unit of Work (opening it on first use), the database outside one. Read it when executing a query, not at construction. |
| `await transaction.use(work)`, `await transaction.useDatabase(work)` | Run `work` on what `current()` returns, or on the database, also inside a Unit of Work. Use them for statements that write outside a command: on SQLite they take turns with the commands. |
| `transaction.database` | The provided database, also inside a Unit of Work. |
| `transaction.session` | The opened transaction, or `undefined` before the first `current()`. |
| `postgresRows`, and `sqliteRows` from `/sqlite` | Run a statement in plain SQL on a session and return its rows, as the stores of `@openknot-ts/drizzle-*` do. |
| `statement(text, values?)` | A statement in plain SQL, with values as `$1`, `$2`, for the methods of Drizzle that run one: `session.execute(statement("select id from roles where name = $1", [name]))`. |

## Behavior

```text
handler → first transaction.current(): BEGIN → beforeCommit hooks → COMMIT
        → afterCommit hooks → staged effects → staged publications → afterCompletion hooks
```

- Work that never calls `current()` opens no transaction and holds no connection.
- Commit and rollback are `database.transaction()`'s, and on SQLite the connection's. Rollback discards effects and publications; a failure after commit keeps the writes and is reported as `PostCommitError`.
- On PostgreSQL a failed statement aborts the whole transaction, also when the handler catches the failure, and PostgreSQL answers its `COMMIT` with a silent rollback. Before the commit of a command one `select 1` finds this out, and the command fails with a `UnitOfWorkError` instead of reporting a success that saved nothing. To go on after an expected failure, run that statement in a nested `session.transaction()`, a savepoint.
- On SQLite each transaction has a connection of its own, from `connect`, the commands of a process, and what `use()` runs, take turns, and a query takes no write lock. [`@openknot-ts/sql-uow`](../../sql/sql-uow/README.md#behavior) tells why, and what to set on the file.
- Cancellation is checked before the work and before opening the transaction; in-flight SQL is not interrupted.
- Other synchronous drivers are rejected; the driver must await the callback and resolve after commit.
- Flow's read-only mode prevents nested commands; database-level read-only needs driver support.

The catalog pins `drizzle-orm` `1.0.0-rc.5`. See [Drizzle transactions](https://orm.drizzle.team/docs/transactions) for backend options.

## Tests

```sh
pnpm --filter @openknot-ts/drizzle-uow test
```

Real SQLite transactions: lazy opening, commit and rollback, nested sessions, after-commit ordering, cancellation, async-context isolation and read-layer recovery.
