import type { ReaderComposition, ReaderDefinition, ReaderFunction } from "@openknot-ts/behavior";
import { isReaderComposition } from "@openknot-ts/behavior";
import { isList, itemsOf, managedIdentity } from "@openknot-ts/behavior/internal/managed";
import type { CacheChange, CacheMemberReads, CompleteLoad, PortEntity } from "@openknot-ts/cache";
import { keyOf, layered } from "@openknot-ts/cache/layers";
import { asCacheResult } from "@openknot-ts/cache/result";
import type { UnattendedFailures } from "@openknot-ts/error-reporting";
import type { EntityKey, UnitOfWorkChanges } from "@openknot-ts/flow/wire";
import { unitOfWorkChanges } from "@openknot-ts/flow/wire";
import type { Tracing } from "@openknot-ts/tracing";
import { withTrace } from "@openknot-ts/tracing";
import type { Decoration, Provider, Requirements, ResolvedReferences } from "@openknot-ts/wire";
import { decorate } from "@openknot-ts/wire";
import { isThenable } from "@openknot-ts/wire/internal/synchronous";
import { AsyncLocalStorage } from "node:async_hooks";

interface InstanceStorage<P extends ReaderDefinition | ReaderComposition, R extends Requirements> {
  readonly requirements?: R;
  readonly port: P;
  readonly persist: (
    dependencies: ResolvedReferences<R>,
  ) => (changes: readonly CacheChange[]) => void | PromiseLike<void>;
  readonly bind: (dependencies: ResolvedReferences<R>) => CacheMemberReads<P>;
  readonly include?: (dependencies: ResolvedReferences<R>) => (state: unknown) => boolean;
}

/** What the layer keeps and loads by itself, in a replication without a distributed layer. */
interface InstanceSource<P extends ReaderDefinition | ReaderComposition, L extends ReaderDefinition> {
  readonly entity: PortEntity<P>;
  /** A reader of the source, called without arguments, that returns every state. */
  readonly load: L & CompleteLoad<P, L>;
  readonly startup?: "background" | "blocking";
}

export type InstanceOptions<
  P extends ReaderDefinition | ReaderComposition,
  R extends Requirements,
  L extends ReaderDefinition = ReaderDefinition,
> = InstanceStorage<P, R> &
  (InstanceSource<P, L> | { readonly entity?: never; readonly load?: never; readonly startup?: never });

/** The options once their types are checked. */
export interface InstanceDeclaration extends InstanceStorage<ReaderDefinition | ReaderComposition, Requirements> {
  readonly entity?: string;
  readonly load?: ReaderDefinition;
  readonly startup?: "background" | "blocking";
}

/** Where an instance layer reads the states it keeps. */
export interface InstanceFeed {
  /** `wanted` tells, once the read's turn comes, whether anything still waits for it. */
  get(id: EntityKey, wanted: () => boolean): Promise<unknown>;
  pages(): AsyncIterable<readonly unknown[]>;
}

export interface Instance {
  disabledAll: boolean;
  /** A reload or refresh failed and the next read or commit reloads it. */
  failed: boolean;
  /** Invalidates in-flight answers across a refresh enabling a key, a reload or a clear. */
  changes: number;
  readonly disabled: Set<string>;
  readonly read: Readonly<Record<string, ((...args: never[]) => unknown) | undefined>>;
  disable(ids: readonly EntityKey[]): void;
  refresh(ids: readonly EntityKey[]): void;
  reload(): Promise<void>;
  /** Ends the reload and refreshes in flight, which write nothing more, and answers nothing until the next reload. */
  halt(): void;
  clear(): void;
}

/** What the decorated readers of an instance layer need of the replication that feeds it. */
export interface InstanceOwner {
  readonly instance: Instance | undefined;
  /** Starts the work that a failure left owed. */
  recheck(): void;
  /** The layer's own store failed. */
  lose(error: unknown): void;
}

