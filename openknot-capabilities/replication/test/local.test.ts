import { replication, replicationChannel } from "../src/index.ts";
import { memoryBus } from "./fakes.ts";
import { deleted, reader, success } from "@openknot-ts/behavior";
import type {} from "@openknot-ts/behavior/wire";
import type { ErrorReport } from "@openknot-ts/error-reporting";
import { errorReporter } from "@openknot-ts/error-reporting/wire";
import type { Deleted, Upserted } from "@openknot-ts/flow";
import { command, upserted, writer } from "@openknot-ts/flow";
import type {} from "@openknot-ts/flow/wire";
import { healthProbes } from "@openknot-ts/health";
import { composeModule, defineApplication, plug, runApplication, unit } from "@openknot-ts/wire";
import assert from "node:assert/strict";
import { test } from "node:test";
import { setImmediate as turn } from "node:timers/promises";

/** Without a version: the source alone tells what is newer. */
interface Role {
  readonly entity: "role";
  readonly id: string;
  readonly name: string;
}
const role = (id: string, name: string): Role => ({ entity: "role", id, name });

const findRole = reader<(id: string) => Promise<Role | null>>();
const listRoles = reader<() => Promise<readonly Role[]>>();
const saveRole = writer<(value: Role) => Promise<Upserted<Role>>>();
const removeRole = writer<(value: Role) => Promise<Deleted<Role>>>();

/** The database that the instances of a test share, whose answers it can hold or refuse. */
function world({ include, pages = false }: { include?: (state: unknown) => boolean; pages?: boolean } = {}) {
  const database = new Map([
    ["r1", role("r1", "admin")],
    ["r2", role("r2", "editor")],
  ]);
  const source = {
    byId: 0,
    list: 0,
    down: false,
    /** Taken by the next read, which has read the database by then. */
    holdById: undefined as Promise<void> | undefined,
    holdEveryById: undefined as Promise<void> | undefined,
    refusedId: undefined as string | undefined,
    holdList: undefined as Promise<void> | undefined,
    /** Holds every page after the first of a load. */
    holdPages: undefined as Promise<void> | undefined,
  };
  const answer = async <T>(value: T, held: Promise<void> | undefined): Promise<T> => {
    if (source.down) {
      throw new Error("Database unavailable");
    }
    await held;
    return value;
  };
  const roleReaders = plug({
    port: reader.compose({ byId: findRole, list: listRoles }),
    bind: () => ({
      byId: (id: string) => {
        source.byId++;
        const held = source.holdById ?? source.holdEveryById;
        source.holdById = undefined;
        if (id === source.refusedId) {
          return Promise.reject(new Error("Unreadable row"));
        }
        return answer(database.get(id) ?? null, held);
      },
      list: async () => {
        source.list++;
        const held = source.holdList;
        source.holdList = undefined;
        const values = await answer([...database.values()], held);
        return pages
          ? ((async function* () {
              for (const value of values) {
                yield [value];
                await source.holdPages;
              }
            })() as unknown as readonly Role[])
          : values;
      },
    }),
  });
  const writers = plug({
    port: writer.compose({ save: saveRole, remove: removeRole }),
    bind: () => ({
      save: async (value: Role) => {
        database.set(value.id, value);
        return upserted(value);
      },
      remove: async (value: Role) => {
        database.delete(value.id);
        return deleted(value);
      },
    }),
  });
  const localRoles = unit({ factory: () => new Map<string, Role>() });
  const rolesLocal = replication.instance({
    entity: "role",
    requirements: { localRoles },
    port: reader.compose({ byId: findRole, list: listRoles }),
    load: listRoles,
    startup: "blocking",
    persist:
      ({ localRoles: local }) =>
      (changes) => {
        for (const change of changes) {
          if (change.type === "set") {
            local.set(String(change.key), change.value as Role);
          } else if (change.type === "delete") {
            local.delete(String(change.key));
          } else {
            local.clear();
          }
        }
      },
    bind: ({ localRoles: local }) => ({ byId: (id) => local.get(id), list: () => [...local.values()] }),
    ...(include === undefined ? {} : { include: () => include }),
  });
  const save = command<Role>()({
    requirements: { saveRole, findRole },
    run: async (value, ctx) => {
      await ctx.saveRole(value);
      return success(await ctx.findRole(value.id));
    },
  });
  const remove = command<Role>()({
    requirements: { removeRole },
    run: async (value, ctx) => success(await ctx.removeRole(value)),
  });
  return { database, source, localRoles, writers, save, remove, roles: replication({ roleReaders, rolesLocal }) };
}

type World = ReturnType<typeof world>;

