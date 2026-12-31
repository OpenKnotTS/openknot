# @openknot-ts/inbox

The transactional inbox. A listener's messages are recorded in the same transaction as the work of its command, so a message that is delivered again, by a broker or by the [outbox](../outbox/README.md), is handled once.

## Usage

`inbox({ name, handler })` takes the place of `listener({ handler })`. It is a listener, so a plug binds it as any other, and a store plug, [`@openknot-ts/drizzle-inbox`](../../openknot-plugs/drizzle/drizzle-inbox/README.md) or [`@openknot-ts/sql-inbox`](../../openknot-plugs/sql/sql-inbox/README.md), records its messages.

```ts
import { drizzleInbox } from "@openknot-ts/drizzle-inbox/pg";
import { inbox } from "@openknot-ts/inbox";

export const onRoleChanged = inbox({ name: "role-notifier", handler: notifyRoleChanged });

export const channels = providePlugs([rabbitListener({ queue: "role-notifier" }, onRoleChanged)]);

export const io = providePlugs([roleWriters, drizzleInbox({ transaction })]);
```

A command that needs the message's id takes it in its input, as the idempotency key of a call to another service:

```ts
export const onOrderPlaced = inbox({
  name: "billing",
  handler: chargeOrder,
  input: (order: OrderPlaced, { messageId }) => ({ orderId: order.id, idempotencyKey: messageId }),
});
```

## API

| Export | Description |
| --- | --- |
| `inbox({ name, handler })` | A listener that handles each message once, by one command. `name` is also its `tag`. |
| `inbox({ name, handler, input })` | `input(message, { messageId, attempt })` makes the command's input. |
| `forgetReceived` | A writer that removes the receipts recorded before a `Timestamp`. |
| `inboxWriters`, `recordReceived`, `Receipt` | The store contract for plugs. |

## Delivery

```text
message → begin → record (name, messageId) → command → commit both
```

| Delivery | Outcome |
| --- | --- |
| of a message already handled | the command does not run; the delivery succeeds, so the broker drops the message |
| whose command fails | the receipt rolls back with the work; the next delivery is handled |
| at the same time as another of the same message | waits for the other: skipped once it commits, handled once it rolls back |

## Rules

- Every delivery needs the `messageId` of its trigger, the same each time the message is sent; one without it, or with an empty one, fails. The outbox sends the id of its record. A publisher that is called again without an id sends another message.
- Names are stable across deployments and unique, since receipts are kept under them; a duplicate fails the startup. Each consumer of a message has an inbox of its own, and instances of one application share it.
- It covers what joins the transaction, and runs in the Unit of Work that the command declares. An email or an HTTP call of the command may still be repeated: hand it to a publisher behind the outbox.
- The inbox works without an [outbox](../outbox/README.md): it keeps a message from being handled twice, not a publication from being lost. A command's plain publisher sends after the commit, and when that fails or the process stops in between, the message counts as handled and nothing sends the publication again. Put a publication that must not be lost behind the outbox, which stores it in the same transaction.
- A skipped message is logged at `debug`.

## Old receipts

A receipt is needed for as long as its message may come again, also from a dead-letter queue, which only the application knows. It removes the older ones on a schedule of its own:

```ts
const forgetOldMessages = scheduler({
  schedule: { every: { days: 1 } },
  requirements: { forgetReceived },
  run: async (_input, ctx) => {
    await ctx.forgetReceived(ctx.trigger.scheduledAt - 30 * 24 * 60 * 60 * 1000);
    return success();
  },
});
```

## Store contract

A store plug binds `inboxWriters`. `recordReceived` inserts a receipt in the current Unit of Work's native transaction and rejects outside one; it answers false when a committed receipt exists, and waits for a transaction that is recording the same one. `forgetReceived` removes the receipts recorded before a moment, by the database's clock.

## Tests

[test/inbox.test.ts](test/inbox.test.ts) covers repeated messages, two inboxes of one message, failure and redelivery, a missing or empty `messageId`, the command's input, a Unit of Work of the command's own, forgotten receipts and duplicate names.