export function readersOf(port: ReaderDefinition | ReaderComposition): readonly ReaderDefinition[] {
  return isReaderComposition(port) ? Object.values(port.members) : [port];
}

export function membersOf(port: ReaderDefinition | ReaderComposition): Readonly<Record<string, ReaderDefinition>> {
  return isReaderComposition(port) ? port.members : { value: port };
}

/** The member name of each reader that a layer answers. */
export function memberNames(port: ReaderDefinition | ReaderComposition): ReadonlyMap<ReaderDefinition, string> {
  return new Map(Object.entries(membersOf(port)).map(([name, reader]) => [reader, name]));
}

/** Reports a failure of a replication, logged inside the failure's span so that both link it to the trace. */
export function reportFailure(
  tracing: Tracing | undefined,
  failures: UnattendedFailures,
  namespace: string,
  error: unknown,
): void {
  void withTrace(tracing, { name: `${namespace} replication failed`, failure: () => error }, async () =>
    failures({
      error,
      source: "openknot.replication",
      attributes: { "openknot.replication.namespace": namespace },
    }),
  );
}

/** Work in the startup context, which background work keeps, and what of it has not ended. */
export function startupWork() {
  // Start the application outside transactions; background work and its continuations retain this context.
  const outside = AsyncLocalStorage.snapshot();
  const pending = new Set<Promise<unknown>>();

  return {
    outside,
    pending,
    background(work: () => Promise<unknown>, onError: (error: unknown) => void): Promise<void> {
      return outside(() => {
        const task = work().then(() => undefined, onError);
        pending.add(task);
        void task.then(() => pending.delete(task));
        return task;
      });
    },
  };
}

export function createInstance(
  entity: string,
  options: InstanceDeclaration,
  dependencies: ResolvedReferences<Requirements>,
  feed: InstanceFeed,
  report: (error: unknown) => void,
  outside: <T>(work: () => T) => T,
): Instance {
  const persist = options.persist(dependencies);
  const include = options.include?.(dependencies) ?? (() => true);
  const keeps = (state: unknown) => managedIdentity(state)?.entity === entity && include(state);

  const refreshing = new Map<string, number>();
  const ids = new Map<string, EntityKey>();

  let generation = 0;
  let epoch = 0;

  async function refreshOne(id: EntityKey): Promise<void> {
    const key = keyOf(id);
    instance.disable([id]);
    const own = ++generation;
    const started = epoch;
    refreshing.set(key, own);

    // The most recently started refresh of a key wins; an older one that completes later is discarded.
    const current = () => refreshing.get(key) === own && epoch === started;

    try {
      const value = await feed.get(id, current);

      if (!current()) {
        return;
      }

      await persist([keeps(value) ? { type: "set", key: id, value } : { type: "delete", key: id }]);

      if (!current()) {
        return;
      }

      refreshing.delete(key);

      // A reload in flight may answer with an older list, so the key stays disabled for its last pass to refresh.
      if (instance.disabledAll) {
        return;
      }

      instance.changes++;
      instance.disabled.delete(key);
      ids.delete(key);
    } catch (error) {
      if (current()) {
        refreshing.delete(key);
        instance.failed = true;
        report(error);
      }
    }
  }

  const instance: Instance = {
    disabledAll: true,
    failed: false,
    changes: 0,
    disabled: new Set(),
    read: options.bind(dependencies) as Instance["read"],
    disable(list) {
      for (const id of list) {
        ids.set(keyOf(id), id);
        instance.disabled.add(keyOf(id));
      }
    },
    refresh(ids) {
      outside(() => {
        for (const id of ids) {
          void refreshOne(id);
        }
      });
    },
    async reload() {
      // Keys disabled until now need no refresh of their own: the list is read after their commits.
      instance.halt();
      instance.failed = false;
      const started = epoch;
      try {
        await persist([{ type: "clear" }]);

        if (epoch !== started) {
          return;
        }

        for await (const page of feed.pages()) {
          if (epoch !== started) {
            return;
          }

          await persist(
            page.filter(keeps).map((value) => ({ type: "set", key: managedIdentity(value)!.id, value }) as const),
          );
        }

        if (epoch !== started) {
          return;
        }

        instance.disabledAll = false;
        // Keys committed while the list was read may hold older states; they stay disabled until refreshed.
        instance.refresh([...instance.disabled].flatMap((key) => (ids.has(key) ? [ids.get(key)!] : [])));
      } catch (error) {
        if (epoch === started) {
          instance.failed = true;
          report(error);
        }
      }
    },
    halt() {
      epoch++;
      instance.disabledAll = true;
      instance.changes++;

      refreshing.clear();
      instance.disabled.clear();
      ids.clear();
    },
    clear() {
      outside(() => {
        instance.halt();

        try {
          const pending = persist([{ type: "clear" }]);

          if (pending !== undefined) {
            pending.then(undefined, report);
          }
        } catch (error) {
          report(error);
        }
      });
    },
  };
  return instance;
}

