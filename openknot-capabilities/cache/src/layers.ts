import type { ReaderDefinition, ReaderFunction } from "@openknot-ts/behavior";
import { itemsOf } from "@openknot-ts/behavior/internal/managed";
import type { EntityKey } from "@openknot-ts/flow/wire";
import type {
  AdaptedDefinition,
  DefinitionAdapter,
  DefinitionAdapterContext,
  PlugDefinition,
  Requirements,
  ResolvedReferences,
} from "@openknot-ts/wire";
import { isPlug, plug, resource } from "@openknot-ts/wire";
import { DefinitionIntegrationMarker, hasMarker } from "@openknot-ts/wire/internal/marker";
import { AsyncLocalStorage } from "node:async_hooks";

export type LayerStop = () => PromiseLike<void> | void;

/** A map key for an entity id that keeps ids of different types apart, such as `1` and `"1"`. */
export const keyOf = (id: EntityKey) => `${typeof id}\u0000${String(id)}`;

function isAsyncIterable(value: unknown): value is AsyncIterable<readonly unknown[]> {
  return typeof value === "object" && value !== null && Symbol.asyncIterator in value;
}

/**
 * Waits on work that may never settle, such as a store whose native client may hold a call until it reconnects. `until(work, lostNow)` settles with the
 * work, or with `lost` at once when the store is lost already and otherwise when `release()` ends every wait.
 */
export function storeWaits<L>(lost: L) {
  const waiting = new Set<() => void>();
  return {
    until<T>(work: Promise<T>, lostNow: boolean): Promise<T | L> {
      return new Promise<T | L>((resolve, reject) => {
        const giveUp = () => resolve(lost);
        if (lostNow) {
          giveUp();
        } else {
          waiting.add(giveUp);
        }
        work.then(
          (value) => {
            waiting.delete(giveUp);
            resolve(value);
          },
          (error: unknown) => {
            waiting.delete(giveUp);
            reject(error);
          },
        );
      });
    },
    release(): void {
      for (const giveUp of waiting) {
        giveUp();
      }
      waiting.clear();
    },
  };
}

/**
 * The pages a load answered, each read through `until`, or its whole list as one. They end once `until` answers `lost`.
 * Closing the source is not waited for: it may still read its page, and its failure changes nothing that was read.
 */
export async function* pagesOf<L>(
  loaded: unknown,
  until: <T>(read: () => Promise<T>) => Promise<T | L>,
  lost: L,
): AsyncGenerator<readonly unknown[], void> {
  if (!isAsyncIterable(loaded)) {
    if (loaded !== lost) {
      yield itemsOf(loaded);
    }
    return;
  }

  const pages = loaded[Symbol.asyncIterator]();
  // As `for await` does it: a source that ended or failed is not closed again.
  let open = false;

  try {
    for (;;) {
      const next = await until(() => pages.next());

      if (next === lost) {
        open = true;
        return;
      }

      const page = next as IteratorResult<readonly unknown[], unknown>;

      if (page.done === true) {
        return;
      }

      open = true;
      yield page.value;
      open = false;
    }
  } finally {
    if (open) {
      void (async () => pages.return?.())().catch(() => undefined);
    }
  }
}

const applicationStopped = Symbol("application stopped");

/** The layer whose startup is reading, so that it and the layers above it let the read through. */
const reading = new AsyncLocalStorage<object>();

/**
 * What a layer's decoration of a reader does: `answer` as usual, except during a startup read of this layer or of one
 * below it, which goes to `next`. Decorations wrap outside-in, so the layers below the reading one answer as usual.
 */
export function layered(layer: object, answer: ReaderFunction, next: ReaderFunction): ReaderFunction {
  return ((...args: never[]) => {
    const owner = reading.getStore();

    if (owner === undefined) {
      return (answer as (...args: never[]) => unknown)(...args);
    }

    const source = next as (...args: never[]) => unknown;
    return owner === layer ? reading.exit(() => source(...args)) : source(...args);
  }) as ReaderFunction;
}

const LayerStartupMarker = Symbol.for("@openknot-ts/cache/layer-startup");

interface LayerStartupPort {
  readonly [LayerStartupMarker]: true;
  readonly layer: object;
  readonly reads: readonly ReaderDefinition[];
}

type Start = (
  dependencies: ResolvedReferences<Requirements>,
  below: (reader: ReaderDefinition) => (...args: never[]) => Promise<unknown>,
  /** Aborts when the application's startup is cancelled. */
  signal: AbortSignal,
) => PromiseLike<LayerStop | void> | LayerStop | void;

function adapt(definition: object, context?: DefinitionAdapterContext): AdaptedDefinition | undefined {
  if (!isPlug(definition) || !hasMarker(definition.port, LayerStartupMarker)) {
    return undefined;
  }

  if (context === undefined) {
    throw new TypeError("A layer's startup needs the application's scopes");
  }

  const { layer, reads } = definition.port as LayerStartupPort;
  const start = definition.bind as unknown as Start;

  return {
    reference: definition,
    references: reads,
    // It reads like a message consumer brings work in: after the other resources, and closed after what it serves.
    source: true,
    provider: resource({
      requirements: definition.requirements,
      initialize: async (dependencies, { signal }) => {
        // Holds a read only while it runs: a layer reloads for as long as the application lives.
        const reads = storeWaits(applicationStopped);
        let stopped = false;
        const endReads = () => {
          stopped = true;
          reads.release();
        };
        signal.addEventListener("abort", endReads, { once: true });
        const stop = await start(
          dependencies,
          (reader) =>
            (...args) =>
              context.withScope(
                async (scope) => {
                  const work = reading.run(layer, async () =>
                    (scope.resolve(reader) as (...args: never[]) => unknown)(...args),
                  );
                  // A read that never settles must not hold the application's shutdown open.
                  const value = await reads.until(work, stopped);
                  if (value === applicationStopped) {
                    throw new Error("The application stopped during this read");
                  }
                  return value;
                },
                { root: reader, signal },
              ),
          signal,
        );
        signal.removeEventListener("abort", endReads);

        return {
          value: undefined,
          release: async () => {
            endReads();
            await stop?.();
          },
        };
      },
    }),
  };
}

const adapter: DefinitionAdapter = Object.freeze({ name: "@openknot-ts/cache", adapt });

/**
 * Startup work of a layer, given its dependencies and the readers it lists, each read in a scope of its own through
 * the layers below this one. The application starts once it settles; a returned stop function runs when it stops. A
 * read's scope closes with its result, so a reader that returns pages reads them from resources that outlive it.
 */
export function layerStartup(options: {
  readonly layer: object;
  readonly requirements: Requirements;
  readonly reads: readonly ReaderDefinition[];
  readonly start: Start;
}): PlugDefinition {
  const port = Object.freeze({
    [LayerStartupMarker]: true as const,
    layer: options.layer,
    reads: options.reads,
    [DefinitionIntegrationMarker]: {
      name: adapter.name,
      references: options.reads,
      load: async () => adapter,
    },
  });
  const declare = plug as unknown as (declaration: {
    readonly port: object;
    readonly requirements: Requirements;
    readonly bind: Start;
  }) => PlugDefinition;

  return declare({ port, requirements: options.requirements, bind: options.start });
}
