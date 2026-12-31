import type { BrokerInstance, BrokerStore } from "../src/index.ts";
import { brokerStore } from "../src/index.ts";
import type { LogRecord } from "@openknot-ts/logging";
import { logging } from "@openknot-ts/logging/wire";
import type { OutboxRecord, OutboxStore } from "@openknot-ts/outbox";
import { outboxStore } from "@openknot-ts/outbox";
import type { Definition } from "@openknot-ts/wire";
import { composeModule, defineApplication, runApplication, unit } from "@openknot-ts/wire";
import { once } from "node:events";
import type { AddressInfo, Socket } from "node:net";
import { connect, createServer } from "node:net";

/** A store the instances of a test share, which can fail as during an outage of the database. */
export function memoryBroker() {
  const members = new Map<string, BrokerInstance & { seen: number }>();
  const messages: { readonly instance: string; readonly message: string }[] = [];
  const state = { down: false, puts: 0 };
  const answer = <T>(work: () => T) => {
    if (state.down) {
      throw new Error("Database unavailable");
    }
    return work();
  };
  const store: BrokerStore = {
    join: async (instance) => answer(() => void members.set(instance.id, { ...instance, seen: performance.now() })),
    renew: async (id) =>
      answer(() => {
        const member = members.get(id);
        if (member !== undefined) {
          member.seen = performance.now();
        }
        return member !== undefined;
      }),
    members: async () =>
      answer(() => [...members.values()].map(({ seen, ...each }) => ({ ...each, silentMs: performance.now() - seen }))),
    leave: async (ids) =>
      answer(() => {
        for (const id of ids) {
          members.delete(id);
        }
        messages.splice(0, messages.length, ...messages.filter(({ instance }) => members.has(instance)));
      }),
    put: async (instance, message) =>
      answer(() => {
        state.puts++;
        messages.push({ instance, message });
      }),
    take: async (instance, limit) =>
      answer(() => {
        const taken = messages.filter((each) => each.instance === instance).slice(0, limit);
        for (const each of taken) {
          messages.splice(messages.indexOf(each), 1);
        }
        return taken.map(({ message }) => message);
      }),
  };
  return { store, state, members, messages };
}

interface Row extends OutboxRecord {
  owner?: string | undefined;
  until: number;
  attempts: number;
  setAside: boolean;
}

/** An outbox store the instances of a test share, with leases as short as the test needs. */
export function memoryOutbox(leaseMs = 30_000) {
  const rows: Row[] = [];
  const state = { completeFails: 0 };
  const owned = (ids: readonly string[], owner: string) =>
    rows.filter((row) => ids.includes(row.id) && row.owner === owner);
  const held = (row: Row, owner: string) =>
    row.owner !== undefined && row.owner !== owner && row.until >= performance.now();
  const pendingOf = (name: string, lane: number) =>
    rows.filter((row) => row.name === name && (row.lane ?? 0) === lane && !row.setAside);
  const store: OutboxStore = {
    async save(records) {
      rows.push(...records.map((record) => ({ ...record, until: 0, attempts: 0, setAside: false })));
    },
    async claim(name, owner, limit, lane = 0) {
      const pending = pendingOf(name, lane);
      if (pending.some((row) => held(row, owner))) {
        return [];
      }
      return pending.slice(0, limit).map((row) => {
        row.owner = owner;
        row.until = performance.now() + leaseMs;
        const { id, message, propagation, attempts } = row;
        return { id, name, message, propagation, attempts };
      });
    },
    async renew(ids, owner) {
      const claimed = owned(ids, owner);
      for (const row of claimed) {
        row.until = performance.now() + leaseMs;
      }
      return claimed.length === ids.length;
    },
    async heldFor(name, owner, lane = 0) {
      const pending = pendingOf(name, lane);
      return pending.length === 0
        ? undefined
        : Math.max(0, ...pending.filter((row) => held(row, owner)).map((row) => row.until - performance.now() + 1));
    },
    async lanes(name) {
      return [...new Set(rows.filter((row) => row.name === name && !row.setAside).map(({ lane = 0 }) => lane))];
    },
    async complete(ids) {
      if (state.completeFails > 0) {
        state.completeFails--;
        throw new Error("Database unavailable");
      }
      rows.splice(0, rows.length, ...rows.filter((row) => !ids.includes(row.id)));
    },
    async attempted(id, owner, _error, waitMs = 0) {
      for (const row of owned([id], owner)) {
        Object.assign(row, { attempts: row.attempts + 1, owner: "nobody", until: performance.now() + waitMs });
      }
    },
    async setAside(id, owner) {
      for (const row of owned([id], owner)) {
        Object.assign(row, { attempts: row.attempts + 1, owner: undefined, setAside: true });
      }
    },
    async release(ids, owner) {
      for (const row of owned(ids, owner)) {
        row.owner = undefined;
      }
    },
    stuck: async (attempts, name) =>
      rows
        .filter((row) => row.attempts >= attempts && (name === undefined || row.name === name))
        .map(({ id, name, attempts, setAside }) => ({ id, name, attempts, error: undefined, setAside })),
    async retry(id) {
      const row = rows.find((each) => each.id === id);
      if (row !== undefined) {
        Object.assign(row, { attempts: 0, owner: undefined, setAside: false });
      }
      return row?.name;
    },
    async discard(id) {
      rows.splice(0, rows.length, ...rows.filter((row) => row.id !== id));
    },
  };
  return { store, state, rows };
}

