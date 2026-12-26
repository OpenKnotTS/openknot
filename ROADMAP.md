# Roadmap

1. **Transactional inbox for listeners.** Record the `messageId` in the same transaction as the business writes so redelivery skips messages the listener has already processed.
2. **Command idempotency.** Use a stable idempotency key, store the command result and return it on retries. Coordinate concurrent retries so the command runs only once for the same key.
3. **Retry policy and deadlines.** Set one deadline across all attempts and cap the number of attempts. Retry only when safe, such as after a confirmed rollback.
4. **Unit of Work savepoints.** Roll back part of the work to a savepoint while keeping the outer transaction open.
5. **Durable workflows.** Persist progress so a workflow can resume after interruption and run compensating steps for work that already completed.
6. **Typed change sets.** Group changes across models with an explicit mapping from each model's changes to its writer.