/** Starts one instance: no store and no lock, only the channel. */
async function instance(w: World, bus: ReturnType<typeof memoryBus>) {
  const connection = bus.connect();
  const errors: unknown[] = [];
  const providers: readonly object[] = [
    ...Object.values(w.roles),
    w.writers,
    w.save,
    w.remove,
    healthProbes,
    unit({ provides: replicationChannel, factory: () => connection.channel }),
    unit({ provides: errorReporter, factory: () => (report: ErrorReport) => void errors.push(report.error) }),
  ];
  const app = await runApplication(
    defineApplication({ modules: [composeModule({ providers: providers.map((source) => ({ source })) })] }),
  );
  return {
    app,
    errors,
    bus: connection,
    find: (id: string) => app.withScope((scope) => scope.resolve(findRole)(id)),
    names: async () => (await app.withScope((scope) => scope.resolve(listRoles)())).map(({ name }) => name).toSorted(),
    save: (value: Role) => app.withScope((scope) => scope.resolve(w.save)(value)),
    remove: (value: Role) => app.withScope((scope) => scope.resolve(w.remove)(value)),
    rebuild: () => app.withScope((scope) => scope.resolve(w.roles.rebuild)()),
    health: () =>
      app.withScope(async (scope) =>
        (await scope.resolve(w.roles.health)).check({ signal: new AbortController().signal }),
      ),
  };
}

async function instances(w: World, count = 2) {
  const bus = memoryBus();
  const started = await Promise.all(Array.from({ length: count }, () => instance(w, bus)));
  return { started, stop: () => Promise.all(started.map(({ app }) => app.stop())) };
}

/** The reads that reach the source during some work. */
async function reads({ source }: World, work: () => Promise<unknown>) {
  const before = { byId: source.byId, list: source.list };
  await work();
  return { byId: source.byId - before.byId, list: source.list - before.list };
}

/** Lets the refreshes and reloads in hand end: nothing in these tests waits for a timer. */
async function settled(): Promise<void> {
  for (let count = 0; count < 5; count++) {
    await turn();
  }
}

for (const pages of [false, true]) {
  test(`each instance answers from its memory once it loaded${pages ? " the source's pages" : ""}`, async () => {
    const w = world({ pages });
    const { started, stop } = await instances(w);
    try {
      assert.equal(w.source.list, 2);
      const read = await reads(w, async () => {
        for (const each of started) {
          assert.equal((await each.find("r1"))?.name, "admin");
          assert.deepEqual(await each.names(), ["admin", "editor"]);
        }
      });
      assert.deepEqual(read, { byId: 0, list: 0 });
    } finally {
      await stop();
    }
  });
}

test("a commit makes every instance read the changed state again, and only that", async () => {
  const w = world();
  const { started, stop } = await instances(w, 3);
  const [a, b] = started;
  try {
    const refreshed = await reads(w, async () => {
      await a!.save(role("r1", "owner"));
      await settled();
    });
    // The command's own read and one refresh for each instance.
    assert.deepEqual(refreshed, { byId: 4, list: 0 });
    assert.deepEqual(
      a!.bus.published.map(({ type }) => type),
      ["stale"],
    );
    const read = await reads(w, async () => {
      for (const each of started) {
        assert.equal((await each.find("r1"))?.name, "owner");
        assert.deepEqual(await each.names(), ["editor", "owner"]);
      }
    });
    assert.deepEqual(read, { byId: 0, list: 0 });

    await b!.remove(role("r2", "editor"));
    await settled();
    for (const each of started) {
      assert.equal(await each.find("r2"), null);
      assert.deepEqual(await each.names(), ["owner"]);
    }
  } finally {
    await stop();
  }
});

test("while a changed state is read again, the instance answers from the source", async () => {
  const w = world();
  const { started, stop } = await instances(w, 1);
  const [a] = started;
  const held = Promise.withResolvers<void>();
  try {
    w.source.holdById = held.promise;
    await a!.bus.channel.publish({ type: "stale", origin: "other", keyspace: "role", ids: ["r1"] });
    // Written after the held refresh read it, so an answer of the memory would show the older name.
    w.database.set("r1", role("r1", "root"));
    assert.equal((await a!.find("r1"))?.name, "root");
    assert.deepEqual(await a!.names(), ["editor", "root"]);
  } finally {
    held.resolve();
    await stop();
  }
});

test("a commit during a load is not lost to the older list", async () => {
  const w = world();
  const { started, stop } = await instances(w);
  const [a, b] = started;
  try {
    const held = Promise.withResolvers<void>();
    w.source.holdList = held.promise;
    b!.bus.lose();
    b!.bus.restore();
    await settled();
    await a!.save(role("r1", "owner"));
    await settled();
    held.resolve();
    await settled();
    const read = await reads(w, async () => assert.equal((await b!.find("r1"))?.name, "owner"));
    assert.deepEqual(read, { byId: 0, list: 0 });
  } finally {
    await stop();
  }
});

