# Lock

`@openknot-ts/lock` defines `lock.tryRun(name, { leaseMs }, work)`: exclusive, non-blocking execution across instances. A second caller gets `{ acquired: false }` instead of waiting. The lease uses the store's native expiry, without renewal or application timers, so a crashed holder cannot block others forever; the work receives a fencing token, a number greater than every earlier holder's. Implementations: `@openknot-ts/sql-lock` and `@openknot-ts/drizzle-lock` over the application's own database, `@openknot-ts/redis-lock`, and `@openknot-ts/knot-lock` (in process).

`@openknot-ts/replication` uses the lock only to serialize hydration. Each successful hydration generates its own holder with `randomUUID()` and uses that holder to fence store writes, clear and complete markers, and to gate a delayed completion against its originating hydration. The lock owns lease exclusion, expiry, and release. Because the lease is not renewed, a replication's `leaseMs` must exceed its longest load.

## Fencing

A holder that outlives its lease does not know it: another holder may already be working. When its late write must not win, store the token with the row and refuse a smaller one:

```sql
UPDATE reports SET body = $1, fence = $2 WHERE id = $3 AND fence <= $2
```

## Failures

- The caller always gets the work's own result or failure. A release that fails is reported by the implementation, and the lease then ends the lock.
- An acquisition that fails rejects `tryRun` and runs no work.
