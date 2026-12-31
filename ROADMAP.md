# Roadmap

## Execution

1. **Command idempotency.** Use a stable idempotency key, store the command result and return it on retries. Coordinate concurrent retries so the command runs only once for the same key.
2. **Retry policy and deadlines.** Set one deadline across all attempts and cap the number of attempts. Retry only when safe, such as after a confirmed rollback.
3. **Unit of Work savepoints.** Roll back part of the work to a savepoint while keeping the outer transaction open.
4. **Durable workflows.** Persist progress so a workflow can resume after interruption and run compensating steps for work that already completed.
5. **Typed change sets.** Group changes across models with an explicit mapping from each model's changes to its writer.

## Distributed applications, ready to use

In this order:

1. **Scheduler across instances.** Run each tick of a `scheduler` once, on one instance. The database remembers the last tick, since a lock alone would let a slower clock run it again.
2. **`@openknot-ts/stack`.** One module with the infrastructure of a distributed application: database and Unit of Work, broker and outbox, lock and scheduler, HTTP, tRPC and health. It only composes existing packages and takes no options. It exports its parts as groups, so an application can exclude one and list its own instead, or leave the stack out and select every plug itself. Models, commands and listeners stay the same in each case.
3. **Starter project.** The quick-start on top of the stack: set `DATABASE_URL`, then write models and commands.
4. **Replication without Redis.** Keep the caches of all instances coherent through the broker and the database.