test("without its channel an instance reads the source, and loads again once it is back", async () => {
  const w = world();
  const { started, stop } = await instances(w);
  const [a, b] = started;
  try {
    b!.bus.lose();
    assert.equal(await b!.health(), "down");
    w.database.set("r1", role("r1", "missed"));
    assert.equal((await b!.find("r1"))?.name, "missed");
    assert.equal((await a!.find("r1"))?.name, "admin");

    b!.bus.restore();
    await settled();
    assert.equal(await b!.health(), "up");
    const read = await reads(w, async () => assert.equal((await b!.find("r1"))?.name, "missed"));
    assert.deepEqual(read, { byId: 0, list: 0 });
  } finally {
    await stop();
  }
});

test("a load that failed after another one replaced it changes nothing", async () => {
  const w = world();
  const { started, stop } = await instances(w, 1);
  const [a] = started;
  const replaced = Promise.withResolvers<void>();
  try {
    w.source.holdList = replaced.promise;
    for (let count = 0; count < 2; count++) {
      a!.bus.lose();
      a!.bus.restore();
      await settled();
    }
    replaced.reject(new Error("Connection reset"));
    await settled();
    assert.equal(await a!.health(), "up");
    const read = await reads(w, async () => assert.equal((await a!.find("r1"))?.name, "admin"));
    assert.deepEqual(read, { byId: 0, list: 0 });
  } finally {
    await stop();
  }
});

test("a publish that failed is told with the next event", async () => {
  const w = world();
  const { started, stop } = await instances(w);
  const [a, b] = started;
  try {
    a!.bus.failNextPublish();
    await a!.save(role("r1", "owner"));
    await settled();
    assert.equal(await a!.health(), "down");
    assert.equal(a!.errors.length, 1);
    assert.equal((await b!.find("r1"))?.name, "admin");

    await a!.find("r2");
    await settled();
    assert.equal(await a!.health(), "up");
    assert.equal((await b!.find("r1"))?.name, "owner");
  } finally {
    await stop();
  }
});

test("a refresh that failed keeps the old state out, and the next read loads again", async () => {
  const w = world();
  const { started, stop } = await instances(w);
  const [a, b] = started;
  try {
    await a!.save(role("r1", "owner"));
    await settled();
    w.source.down = true;
    await a!.bus.channel.publish({ type: "stale", origin: "other", keyspace: "role", ids: ["r1"] });
    await settled();
    await assert.rejects(b!.find("r1"), /Database unavailable/);
    await settled();
    assert.equal(await b!.health(), "down");
    assert.equal(b!.errors.length, 1);

    w.source.down = false;
    assert.equal((await b!.find("r1"))?.name, "owner");
    await settled();
    assert.equal(await b!.health(), "up");
    const read = await reads(w, async () => assert.equal((await b!.find("r1"))?.name, "owner"));
    assert.deepEqual(read, { byId: 0, list: 0 });
  } finally {
    await stop();
  }
});

test("a first load that failed does not stop the startup", async () => {
  const w = world();
  w.source.down = true;
  const { started, stop } = await instances(w, 1);
  const [a] = started;
  try {
    assert.equal(await a!.health(), "down");
    w.source.down = false;
    assert.equal((await a!.find("r1"))?.name, "admin");
    await settled();
    assert.equal(await a!.health(), "up");
  } finally {
    await stop();
  }
});

test("a rebuild makes every instance load again", async () => {
  const w = world();
  const { started, stop } = await instances(w, 3);
  try {
    w.database.set("r1", role("r1", "migrated"));
    const loaded = await reads(w, async () => {
      await started[0]!.rebuild();
      await settled();
    });
    assert.deepEqual(loaded, { byId: 0, list: 3 });
    for (const each of started) {
      assert.equal((await each.find("r1"))?.name, "migrated");
    }
  } finally {
    await stop();
  }
});

test("a state that the include leaves out is read from the source, as are the lists", async () => {
  const w = world({ include: (state) => (state as Role).name !== "editor" });
  const { started, stop } = await instances(w, 1);
  const [a] = started;
  try {
    const read = await reads(w, async () => {
      await a!.find("r1");
      assert.equal((await a!.find("r2"))?.name, "editor");
      assert.deepEqual(await a!.names(), ["admin", "editor"]);
    });
    assert.deepEqual(read, { byId: 1, list: 1 });
  } finally {
    await stop();
  }
});

test("a stop waits neither for a load nor for a publish on a lost channel", { timeout: 5_000 }, async () => {
  const w = world();
  const { started } = await instances(w);
  const [a, b] = started;
  w.source.holdList = new Promise(() => undefined);
  a!.bus.lose();
  a!.bus.restore();
  await settled();
  await a!.app.stop();
  assert.deepEqual(a!.errors, []);

  const paged = world({ pages: true });
  const { started: others } = await instances(paged, 1);
  paged.source.holdPages = new Promise(() => undefined);
  others[0]!.bus.lose();
  others[0]!.bus.restore();
  await settled();
  await others[0]!.app.stop();
  assert.deepEqual(others[0]!.errors, []);

  b!.bus.holdNextPublish();
  await b!.save(role("r1", "owner"));
  const stopped = b!.app.stop();
  await settled();
  b!.bus.lose();
  await stopped;
});

