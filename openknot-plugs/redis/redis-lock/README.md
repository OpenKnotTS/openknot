# @openknot-ts/redis-lock

Implements the [lock contract](../../../openknot-capabilities/lock/README.md) over a node-redis client the application already manages.

```ts
import { redisLock } from "@openknot-ts/redis-lock/wire";

export const lock = redisLock({ requirements: { redis }, commands: ({ redis }) => redis.commands, prefix: "app:lock" });
```

- Acquisition is one script: `SET key holder NX PX lease`, then the next token. Release deletes the key only for the same holder. The native expiry bounds a crashed holder; nothing renews or polls.
- Tokens are shared by the locks of a prefix, in the key `<prefix>-token`. The server's time in milliseconds is their floor, so they keep increasing when Redis loses that key, unless its clock was set back as well.
- A release that fails goes to [`unattendedFailures`](../../../openknot-capabilities/error-reporting/README.md#failures-no-caller-receives) as `openknot.redis-lock failed`, with the lock's name; the caller still gets the work's result.
- Without Wire, `redisLockOf(commands, { failures, prefix? })` takes the receiver of those failures.
- `prefix` is a string or `(dependencies) => string`, so separate locks can use their own validated config.

`pnpm --filter @openknot-ts/redis-lock test:redis` runs the integration tests against `REDIS_URL`.
