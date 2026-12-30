import { cache } from "../src/index.ts";
import { reader } from "@openknot-ts/behavior";
import { errorReporter } from "@openknot-ts/error-reporting/wire";
import { composeModule, defineApplication, plug, resource, runApplication, unit } from "@openknot-ts/wire";
import assert from "node:assert/strict";
import { test } from "node:test";

test(
  "cancelling a blocking snapshot aborts loader acquisition and releases acquired resources",
  { timeout: 5_000 },
  async () => {
    const entered = Promise.withResolvers<AbortSignal>();
    const finish = Promise.withResolvers<void>();
    let released = false;
    const acquired = resource({
      lifetime: "scoped",
      initialize: async () => ({
        value: undefined,
        release: () => {
          released = true;
        },
      }),
    });
    const session = resource({
      lifetime: "scoped",
      requirements: { acquired },
      initialize: async (_dependencies, { signal }) => {
        const cancelled = Promise.withResolvers<never>();
        const abort = () => cancelled.reject(signal.reason);
        signal.addEventListener("abort", abort, { once: true });
        entered.resolve(signal);
        try {
          await Promise.race([finish.promise, cancelled.promise]);
        } finally {
          signal.removeEventListener("abort", abort);
        }
        return { value: undefined, release: () => undefined };
      },
    });
    const load = reader<() => Promise<readonly { readonly entity: "role"; readonly id: string }[]>>();
    const source = plug({ port: load, requirements: { session }, bind: () => async () => [] });
    const layer = cache({
      entity: "role",
      strategy: "snapshot",
      startup: "blocking",
      port: load,
      load,
      persist: () => () => undefined,
      bind: () => ({ value: () => [] }),
    });
    const controller = new AbortController();
    const reason = new Error("startup cancelled");
    const running = runApplication(
      defineApplication({
        modules: [
          composeModule({
            providers: [source, ...Object.values(layer)].map((definition) => ({ definition })),
          }),
        ],
      }),
      { signal: controller.signal, stopOn: [] },
    );
    const rejected = assert.rejects(running, (error) => error === reason);
    try {
      const signal = await entered.promise;
      controller.abort(reason);
      assert.equal(signal.aborted, true, "the loader's acquisition must receive startup cancellation");
      await rejected;
      assert.equal(released, true, "startup cancellation must release the loader's acquired dependencies");
    } finally {
      finish.resolve();
      await rejected;
    }
  },
);

test("a snapshot keeps none of its earlier loads in memory", { timeout: 10_000 }, async () => {
  const gc = (globalThis as { gc?: (options: object) => void }).gc ?? assert.fail("run with node --expose-gc");
  const turn = () => new Promise((resolve) => setImmediate(resolve));
  const load = reader<() => Promise<readonly { readonly entity: "role"; readonly id: string }[]>>();
  const loaded: WeakRef<object>[] = [];
  const source = plug({
    port: load,
    bind: () => async () => {
      const rows = [{ entity: "role" as const, id: "r1" }];
      loaded.push(new WeakRef(rows));
      return rows;
    },
  });
  let restored = () => {};
  const layer = cache({
    entity: "role",
    strategy: "snapshot",
    startup: "blocking",
    port: load,
    load,
    persist: () => () => undefined,
    bind: () => ({ value: () => undefined }),
    connection: () => ({
      watch: (watcher) => {
        restored = watcher.restored;
        return () => undefined;
      },
    }),
  });
  const app = await runApplication(
    defineApplication({
      modules: [composeModule({ providers: [source, ...Object.values(layer)].map((definition) => ({ definition })) })],
    }),
    { stopOn: [] },
  );
  try {
    while (loaded.length < 5) {
      const loads = loaded.length;
      restored();
      while (loaded.length === loads) {
        await turn();
      }
      await turn();
    }
    await turn();
    gc({ type: "major", execution: "sync", flavor: "last-resort" });
    assert.equal(loaded.filter((rows) => rows.deref() !== undefined).length, 0);
  } finally {
    await app.stop();
  }
});

interface Row {
  readonly entity: "role";
  readonly id: string;
}
const rows = reader<() => Promise<readonly Row[]>>();
/** The application's own resource that a load reads and writes, closed after everything that uses it. */
function database() {
  const state = { closed: false, late: [] as string[] };
  const connection = resource({
    initialize: async () => ({
      value: (use: string) => {
        if (state.closed) {
          state.late.push(use);
        }
      },
      release: () => {
        state.closed = true;
      },
    }),
  });
  return { state, connection };
}
const running = (providers: readonly object[], signal?: AbortSignal) =>
  runApplication(
    defineApplication({
      modules: [composeModule({ providers: providers.map((definition) => ({ definition })) })],
    }),
    { stopOn: [], ...(signal === undefined ? {} : { signal }) },
  );

for (const loader of ["reader", "function"] as const) {
  test(
    `cancelling a blocking snapshot does not wait for a ${loader} that never settles`,
    { timeout: 5_000 },
    async () => {
      const entered = Promise.withResolvers<void>();
      const pending = () => {
        entered.resolve();
        return new Promise<never>(() => {});
      };
      const layer = cache({
        entity: "role",
        strategy: "snapshot",
        startup: "blocking",
        port: rows,
        load: loader === "reader" ? rows : pending,
        persist: () => () => undefined,
        bind: () => ({ value: () => [] }),
      });
      const controller = new AbortController();
      const reason = new Error("startup cancelled");
      const starting = running([plug({ port: rows, bind: () => pending }), ...Object.values(layer)], controller.signal);
      const rejected = assert.rejects(starting, (error) => error === reason);
      await entered.promise;
      controller.abort(reason);
      await rejected;
    },
  );
}

test("stopping during a background load ends it before its database closes", { timeout: 5_000 }, async () => {
  const { state, connection } = database();
  const second = Promise.withResolvers<void>();
  const persisted: number[] = [];
  const layer = cache({
    entity: "role",
    strategy: "snapshot",
    startup: "background",
    requirements: { connection },
    port: rows,
    load: async function* ({ connection }: { readonly connection: (use: string) => void }) {
      for (let page = 1; page <= 5; page++) {
        connection(`page ${page}`);
        if (page === 2) {
          second.resolve();
          await new Promise((resolve) => setTimeout(resolve, 20));
        }
        yield [{ entity: "role" as const, id: `r${page}` }];
      }
    },
    persist:
      ({ connection }) =>
      async (changes) => {
        connection("persist");
        persisted.push(changes.length);
      },
    bind: () => ({ value: () => [] }),
  });
  const app = await running([plug({ port: rows, bind: () => async () => [] }), ...Object.values(layer)]);
  await second.promise;
  await app.stop();
  const before = persisted.length;
  await new Promise((resolve) => setTimeout(resolve, 60));
  assert.deepEqual(state.late, []);
  assert.equal(persisted.length, before);
});

test("a stop that ends a background load is no failure of the cache", { timeout: 5_000 }, async () => {
  const reports: unknown[] = [];
  const entered = Promise.withResolvers<void>();
  const layer = cache({
    entity: "role",
    strategy: "snapshot",
    startup: "background",
    port: rows,
    load: rows,
    persist: () => () => undefined,
    bind: () => ({ value: () => [] }),
  });
  const pending = () => {
    entered.resolve();
    return new Promise<never>(() => {});
  };
  const app = await running([
    plug({ port: rows, bind: () => pending }),
    unit({ provides: errorReporter, factory: () => (report) => void reports.push(report) }),
    ...Object.values(layer),
  ]);
  await entered.promise;
  await app.stop();
  assert.deepEqual(reports, []);
});
