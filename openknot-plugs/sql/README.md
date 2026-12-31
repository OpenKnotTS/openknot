# SQL plugs

This folder groups independent workspace packages. It has no package manifest, entry point or build output. Plugs in plain SQL over the application's own `pg` pool or SQLite file, without an ORM.

| Package | Responsibility |
| --- | --- |
| [`@openknot-ts/sql-uow`](sql-uow/README.md) | Native transactions for the Unit of Work |
| [`@openknot-ts/sql-outbox`](sql-outbox/README.md) | Outbox records in the Unit of Work transaction, with lease claims |
| [`@openknot-ts/sql-inbox`](sql-inbox/README.md) | Inbox receipts in the Unit of Work transaction |
| [`@openknot-ts/sql-broker`](sql-broker/README.md) | The running instances and their waiting messages for `knot-broker` |
| [`@openknot-ts/sql-lock`](sql-lock/README.md) | Locks across instances, with leases and fencing tokens |

`sql-outbox`, `sql-inbox`, `sql-broker` and `sql-lock` create their own tables at startup. `drizzle-uow`, `drizzle-outbox`, `drizzle-inbox`, `drizzle-broker` and `drizzle-lock` among the [Drizzle plugs](../drizzle/README.md) run on these packages.
