import type { BrokerStore } from "../src/index.ts";
import { brokerReplicationChannel } from "../src/replication.ts";
import { heartbeatMs, instance, memoryBroker, path, until } from "./fakes.ts";
import { reader, success } from "@openknot-ts/behavior";
import type {} from "@openknot-ts/behavior/wire";
import type { Upserted } from "@openknot-ts/flow";
import { command, upserted, writer } from "@openknot-ts/flow";
import type {} from "@openknot-ts/flow/wire";
import type { ReplicationMessage } from "@openknot-ts/replication";
import { replication, replicationChannel } from "@openknot-ts/replication";
import { plug, unit } from "@openknot-ts/wire";
import assert from "node:assert/strict";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";

interface Role {
  readonly entity: "role";
  readonly id: bigint;
  readonly name: string;
}
const findRole = reader<(id: bigint) => Promise<Role | undefined>>();
const listRoles = reader<() => Promise<readonly Role[]>>();
const saveRole = writer<(value: Role) => Promise<Upserted<Role>>>();

/** A table that the instances of a test share, each with its own memory over it. */
function roles() {
  const table = new Map<bigint, Role>([[1n, { entity: "role", id: 1n, name: "admin" }]]);
  const source = { byId: 0, list: 0 };
  const port = reader.compose({ byId: findRole, list: listRoles });
  const roleReaders = plug({
    port,
    bind: () => ({
      byId: async (id: bigint) => {
        source.byId++;
        return table.get(id);
      },
      list: async () => {
        source.list++;
        return [...table.values()];
      },
    }),
  });
  const saves = plug({
    port: saveRole,
    bind: () => async (value: Role) => {
      table.set(value.id, value);
      return upserted(value);
    },
  });
  const localRoles = unit({ factory: () => new Map<bigint, Role>() });
  const rolesLocal = replication.instance({
    entity: "role",
    requirements: { localRoles },
    port,
    load: listRoles,
    startup: "blocking",
    persist:
      ({ localRoles: local }) =>
      (changes) => {
        for (const change of changes) {
          if (change.type === "set") {
            local.set(change.key as bigint, change.value as Role);
          } else if (change.type === "delete") {
            local.delete(change.key as bigint);
          } else {
            local.clear();
          }
        }
      },
    bind: ({ localRoles: local }) => ({ byId: (id) => local.get(id) }),
  });
  const rename = command<string>()({
    requirements: { saveRole },
    run: async (name, ctx) => success(await ctx.saveRole({ entity: "role", id: 1n, name })),
  });
  const definitions = [
    ...Object.values(replication({ roleReaders, rolesLocal })),
    saves,
    rename,
    brokerReplicationChannel,
  ];
  return {
    table,
    source,
    start: async (store: BrokerStore, env?: Readonly<Record<string, string>>) => {
      const started = await instance(definitions, { store, ...(env === undefined ? {} : { env }) });
      const { app } = started;
      return {
        ...started,
        rename: (name: string) => app.withScope((scope) => scope.resolve(rename)(name)),
        /** What the instance's memory holds, whatever the source would answer. */
        remembered: () => app.withScope(async (scope) => (await scope.resolve(localRoles)).get(1n)?.name),
      };
    },
  };
}

type Instance = Awaited<ReturnType<ReturnType<typeof roles>["start"]>>;

async function remembers(each: Instance, name: string): Promise<void> {
  while ((await each.remembered()) !== name) {
    await sleep(10);
  }
}

test("a commit on one instance reaches the memory of the others through the broker", { timeout: 10_000 }, async () => {
  const { store } = memoryBroker();
  const { source, start } = roles();
  const all = [await start(store), await start(store), await start(store)];
  try {
    await all[0]!.rename("owner");
    await Promise.all(all.map((each) => remembers(each, "owner")));
    await all[2]!.rename("root");
    await Promise.all(all.map((each) => remembers(each, "root")));
    // Instances that start or stop make none of the others load again.
    assert.equal(source.list, 3);
    await all.pop()!.app.stop();
    await sleep(heartbeatMs * 2);
    assert.equal(source.list, 3);
  } finally {
    await Promise.all(all.map(({ app }) => app.stop()));
  }
});

test("an instance out of reach hears of a commit through the database", { timeout: 20_000 }, async () => {
  const { store } = memoryBroker();
  const network = await path();
  const { source, start } = roles();
  const a = await start(store);
  const b = await start(store, network.env);
  try {
    network.cut();
    await a.rename("owner");
    await remembers(b, "owner");
    assert.equal(source.list, 2);
  } finally {
    await Promise.all([a.app.stop(), b.app.stop()]);
    network.close();
  }
});

