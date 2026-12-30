# @openknot-ts/rabbitmq

RabbitMQ listeners and publishers for Flow ports, over `rabbitmq-client`. Declare the topology once; the bindings it returns are typed by it and manage the connection, topology, confirms, JSON framing and draining.

## Usage

```ts
import { rabbitTopology } from "@openknot-ts/rabbitmq";

export const { rabbitListener, rabbitPublisher } = rabbitTopology({
  exchanges: [{ exchange: "roles", type: "topic", durable: true }],
  queues: [
    {
      queue: "roles.audit",
      durable: true,
      arguments: { "x-dead-letter-exchange": "", "x-dead-letter-routing-key": "roles.audit.failed" },
    },
    { queue: "roles.audit.failed", durable: true },
  ],
  routes: [{ exchange: "roles", routingKey: "role.created" }],
  queueBindings: [{ exchange: "roles", queue: "roles.audit", routingKey: "role.*" }],
});
```

```ts
const consuming = rabbitListener({ queue: "roles.audit" }, roleCreated);
const publishing = rabbitPublisher({ exchange: "roles", routingKey: "role.created" }, roleEvents);

export const application = defineApplication({
  modules: [flow, providePlugs([consuming, publishing])],
});
```

`roleCreated` is an ordinary Flow listener and `roleEvents` an ordinary publisher. Only selected bindings start: a publisher-only application starts no consumer. Listeners and publishers use separate connections, each opened only when a selected binding needs it: a broker under a memory or disk alarm stops reading from every connection that publishes, and a consumer that shared one could not acknowledge.

When each deployment names its own queues, declare the topology from [`config`](../../openknot-wire/README.md) and select by the same settings:

```ts
const queues = config({
  ROLES_QUEUE: z.string().min(1),
  ROLES_TTL_MS: z.coerce.number().default(600_000),
  ROLES_DEAD_LETTERS: z.string(),
});

const { rabbitListener, rabbitPublisher } = rabbitTopology({
  requirements: { queues },
  declare: ({ queues }) => ({
    exchanges: [],
    queues: [
      {
        queue: queues.ROLES_QUEUE,
        arguments: { "x-message-ttl": queues.ROLES_TTL_MS, "x-dead-letter-exchange": queues.ROLES_DEAD_LETTERS },
      },
    ],
    routes: [{ exchange: "", routingKey: queues.ROLES_QUEUE }],
  }),
});

const consuming = rabbitListener(({ queues }) => ({ queue: queues.ROLES_QUEUE, concurrency: 1 }), roleCreated);
const publishing = rabbitPublisher(roleEvents);
```

## API

`rabbitTopology({ exchanges, queues, routes, queueBindings?, exchangeBindings?, connection? })`, or `rabbitTopology({ requirements, declare, connection? })` with `declare` returning the same declaration, returns:

