# Knot lock

`@openknot-ts/knot-lock` implements the [lock contract](../../../openknot-capabilities/lock/README.md) inside one process. `inProcessLock` from `@openknot-ts/knot-lock/wire` provides it to an application. Lease expiry is checked when the lock is requested; no timer runs. Tokens start at the current time in milliseconds, so they keep increasing across restarts. Use it for single instances and tests; clusters need a shared implementation such as [`@openknot-ts/sql-lock`](../../sql/sql-lock/README.md) or `@openknot-ts/redis-lock`.
