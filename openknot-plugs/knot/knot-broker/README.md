# @openknot-ts/knot-broker

Topics and queues between the instances of an application, with nothing to install: the instances find each other through the application's database and talk to each other over HTTP.

- **Topic or broadcast**: every instance's subscribers receive the message. Nothing is stored.
- **Queue**: every queue of a topic receives the event, and one instance runs its listener. The event is stored with the change that published it.

## Usage

```ts
import { drizzleBroker } from "@openknot-ts/drizzle-broker/pg";
import { drizzleOutbox } from "@openknot-ts/drizzle-outbox/pg";
import { broadcastPlug, brokerQueues, topicPlug } from "@openknot-ts/knot-broker";

const { queuePublisher, queueListener } = brokerQueues({
  roles: ["roles.audit", "roles.email"],
});

export const channels = providePlugs([
  // Every subscriber on every instance
  topicPlug({ channel: (key) => `roles:${key.roleId}` }, roleTopic),
  broadcastPlug({ channel: "notices" }, noticeBroadcast),

  // One instance for each queue
  queuePublisher({ topic: "roles", key: (event) => event.roleId }, roleEvents),
  queueListener({ queue: "roles.audit" }, auditRole),
  queueListener({ queue: "roles.email" }, emailRole),
]);

export const io = providePlugs([transaction, drizzleBroker({ transaction }), drizzleOutbox({ transaction })]);
```

The ports are ordinary Flow ports: moving to [`@openknot-ts/rabbitmq`](../../rabbitmq/README.md) or [`@openknot-ts/redis-pubsub`](../../redis/redis-pubsub/README.md) replaces these plugs, not the commands or listeners.

## API

| Export | Description |
| --- | --- |
| `brokerQueues({ [topic]: [queue, …] })` | Declares the queues of each topic. A name that is not declared does not compile. |
| `queuePublisher({ topic, key? }, publisher)` | Stores each event in every queue of the topic. Events of the same `key(event)` run in order, others beside each other; without `key`, all run in order. |
| `queueListener({ queue }, listener)` | Runs a queue's events. An application has at most one listener for a queue. |
| `topicPlug({ channel, capacity? }, topic)` | Delivers a topic. `channel(key)` names the key's channel; `capacity` bounds each subscription's queue (64 by default). |
| `broadcastPlug({ channel, capacity? }, broadcast)` | Delivers a broadcast. |
| `SubscriptionLostError` | Ends the subscriptions of an instance that the others had taken for dead. |
| `brokerStore`, `BrokerStore` | The store contract, implemented by [`@openknot-ts/drizzle-broker`](../../drizzle/drizzle-broker/README.md) and, in plain SQL, [`@openknot-ts/sql-broker`](../../sql/sql-broker/README.md). Queues also need an `outboxStore`, such as [`@openknot-ts/drizzle-outbox`](../../drizzle/drizzle-outbox/README.md) or [`@openknot-ts/sql-outbox`](../../sql/sql-outbox/README.md). The stores create their own tables. |
| `brokerReplicationChannel` from `/replication` | The `replicationChannel` of [`@openknot-ts/replication`](../../../openknot-capabilities/replication/README.md): keeps what every instance holds in memory coherent. |
| `brokerHealth({ name? })` from `/health` | Down while the others take this instance for dead. `outboxHealth({ outbox: "roles.email" })` from `@openknot-ts/outbox/health` reports a queue whose listener keeps failing. |

Messages are JSON values, and every subscriber receives the JSON form, also on the instance that published.

## Configuration

| Variable | Default | Meaning |
| --- | --- | --- |
| `BROKER_HOST` | the machine's first private IPv4 address | The address the broker's endpoint binds. |
| `BROKER_PORT` | `0` | Its port; `0` picks a free one. Set it when a firewall must allow it. |
| `BROKER_URL` | `http://<host>:<port>` | Where the other instances reach the endpoint, when that differs, as behind NAT. |
| `BROKER_HEARTBEAT_MS` | `10000` | How often an instance renews its row; the same on every instance. |

The endpoint is separate from the application's public one, and takes only requests with the instance's token, which is new for each process and known only through the database. The traffic is plain HTTP: keep it on a private network, or name an HTTPS proxy in `BROKER_URL`.

## Instances

```text
start → listen → write the row (URL, token) → read the others → greet them → ready
```

