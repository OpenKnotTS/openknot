# What is guaranteed

## A Unit of Work

- A command runs in a Unit of Work; so does a query, read-only. Guards and the inline `run` of an `expose`, `listener` or `scheduler` run outside one: their writes are not atomic and their `publish()` sends at once.
- Without a bound driver, the default Unit of Work has **no storage transaction**: a rollback discards staged publications but undoes no write. Look for `plug({ port: defaultUnitOfWork, ... })`.
- A rollback covers only writes through the bound transaction. Files, other databases, HTTP calls and `publishNow()` stay.
- Work a handler left running, such as the other calls of a failed `Promise.all`, changes nothing after the rollback: its writes, commands and publications are refused.
- A `failure()` or a throw that leaves the handler rolls everything back. A failed write, or a failed nested handler, does so even when the caller catches or ignores it.
- "Read-only" refuses a nested command and the receipts of managed entities. It does not refuse every write or publication: do not write or publish in a query.

## Publishing

- `publish()` in a Unit of Work is staged: discarded on rollback, delivered in order after the commit. The caller waits for the send, not for the listeners of an ordinary broker or bus.
- A send that fails after the commit rejects the call with `PostCommitError`: **the change is saved although the client sees an error**, and later publications of that Unit of Work are not sent. Flow does not retry it.
- A crash between commit and send loses the message. When it must not be lost, put `@openknot-ts/outbox` in place of the native publisher plug: the record commits with the change and is delivered at least once, in order per outbox. It needs a store plug in the same transaction.
- `ctx.uow.afterCommit(effect)` has the same limits as a send after the commit, and no delivery at all after a crash. `publishNow()` is sent even if the work then rolls back.

## Listening

- A listener's command is its own Unit of Work. Its failure is logged and does not undo the change that published; whether it runs again is decided by the broker or plug. An in-process bus loses it.
- A broker or outbox may deliver twice. Make the listener's work repeatable, as an upsert by a key of the event is, or declare it with `inbox({ name, handler })` of `@openknot-ts/inbox`: the message is recorded in the command's transaction and skipped when it comes again. It covers only what joins that transaction, and needs a store plug; a command that also publishes needs the outbox as well. A Notification takes its id from the event, so it is saved once; the channel may still be handed it twice.
- Until it has run, others see the change without its consequence. If the request rules that out, it belongs in the command.
- A `scheduler` runs every tick its driver delivers; whether ticks may run concurrently is the driver's decision, and a schedule is not a lock.

## Concurrency

- A read in a command, even in its transaction, does not lock. Two callers can both pass a uniqueness or limit check. Keep the check in the operation, which names the refusal, and let a constraint in storage, or `versioned()` on the model, decide the race: the plug throws a typed error for it.
- `versioned()` refuses a lost update of one state with `VersionConflict`. Load the stored state and write it back with its `version`; a reader that drops the field breaks it.
- A plug that can detect a conflict throws its own typed `error()`. Its identity survives to the transport, which maps it.
