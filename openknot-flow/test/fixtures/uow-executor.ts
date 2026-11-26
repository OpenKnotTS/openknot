import type { ResolvedHook } from "../../src/hook.ts";
import type { UnitOfWorkContext, UnitOfWorkDefinition, UnitOfWorkImplementation } from "../../src/index.ts";
import type { ExecutionState } from "../../src/internal/execution-context.ts";
import type { ExecutionFrame } from "../../src/internal/execution-runtime.ts";
import type { RuntimeUnitOfWork } from "../../src/internal/uow-runtime.ts";
import type { createUnitOfWorkExecutor } from "../../src/internal/uow-runtime.ts";
import type { CommitListener } from "../../src/internal/wire/changes.ts";
import type { Outcome } from "@openknot-ts/behavior";
import { success } from "@openknot-ts/behavior";
import assert from "node:assert/strict";
import { AsyncLocalStorage } from "node:async_hooks";

/** What the tests that drive the Unit of Work executor directly share: a driver, hooks and a recording listener. */
export const reference = {} as UnitOfWorkDefinition;
export const native: UnitOfWorkImplementation = { transaction: (work) => work() };

export type Hooks = RuntimeUnitOfWork["hooks"];
export type Uow = ReturnType<typeof createUnitOfWorkExecutor>;
export type Run<T> = (uow: UnitOfWorkContext) => Promise<Outcome<T, Error>>;

export function hook(
  work: (event: Record<string, unknown>, state: ExecutionState) => unknown,
): readonly ResolvedHook<never>[] {
  return [
    async (event: unknown, state: ExecutionState) => {
      await work(event as Record<string, unknown>, state);
      return success();
    },
  ] as readonly ResolvedHook<never>[];
}

export interface Options {
  readonly mode?: "read-write" | "read-only";
  readonly hooks?: Hooks;
  readonly signal?: AbortSignal;
  readonly implementation?: UnitOfWorkImplementation;
}

export function start<T>(uow: Uow, run: Run<T>, options: Options = {}): Promise<Outcome<T, Error>> {
  const driver: RuntimeUnitOfWork = {
    kind: "unit-of-work",
    reference,
    implementation: options.implementation ?? native,
    hooks: options.hooks ?? {},
  };
  return uow.run(
    driver,
    options.mode ?? "read-write",
    { actor: undefined },
    options.signal ?? new AbortController().signal,
    run,
  );
}

export const frameOf = (): ExecutionFrame => ({
  execution: undefined,
  scopeSignal: undefined,
  propagation: undefined,
  attributes: undefined,
});

export const writer = {};
export const role = (id: string) => ({ entity: "role", id, name: id });

/** Records every call a listener receives, in order, in one shared log. */
export function listening(
  log: string[],
  name = "listener",
  failures: Partial<Record<keyof CommitListener, Error>> = {},
) {
  const listener: CommitListener = {
    recorded(identity) {
      log.push(`${name}.recorded ${identity.entity}:${String(identity.id)}`);
      if (failures.recorded !== undefined) {
        throw failures.recorded;
      }
    },
    committed(changes) {
      log.push(`${name}.committed ${changes.map((change) => `${change.type}:${String(change.id)}`).join(",")}`);
      if (failures.committed !== undefined) {
        throw failures.committed;
      }
    },
    settled(identities) {
      log.push(`${name}.settled ${identities.map((identity) => String(identity.id)).join(",")}`);
      if (failures.settled !== undefined) {
        throw failures.settled;
      }
    },
  };
  return listener;
}

/** Counts the contexts the executor enters into its own async carrier while `work` runs. */
export function entering<T>(work: () => T): { readonly value: T; readonly entered: number } {
  const original = AsyncLocalStorage.prototype.run;
  let entered = 0;
  AsyncLocalStorage.prototype.run = function (this: AsyncLocalStorage<unknown>, store: unknown, ...rest: never[]) {
    if (typeof store === "object" && store !== null && ("frame" in store || "work" in store || "execution" in store)) {
      entered++;
    }
    return Reflect.apply(original, this, [store, ...rest]);
  } as typeof original;
  try {
    const value = work();
    return { value, entered };
  } finally {
    AsyncLocalStorage.prototype.run = original;
  }
}

export async function collect(): Promise<void> {
  const gc = (globalThis as { gc?: (options: object) => void }).gc ?? assert.fail("run with node --expose-gc");
  await new Promise((resolve) => setImmediate(resolve));
  gc({ type: "major", execution: "sync", flavor: "last-resort" });
}
