# @openknot-ts/outbox

The transactional outbox. A port's publications are stored in the same transaction as the change that published them and delivered through the broker's plug after commit, so a committed event survives a crash, a deploy or a broker outage. Delivery is at least once and strictly ordered per outbox name.

## Usage

Command code is unchanged: it keeps calling `ctx.roleEvents.publish(event)`. The application lists `outbox()` in place of the broker's plug, and a store plug such as [`@openknot-ts/drizzle-outbox`](../../openknot-plugs/drizzle/drizzle-outbox/README.md) supplies `outboxStore`.

```ts
import { drizzleOutbox } from "@openknot-ts/drizzle-outbox/sqlite";
import { outbox } from "@openknot-ts/outbox";

const roleEventsRabbit = rabbitPublisher({ exchange: "roles", routingKey: "role.changed" }, roleEvents);

export const channels = providePlugs([
  outbox({ name: "role-events", plug: roleEventsRabbit }),
]);

export const io = providePlugs([roleReaders, roleWriters, drizzleOutbox({ transaction })]);
```

`plug` is the plug of a [broker](../../openknot-flow/README.md#brokers): its `bind()` returns `send()`, which resolves only once the broker has taken the message, and the `connection`. Any other publisher plug is a type error, and fails startup, since an outbox that cannot tell whether a message was taken would delete it unsent.

## API

| Entry | Export | Description |
| --- | --- | --- |
| `@openknot-ts/outbox` | `outbox({ name, plug, batchSize? })` | Stores the plug's publications and dispatches them. `batchSize` (default 100) bounds one claim. |
| | `outboxControl` | `stuck(attempts, name?)` lists stuck records, `discard(id)` drops one, `deliver(name)` delivers a name again now. |
| | `outboxStore`, `OutboxStore`, `StuckRecord` | The store contract for plugs. |
| `@openknot-ts/outbox/health` | `outboxHealth({ name?, outbox?, attempts?, timeoutMs? })` | Down while a record reached `attempts` (default 5) failed sends, across the store or for one `outbox` name. |

## Delivery

```text
publish(event) → staged → end of beforeCommit: outboxStore.save() in the same transaction → commit
→ the Unit of Work completes: claim → broker.send(message, { messageId: record.id }) → delete the record
```

| Trigger | Action |
| --- | --- |
| a Unit of Work that published commits | delivers its records, older records of the name first |
| startup | delivers what a previous run left |
| a successful delivery | continues with the name's next records |
| a send or the store fails | tries again after 2 seconds, doubling up to 60, for as long as it takes; a success starts over |
| the broker's connection is restored | delivers what an outage left |
| `outboxControl.deliver(name)` | delivers a name now |
| another instance's lease ends | delivers what it claimed, such as a record it was sending when it crashed |
| 30 seconds without records | reads the name again, for what a crashed instance left |
| stop | waits for the send in flight, unless its connection is lost; the rest waits for the next startup |

Each name has one dispatcher with one timer, which always waits for the next of these moments; anything else that starts a delivery replaces it. The dispatcher is built at startup from the broker plug's requirements, so it drains before the broker closes.

## Rules

- The request completes with the commit and never waits for the broker.
- Messages are JSON values; the broker always receives the stored JSON form.
- `messageId` is the record id, in `PublishOptions` and in a listener's trigger metadata. Non-idempotent listeners check it.
- A publication outside a Unit of Work, or outside the store's transaction, fails and rolls back. `publishNow` stores its record at once.
- Names are stable and unique (a duplicate fails startup), and two services sharing a table must not share a name.
- A failed send records the attempt and error and keeps the record in place, holding its name. Nothing skips a record automatically.
- Several instances share the table through claims: one owner per name until its lease ends. The dispatcher renews the claim of the record it sends next and, if another owner took over, goes back to claiming, which waits for that owner's lease to end.
- A send may last as long as its claim. One that the broker has not answered by then is aborted through its `signal` and counts as failed, so another instance that takes the name over does not send beside it. The message leaves again under the same `messageId`.
- Records are ordered by insertion; concurrent transactions on one name become visible in commit order, so order holds for events the application serializes.
- Deliveries run in the dispatcher's own context; each record carries its own trace propagation.
- Event schemas must evolve compatibly: records written before a deploy are delivered after it.

## Store contract

`outboxStore` is a `unit.contract<OutboxStore>()` with `save`, `claim`, `renew`, `heldFor`, `complete`, `attempted`, `release`, `stuck` and `discard`. `save` joins the current Unit of Work's native transaction and rejects outside it; `claim` returns the oldest records of a name and holds it for one owner until the lease ends; `renew` extends the claim and reports whether it is still the owner's; `heldFor` answers in one atomic read, which a round uses whenever a claim comes back empty: `undefined` when the name has no pending record (the round ends), `0` when it has records nobody else holds (claim again, since a lease ended after the claim), and otherwise the milliseconds until the last claim of another owner ends (the dispatcher waits that long). Asked for an owner that holds nothing, it tells how long a claim lasts, which is how the dispatcher limits a send.

## Tests

[test/outbox.test.ts](test/outbox.test.ts) covers commit, rollback, the JSON shape, ordered redelivery, startup recovery, a crashed instance's lease, a lease that changes again while the dispatcher waits for it, the waits between failed sends, an unanswered send, draining on stop, stopping without a connection, duplicate names, health and control.