| Member | Description |
| --- | --- |
| `rabbitListener(config?, listener)` | A listener binding. `config` names the queue (optional with one queue) and native consumer fields: `qos`, `concurrency`, `consumerTag`, `exclusive`, a Standard Schema `schema`, `retryDelaysMs` and `deadLetter` ([failures](#failures)). |
| `rabbitPublisher(config?, publisher)` | A publisher binding, which is a [broker](../../openknot-flow/README.md#brokers): `outbox()` takes it as it is. `config` names the route (optional with one route), `properties` (AMQP fields or a function of the message), native `publisher` options such as `maxAttempts`, `confirmTimeoutMs`, and `configure(publisher)` for native setup and events. |
| `rabbitHealthCheck({ name?, timeoutMs? })` | Up while every connection the selected bindings opened is ready; down while one is lost or blocked by the broker. It opens none itself. |
| `rabbitConnection.publishing`, `rabbitConnection.consuming` | Each connection as a `ConnectionWatch`. It is lost while the broker blocks it as well. |
| `rabbitNativeConnection.publishing`, `rabbitNativeConnection.consuming` | The native connection references. |

Package exports: `rabbitTopology`, `rabbit` (the default connections), `rabbitClient({ requirements?, create, startupTimeoutMs? })`, `rabbitErrors`, `rabbitConnectionOf(connection)`.

Queue names, exchanges and routes are inferred as literals: unknown names and a routing key of another exchange fail compilation. `routes` is the publish contract; binding keys such as `role.*` are subscription patterns. The default exchange `""` needs no declaration and routes to a declared queue.

With `declare`, the `config` of each binding is a function of the same requirements. The names are known only at startup, so an invalid declaration or selection fails startup instead of the definition; a missing variable stops the application before it connects.

## Configuration

| Variable | Default |
| --- | --- |
| `RABBITMQ_URL` | Required `amqp://` or `amqps://` URL |
| `RABBITMQ_STARTUP_TIMEOUT_MS` | `10000`; past it startup fails, with the connection's last error as `cause` |
| `RABBITMQ_HEARTBEAT_SECONDS` | `60`; `0` disables heartbeats |
| `RABBITMQ_ACQUIRE_TIMEOUT_MS` | `20000` |

These belong to the default `rabbit` connections. Another client uses its own config; `create` runs once for each connection, consuming and publishing:

```ts
import { Connection } from "rabbitmq-client";

const settings = config({ BUS_URL: z.url(), BUS_NAME: z.string() });

const connection = rabbitClient({
  requirements: { settings },
  create: ({ settings }) =>
    new Connection({
      url: settings.BUS_URL,
      connectionName: settings.BUS_NAME,
      maxChannels: 128,
      tls: { servername: "broker.internal" },
    }),
});

const bindings = rabbitTopology({ connection, exchanges, queues, routes });
```

## Delivery

- Startup: connections ready, topology declared (durable by default), publishers, then consumers. A broker refusal fails startup. Each connection applies the declarations, and again on native reconnection; an `exclusive` queue belongs to the consuming connection and is declared only there.
- `Connected to RabbitMQ for consuming`, or `publishing`, is logged at startup, `RabbitMQ blocked the publishing connection` when the broker blocks it, and `RabbitMQ publishing connection restored` after each outage or block.
- A delivery is acknowledged after the whole Flow execution: handler, Unit of Work, hooks, effects and confirmed publications.
- Publications are JSON, persistent, confirmed and mandatory: an unroutable message or a negative confirm rejects the call. One send attempt by default.
- A publication waits at most `confirmTimeoutMs`, 20 seconds by default. While the broker blocks the connection nothing is written, so a publication that reaches the limit there was not sent; one that was written without a confirm may still be delivered. Cancelling its `signal` ends the wait only when no answer can come: before it is written, or once the connection is lost.
- The `messageId` is the one given to `publish(message, { messageId })`, such as the outbox's, or else a new one.
- Unreturnable failures (connection errors, topology recovery, and deliveries that fail to decode before reaching Flow, with the queue and message id; a connection error names its connection in `openknot.rabbitmq.connection`) go to `rabbitErrors`, which hands each to [`unattendedFailures`](../../openknot-capabilities/error-reporting/README.md#failures-no-caller-receives): logged as `openknot.rabbitmq failed` and reported when a reporter is bound. Rebind `rabbitErrors` with `unit({ provides: rabbitErrors, factory })` to handle them elsewhere. A listener's own failures are logged and reported once by Flow.
- Shutdown stops intake, drains admitted deliveries, closes publishers after outstanding confirms, then the connections. While the broker is out of reach it waits for the admitted deliveries only. A blocked connection is closed at once, since the broker answers nothing on it, and one that stops answering when the application's `stopTimeoutMs` passes.
- With tracing, publications create producer spans and propagate only the configured fields; the actor never enters headers.
- In rabbitmq-client 5.0.5 the declared `onReturn` publisher option is unused; listen with `configure: (publisher) => publisher.on("basic.return", handler)`.

## Failures

| Failure | The delivery |
| --- | --- |
| The execution fails before its commit | Retried after 1, 2, 4, 8 and 16 seconds, then rejected to the queue's dead-letter exchange. Every try runs the whole Flow execution, which logs and reports its own failure. |
| It cannot be decoded, or its `schema` refuses it | Rejected to the dead-letter exchange at once. |
| The execution fails after its commit | Acknowledged, so committed work does not repeat. |
| The application stops, or loses the channel, before the next retry | Returned to the queue. |

- `retryDelaysMs` replaces the waits, one for each retry; `[]` retries nothing. A delivery that waits holds its place in the `prefetchCount` (by default 8, or the listener's `concurrency` when that is higher) and in `concurrency`, so messages behind it may be processed first, or wait when every place is taken.
- The queue of a listener declares `x-dead-letter-exchange`; without it the binding is refused, since a rejected message would be lost. `deadLetter: false` accepts such a queue: one whose messages may be lost, a dead-letter queue itself, or one that a broker policy dead-letters.
- RabbitMQ refuses to declare an existing queue with other arguments. To dead-letter one that exists, set `dead-letter-exchange` by policy with `deadLetter: false`, or delete the queue first.

## Example and tests

[examples/messaging.ts](examples/messaging.ts) shows a topology with both bindings. Against a disposable broker:

```sh
pnpm build
docker run --detach --rm --name openknot-rabbitmq-test \
  --publish 127.0.0.1:5679:5672 \
  --env RABBITMQ_DEFAULT_USER=openknot \
  --env RABBITMQ_DEFAULT_PASS=openknot rabbitmq:4.4.0-alpine
docker exec openknot-rabbitmq-test rabbitmq-diagnostics -q check_running
env RABBITMQ_URL=amqp://openknot:openknot@127.0.0.1:5679 pnpm --filter @openknot-ts/rabbitmq test:broker
env RABBITMQ_URL=amqp://openknot:openknot@127.0.0.1:5679 pnpm --filter @openknot-ts/rabbitmq example
docker stop openknot-rabbitmq-test
```