export const heartbeatMs = 200;

export interface InstanceOptions {
  readonly store: BrokerStore;
  readonly outbox?: OutboxStore;
  readonly env?: Readonly<Record<string, string>>;
  readonly stopTimeoutMs?: number;
}

/** Starts one application instance on loopback and keeps what it logs. */
export async function instance(
  definitions: readonly Definition[],
  { store, outbox, env, stopTimeoutMs }: InstanceOptions,
) {
  const logs: LogRecord[] = [];
  const app = await runApplication(
    defineApplication({
      modules: [
        composeModule({
          providers: [
            ...definitions,
            unit({ provides: brokerStore, factory: () => store }),
            unit({ provides: logging, factory: () => ({ write: (record) => void logs.push(record) }) }),
            ...(outbox === undefined ? [] : [unit({ provides: outboxStore, factory: () => outbox })]),
          ].map((source) => ({ source })),
        }),
      ],
    }),
    {
      stopOn: [],
      env: { BROKER_HOST: "127.0.0.1", BROKER_HEARTBEAT_MS: String(heartbeatMs), ...env },
      ...(stopTimeoutMs === undefined ? {} : { stopTimeoutMs }),
    },
  );
  return {
    app,
    logs,
    logged: (level: string, text: RegExp) =>
      logs.filter((record) => record.level === level && text.test(record.message)).length,
  };
}

/** A network path to an instance that a test can cut. */
export async function path() {
  const sockets = new Set<Socket>();
  const state = { target: 0, cut: false };
  const server = createServer((socket) => {
    if (state.cut) {
      socket.destroy();
      return;
    }
    const onward = connect(state.target, "127.0.0.1");
    for (const each of [socket, onward]) {
      sockets.add(each);
      each.on("error", () => undefined).on("close", () => (socket.destroy(), onward.destroy(), sockets.delete(each)));
    }
    socket.pipe(onward).pipe(socket);
  }).listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address() as AddressInfo;
  const free = createServer().listen(0, "127.0.0.1");
  await once(free, "listening");
  state.target = (free.address() as AddressInfo).port;
  free.close();
  await once(free, "close");
  const drop = () => {
    for (const each of sockets) {
      each.destroy();
    }
  };
  return {
    env: { BROKER_URL: `http://127.0.0.1:${port}`, BROKER_PORT: String(state.target) },
    cut() {
      state.cut = true;
      drop();
    },
    restore() {
      state.cut = false;
    },
    close() {
      drop();
      server.close();
    },
  };
}

/** Resolves once the condition holds; the test's own timeout ends a wait that never does. */
export async function until(condition: () => boolean): Promise<void> {
  while (!condition()) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}
