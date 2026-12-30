export interface Lease {
  /**
   * A fencing token: greater than that of every earlier holder of the lock. A store that keeps the greatest token it
   * has seen can reject a write with a smaller one, whose holder outlived its lease.
   */
  readonly token: number;
}

export type LockResult<T> = { readonly acquired: true; readonly value: T } | { readonly acquired: false };

export interface Lock {
  /**
   * Runs `work` only when no other holder has the lock; never waits. The lease bounds a crashed holder. The result is
   * always the work's own: an implementation reports a failed release elsewhere, since the lease ends the lock anyway.
   */
  tryRun<T>(
    name: string,
    options: { readonly leaseMs: number },
    work: (lease: Lease) => Promise<T>,
  ): Promise<LockResult<T>>;
}

export function requireLease(leaseMs: number): void {
  if (!Number.isSafeInteger(leaseMs) || leaseMs <= 0) {
    throw new TypeError("A lock lease must be a positive integer");
  }
}