test("a change that neither way could carry is made up for once one is back", { timeout: 20_000 }, async (t) => {
  for (const back of ["network", "database"] as const) {
    await t.test(back, async () => {
      const { store, state } = memoryBroker();
      const network = await path();
      const { start } = roles();
      const a = await start(store);
      const b = await start(store, network.env);
      try {
        network.cut();
        state.down = true;
        await a.rename("owner");
        await until(() => a.logged("error", /openknot.broker failed/) === 1);
        assert.equal(await b.remembered(), "admin");
        // The greeting that tells of the loss follows the first answer of the database.
        state.down = false;
        if (back === "network") {
          network.restore();
        }
        await remembers(b, "owner");
      } finally {
        state.down = false;
        await Promise.all([a.app.stop(), b.app.stop()]);
        network.close();
      }
    });
  }
});

test("an instance that dies before it tells of its commit leaves no stale memory", { timeout: 10_000 }, async () => {
  const { store, members } = memoryBroker();
  const { table, start } = roles();
  const [a, b] = [await start(store), await start(store)];
  try {
    members.set("dying", { id: "dying", url: "http://127.0.0.1:1", token: "t", seen: performance.now() });
    table.set(1n, { entity: "role", id: 1n, name: "owner" });
    await Promise.all([remembers(a, "owner"), remembers(b, "owner")]);
    assert.equal(members.size, 2);
  } finally {
    await Promise.all([a.app.stop(), b.app.stop()]);
  }
});

test("an instance taken for dead loads again once the others know it", { timeout: 10_000 }, async () => {
  const { store, members } = memoryBroker();
  const { table, start } = roles();
  const [a, b] = [await start(store), await start(store)];
  try {
    const channel = await b.app.withScope((scope) => scope.resolve(replicationChannel));
    const heard: string[] = [];
    await channel.subscribe({
      message: () => undefined,
      lost: () => void heard.push("lost"),
      restored: () => void heard.push("restored"),
    });
    const [, second] = [...members.keys()];
    table.set(1n, { entity: "role", id: 1n, name: "missed" });
    members.delete(second!);
    await remembers(b, "missed");
    assert.deepEqual(heard, ["lost", "restored"]);
    await a.rename("owner");
    await remembers(b, "owner");
  } finally {
    await Promise.all([a.app.stop(), b.app.stop()]);
  }
});

test("an instance hears what it missed before one that it could not greet knew it", { timeout: 20_000 }, async (t) => {
  for (const met of ["in the database", "by a later greeting"] as const) {
    await t.test(met, async () => {
      const { store } = memoryBroker();
      const network = await path();
      const { start } = roles();
      const frozen = Promise.withResolvers<boolean>();
      // One that only a greeting can tell of the other does not look at the database again.
      const a = await start(met === "in the database" ? store : { ...store, renew: () => frozen.promise }, network.env);
      network.cut();
      const b = await start(store);
      try {
        await a.rename("owner");
        assert.equal(await b.remembered(), "admin");
        network.restore();
        await remembers(b, "owner");
        // It heard of the loss itself, rather than of an instance taken for dead.
        assert.equal(b.logged("warn", /stopped responding/), 0);
      } finally {
        frozen.resolve(true);
        await Promise.all([a.app.stop(), b.app.stop()]);
        network.close();
      }
    });
  }
});

test(
  "the channel delivers what a replication published, and stops with its subscription",
  { timeout: 10_000 },
  async () => {
    const { store } = memoryBroker();
    const [a, b] = [
      await instance([brokerReplicationChannel], { store }),
      await instance([brokerReplicationChannel], { store }),
    ];
    const channelOf = ({ app }: typeof a) => app.withScope((scope) => scope.resolve(replicationChannel));
    try {
      const received: ReplicationMessage[] = [];
      const subscription = await (
        await channelOf(b)
      ).subscribe({
        message: (message) => void received.push(message),
        lost: () => undefined,
        restored: () => undefined,
      });
      const message: ReplicationMessage = {
        type: "changes",
        origin: "a",
        keyspace: "role:v1",
        changes: [{ entity: "role", id: 1n, order: 2n, type: "set" }],
      };
      await (await channelOf(a)).publish(message);
      await until(() => received.length === 1);
      assert.deepEqual(received, [message]);
      await subscription.close();
      await (await channelOf(b)).publish(message);
      assert.equal(received.length, 1);
    } finally {
      await Promise.all([a.app.stop(), b.app.stop()]);
    }
  },
);
