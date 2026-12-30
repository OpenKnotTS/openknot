# @openknot-ts/redis-client

Manages application-created node-redis command and subscription clients as a Wire resource, with a connection watch and a health check. Types derive from the SDK.

## Usage

```ts
const redis = redisClient({
  requirements: { settings },
  create: ({ settings }) => {
    const options = {
      url: settings.REDIS_URL,
      pingInterval: 1_000,
      socket: { socketTimeout: 5_000, reconnectStrategy: (retries: number) => Math.min(50 * 2 ** retries, 2_000) },
    };
    return { commands: createClient(options), subscriber: createClient(options) };
  },
});
```

## API

| Export | Description |
| --- | --- |
| `redisClient({ requirements?, create })` | The clients as a resource. Resolves to them plus `connection`. |
| `redisHealthCheck({ redis, name?, timeoutMs? })` | The subscriber client must be ready and `PING` must answer `PONG` within the check's deadline (one second by default). |
| `redisConnectionOf(client)` | A `ConnectionWatch` over a client this resource does not manage. |
| `RedisConnections`, `RedisCommands`, `RedisSubscriber` | Types. |

## Lifecycle

- Both clients connect at acquisition. A client's first error before it is ready fails startup; once ready, its native reconnection applies.
- Once ready, a client's first error of each outage goes to `unattendedFailures` from `@openknot-ts/error-reporting/wire`, which logs it as `openknot.redis failed` and reports it. The attribute `openknot.redis.client` names the client, `commands` or `subscriber`. The errors of its reconnection attempts are not reported again until it is ready once more, which is logged as `Redis commands connection restored`, or `subscriber`.
- A successful startup logs `Connected to Redis`.
- A failed or cancelled startup destroys both. Release closes each once: a ready client first receives the replies to the commands it already sent, a client that is not ready is destroyed at once, and a connection that fails while closing ends the release with its error.
- node-redis's command `timeout` only covers sending. Set `socket.socketTimeout` with `pingInterval` so a server that stops answering cannot hold a command, and always with a `reconnectStrategy`: node-redis's own gives up on a socket timeout and closes the client for good.
- A server that stops answering holds the release only until the application's `stopTimeoutMs` passes, when both clients are destroyed.
- Consumers share the resource through `requirements`; cache adapters never close it.

## Connection

`connection` holds a `ConnectionWatch` from `@openknot-ts/wire` per client, `connection.commands` and `connection.subscriber`, which `@openknot-ts/cache`, `@openknot-ts/replication` and the outbox accept. Work listens to the client it uses:

```ts
export const replicaStorage = redisReplicaStore({
  requirements: { redis },
  commands: ({ redis }) => redis.commands,
  connection: ({ redis }) => redis.connection.commands,
});

export const replicaChannel = redisReplicationChannel({
  requirements: { redis },
  connections: ({ redis }) => redis,
  connection: ({ redis }) => redis.connection.subscriber,
});
```

Each watch's `watch({ lost, restored })` returns an unsubscribe. It follows its own client: `reconnecting`, `terminated` or `end` reports `lost` once, the next `ready` reports `restored`.

## Tests

[test/resource.test.ts](test/resource.test.ts) and [test/frozen.test.ts](test/frozen.test.ts), a server that stops answering, run without Redis. With `REDIS_URL` set, `pnpm --filter @openknot-ts/redis-client test:redis` runs [test/redis.integration.ts](test/redis.integration.ts).