- Each instance renews its row every heartbeat, by the database's clock. One that has been silent for 3.5 heartbeats (35 seconds) is dead: the others remove it and take over its queues.
- An instance that stops says so, and leaves at once.
- While the database is down nobody is removed, and messages keep flowing over HTTP. After it is back, the instances wait 3.5 heartbeats before they remove anyone.
- An instance that was frozen for that long finds its row gone. It joins again and ends its subscriptions with `SubscriptionLostError`, since messages were missed.
- The instances that share a store are one cluster. Two applications need a database, or a PostgreSQL schema, each.

## Topics and broadcasts

```text
publish → this instance's subscribers, now
        → HTTP → each other instance's subscribers
```

- `publish` does not wait for the other instances. Delivery is at most once, without history.
- One request at a time goes to each instance, with everything waiting for it, so the messages of one instance arrive in the order it published them.
- Each message costs a request per instance. With many instances, use Redis.

**An unreachable instance** receives its messages through the database instead:

- A request that fails, or takes longer than 2 seconds, sends the message there. It counts once even when it arrives both ways.
- Both sides log one warning. The instance reads the database every second from then on; the first message can take until its next heartbeat.
- While the database is down, messages for it are lost: only HTTP is left, and it does not reach it.
- HTTP is tried again every heartbeat. Once it works, the stored messages are read first, so the order holds.

## Replication

```text
commit → the ids that changed → every other instance reads them again
```

Unlike a subscriber, a replication can make up for messages that never came: it loads again from the source. The broker tells it to when:

- the others had taken this instance for dead; it reads the source until they have answered its greeting;
- another instance stopped responding, since it may have died between its commit and its message: 3.5 heartbeats later;
- messages for it were lost while both HTTP and the database were down: with the first contact after that.

An instance that alone cannot reach the database keeps answering from its memory, and after 3.5 heartbeats the others stop telling it of changes. `brokerHealth` is down then, and the instance loads again once it reaches the database.

## Queues

```text
publish → a record for each queue, in the transaction of the change → commit
→ this instance's listener, or the one of an instance that has it → success → delete the record
```

- Delivery is at least once: an instance that dies around the commit of its listener leaves the event for another one. Declare the listener with [`inbox({ name, handler })`](../../../openknot-capabilities/inbox/README.md), and its work in the database is done once. A call to another service may still repeat: send it the `messageId`, which every delivery of the event has in common, as its idempotency key. A listener reads it from `trigger`, and `inbox()` gives it to the command through `input`.
- Without a `key`, a queue runs one event at a time, in order, across all instances.
- With a `key`, such as the id of what the event is about, events of the same key run in order and up to 16 of different keys run at once. Each key belongs to one of 16 lanes of the queue, so two keys may share a lane and wait for each other.
- A listener that fails is tried again after 2, 4, 8 … 60 seconds, whichever instance runs it, and holds back the later events of its lane. `trigger.attempt` counts from 1. After 10 failures, about 5 minutes, the event is set aside with an `error` in the logs, and the later ones go on without it.
- `outboxControl` from `@openknot-ts/outbox` lists the failing events and those set aside with `stuck(attempts, queue)`. `retry(id)` runs one again, `discard(id)` drops it. On an instance without the listener, `retry` takes effect within 30 seconds.
- The claim on a record is renewed while its listener runs. If another instance takes the record over, the listener's `signal` aborts.
- A stop waits for the event in hand. Once the application's `stopTimeoutMs` has passed, the listener's `signal` aborts and the event goes to another instance.
- Every event costs two commits, so a queue runs at most a few hundred events a second. For more, use RabbitMQ.
- Queues work between instances that cannot reach each other, since events go through the database.
- A queue without a listener in any instance keeps its events until one starts.
- A publication outside a Unit of Work fails. A queue that has the name of an `outbox()` fails the startup.

## Tests

[test/topics.test.ts](test/topics.test.ts) runs several instances over HTTP: order, a cut network, a crash, a frozen instance, a database outage and the token. [test/replication.test.ts](test/replication.test.ts) covers the memory of the instances, with every way to miss a change. [test/queues.test.ts](test/queues.test.ts) covers queues, keys, retries, events set aside, leases and shutdown. The tests on real databases, with a killed process, are in [`@openknot-ts/drizzle-broker`](../../drizzle/drizzle-broker/README.md).