/** The answers of an instance layer that keeps `entity`; `partial` when it may miss states. */
export function instanceReader(
  names: ReadonlyMap<ReaderDefinition, string>,
  entity: string,
  partial: boolean,
): LayerReader<InstanceOwner> {
  return (reader, next, state, context) => {
    const name = names.get(reader);
    const instance = state.instance;
    const read = name === undefined ? undefined : instance?.read[name];

    if (instance === undefined || read === undefined) {
      return undefined;
    }

    const source = next as (...args: never[]) => unknown;

    return ((...args: never[]) => {
      state.recheck();

      if (instance.disabledAll) {
        return source(...args);
      }

      const started = instance.changes;

      const answer = (cached: unknown) => {
        if (instance.changes !== started) {
          return source(...args);
        }

        const result = asCacheResult(cached);

        if (result.kind !== "completed" || result.value === undefined) {
          return source(...args);
        }

        const value = result.value;

        // Lists are disabled while any key refreshes; other results while one of their keys does.
        if (isList(value) && (partial || context.wrote(entity) || instance.disabled.size > 0)) {
          return source(...args);
        }

        const disabled = itemsOf(value).some((item) => {
          const key = managedIdentity(item);
          return key !== undefined && instance.disabled.has(keyOf(key.id));
        });

        return disabled || context.touched(value) ? source(...args) : value;
      };

      let cached: unknown;

      try {
        cached = read(...args);
      } catch (error) {
        state.lose(error);
        return source(...args);
      }

      return isThenable(cached)
        ? Promise.resolve(cached).then(answer, (error: unknown) => {
            state.lose(error);
            return source(...args);
          })
        : answer(cached);
    }) as ReaderFunction;
  };
}

/** What a layer answers for a reader, or undefined when it leaves the reader as it is. */
export type LayerReader<S> = (
  reader: ReaderDefinition,
  next: ReaderFunction,
  state: S,
  context: UnitOfWorkChanges,
) => ReaderFunction | undefined;

/** The decorations of a layer's readers, whose state is the replication's own. */
export function decorations<S>(
  replica: Provider<unknown, never, "resource" | "unit">,
  readers: Iterable<ReaderDefinition>,
  prefix: string,
  layer: object,
  read: LayerReader<S>,
): Readonly<Record<string, Decoration>> {
  return Object.fromEntries(
    [...readers].map((reader, index) => [
      `${prefix}:${index}`,
      decorate(reader, {
        requirements: { replica, changes: unitOfWorkChanges } as Requirements,
        wrap: (inner: unknown, { replica: state, changes }: Readonly<Record<string, unknown>>) => {
          const next = inner as ReaderFunction;
          return layered(layer, read(reader, next, state as S, changes as UnitOfWorkChanges) ?? next, next);
        },
      } as never),
    ]),
  );
}