test("a commit that ends while the instance stops still reaches the others", async () => {
  const w = world();
  const { started, stop } = await instances(w);
  const [a, b] = started;
  const held = Promise.withResolvers<void>();
  try {
    const running = a!.app.withScope(async (scope) => {
      const save = scope.resolve(w.save);
      await held.promise;
      return save(role("r1", "owner"));
    });
    const stopped = a!.app.stop();
    await settled();
    held.resolve();
    await running;
    await stopped;
    await settled();
    assert.equal((await b!.find("r1"))?.name, "owner");
  } finally {
    held.resolve();
    await stop();
  }
});

test("an instance that stops tells what an earlier publish could not", async () => {
  const w = world();
  const { started, stop } = await instances(w);
  const [a, b] = started;
  try {
    a!.bus.failNextPublish();
    await a!.save(role("r1", "owner"));
    await settled();
    await a!.app.stop();
    await settled();
    assert.equal((await b!.find("r1"))?.name, "owner");
  } finally {
    await stop();
  }
});

test("many changed states are read again a few at a time", async () => {
  const w = world();
  const { started, stop } = await instances(w, 1);
  const [a] = started;
  const held = Promise.withResolvers<void>();
  try {
    const ids = Array.from({ length: 100 }, (_, index) => `r${index}`);
    w.source.holdEveryById = held.promise;
    const during = await reads(w, async () => {
      await a!.bus.channel.publish({ type: "stale", origin: "other", keyspace: "role", ids });
      await settled();
    });
    assert.equal(during.byId, 4);
    // A load reads them all, so those that still wait are not read one by one.
    a!.bus.lose();
    a!.bus.restore();
    await settled();
    held.resolve();
    const after = await reads(w, () => settled());
    assert.equal(after.byId, 0);
    const read = await reads(w, async () => assert.equal((await a!.find("r1"))?.name, "admin"));
    assert.deepEqual(read, { byId: 0, list: 0 });
  } finally {
    held.resolve();
    await stop();
  }
});

test("a state that cannot be read by its id costs one load, not one for every read", async () => {
  const w = world();
  const { started, stop } = await instances(w, 1);
  const [a] = started;
  try {
    w.source.refusedId = "r1";
    await a!.bus.channel.publish({ type: "stale", origin: "other", keyspace: "role", ids: ["r1"] });
    await settled();
    const read = await reads(w, async () => {
      for (let count = 0; count < 5; count++) {
        await a!.find("r2");
        await settled();
      }
    });
    assert.equal(read.list, 1);
    assert.equal(await a!.health(), "up");
  } finally {
    await stop();
  }
});

test("a load that also answers another entity leaves it out", async () => {
  const w = world();
  w.database.set("user", { entity: "user", id: "r1", name: "a user" } as unknown as Role);
  const { started, stop } = await instances(w, 1);
  try {
    assert.equal((await started[0]!.find("r1"))?.name, "admin");
  } finally {
    await stop();
  }
});

test("a replication that cannot follow its source is refused", () => {
  const readers = reader.compose({ byId: findRole, list: listRoles });
  const roleReaders = plug({ port: readers, bind: () => ({ byId: async () => null, list: async () => [] }) });
  const storage = { persist: () => () => undefined, bind: () => ({}) };
  assert.throws(() => replication({ roleReaders }), /an instance layer, a distributed layer or both/);
  assert.throws(
    () => replication({ roleReaders, local: replication.instance({ port: readers, ...storage }) }),
    /names the entity and the load/,
  );
  const listed = replication.instance({
    entity: "role",
    port: reader.compose({ list: listRoles }),
    load: listRoles,
    ...storage,
  });
  assert.throws(() => replication({ roleReaders, listed }), /through a byId reader/);
  const loads = replication.instance({ entity: "role", port: readers, load: listRoles, ...storage });
  const shared = replication.distributed({
    entity: "role",
    port: readers,
    namespace: "role",
    load: listRoles,
    order: () => 1,
  });
  assert.throws(() => replication({ roleReaders, loads, shared }), /the instance layer loads from it/);
  const elsewhere = plug({ port: reader.compose({ byId: findRole }), bind: () => ({ byId: async () => null }) });
  const found = replication.instance({
    entity: "role",
    port: reader.compose({ byId: findRole }),
    load: listRoles,
    ...storage,
  });
  assert.throws(() => replication({ elsewhere, found }), /loads through a reader of its source/);
});
