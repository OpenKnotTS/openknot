# Drizzle plugs

This folder groups independent workspace packages. It has no package manifest, entry point or build output. Plugs over an application-provided Drizzle database.

| Package                                                        | Responsibility                                                       |
| -------------------------------------------------------------- | -------------------------------------------------------------------- |
| [`@openknot-ts/drizzle-writer`](drizzle-writer/README.md) | Generic SQLite and PostgreSQL model writers |
| [`@openknot-ts/drizzle-uow`](drizzle-uow/README.md)               | Native transactions for the Unit of Work, with sessions shared by IO |
| [`@openknot-ts/drizzle-versioning`](drizzle-versioning/README.md) | Optimistic concurrency capability for Drizzle writers        |
| [`@openknot-ts/drizzle-outbox`](drizzle-outbox/README.md) | Outbox records in the Unit of Work transaction, with lease claims, for SQLite and PostgreSQL |
| [`@openknot-ts/drizzle-broker`](drizzle-broker/README.md) | The running instances and their waiting messages for `knot-broker`, for SQLite and PostgreSQL |
| [`@openknot-ts/drizzle-lock`](drizzle-lock/README.md) | Locks across instances, for SQLite and PostgreSQL |
| [`@openknot-ts/drizzle-scheduler`](drizzle-scheduler/README.md) | The last tick of each schedule for `knot-scheduler`, for SQLite and PostgreSQL |
| [`@openknot-ts/drizzle-inbox`](drizzle-inbox/README.md) | Inbox receipts in the Unit of Work transaction, for SQLite and PostgreSQL |

`drizzle-writer` and the capability implementations need the Unit of Work that Flow runs on: create one `drizzleUnitOfWork`, provide it as drizzle-writer's `transaction` contract and bind `defaultUnitOfWork` to that same contract ([wiring](drizzle-writer/README.md)). A second `drizzleUnitOfWork` writes outside the Flow transaction.

Each package owns its dependencies and `src`, `test` and `dist` directories, and each module lists only its own definitions. The workspace, catalog and lockfile live at the repository root.
