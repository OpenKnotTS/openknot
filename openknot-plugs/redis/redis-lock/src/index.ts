import type { UnattendedFailures } from "@openknot-ts/error-reporting";
import type { Lease, Lock, LockResult } from "@openknot-ts/lock";
import { requireLease } from "@openknot-ts/lock";
import { randomUUID } from "node:crypto";
import type { RedisClientType } from "redis";

export type LockCommands = {
  sendCommand(...args: Parameters<RedisClientType["sendCommand"]>): ReturnType<RedisClientType["sendCommand"]>;
};

export interface RedisLockOptions {
  /** Receives a release that failed, which the caller of the work does not. */
  readonly failures: UnattendedFailures;
  readonly prefix?: string | undefined;
}

// One step, so tokens are issued in the order the lock is held. The server's time is their floor: they keep growing when
// Redis loses the last one. The native PX expiry bounds a crashed holder; nothing renews or polls the lease.
const acquire = `
if not redis.call('SET', KEYS[1], ARGV[1], 'NX', 'PX', ARGV[2]) then return false end
local time = redis.call('TIME')
local last = tonumber(redis.call('GET', KEYS[2]) or '0')
local token = math.max(last + 1, time[1] * 1000 + math.floor(time[2] / 1000))
redis.call('SET', KEYS[2], string.format('%.0f', token))
return token
`;

const release = "if redis.call('GET', KEYS[1]) == ARGV[1] then return redis.call('DEL', KEYS[1]) end return 0";

export function redisLockOf(commands: LockCommands, { failures, prefix = "openknot:lock" }: RedisLockOptions): Lock {
  return Object.freeze({
    async tryRun<T>(
      name: string,
      { leaseMs }: { readonly leaseMs: number },
      work: (lease: Lease) => Promise<T>,
    ): Promise<LockResult<T>> {
      requireLease(leaseMs);

      const key = `${prefix}:${name}`;
      const holder = randomUUID();
      const token = await commands.sendCommand(["EVAL", acquire, "2", key, `${prefix}-token`, holder, String(leaseMs)]);

      if (token === null) {
        return { acquired: false };
      }

      try {
        return { acquired: true, value: await work({ token: Number(token) }) };
      } finally {
        try {
          await commands.sendCommand(["EVAL", release, "1", key, holder]);
        } catch (error) {
          failures({ error, source: "openknot.redis-lock", attributes: { "openknot.lock.name": name } });
        }
      }
    },
  });
}
