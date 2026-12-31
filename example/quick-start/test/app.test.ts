import { Log } from "../src/app/behavior/models/log.ts";
import { Role } from "../src/app/behavior/models/role.ts";
import { createRoleOp, createLogFromRoleOp } from "../src/app/behavior/operations.ts";
import { createRoleExposure } from "../src/app/flow/exposures.ts";
import { roleChangedListener } from "../src/app/flow/listeners.ts";
import { saveLogWriter, saveRoleWriter, userHasAccessToRole } from "../src/app/flow/ports.ts";
import { application } from "../src/container/application.ts";
import { channels, roleEvents } from "../src/plugs/channels/index.ts";
import {
  accessConfig,
  database,
  databaseHealth,
  transaction,
  roles,
  logs,
  io,
  storage,
} from "../src/plugs/io/index.ts";
import { trpcRouter } from "../src/plugs/transport/index.ts";
import type { AppRouter } from "../src/plugs/transport/index.ts";
import { deleted, standalone, success } from "@openknot-ts/behavior";
import type { ModelWriterMethods, UowActive, UowCommitted } from "@openknot-ts/flow";
import {
  defaultUnitOfWork,
  hook,
  InputCancelledError,
  InternalFlowError,
  unitOfWork,
  upserted,
} from "@openknot-ts/flow";
import { executionActorResolver as actorResolver } from "@openknot-ts/flow/wire";
import { httpServer } from "@openknot-ts/knot-http-node";
import type { TraceSpan, Tracing } from "@openknot-ts/tracing";
import { trace } from "@openknot-ts/tracing/wire";
import { createTrpcContext } from "@openknot-ts/trpc-context";
import { trpcContextFactory } from "@openknot-ts/trpc-context/wire";
import { trpc } from "@openknot-ts/trpc-router";
import type { Application } from "@openknot-ts/wire";
import {
  plug,
  composeModule,
  defineApplication,
  hook as lifecycleHook,
  override,
  runApplication,
  unit,
} from "@openknot-ts/wire";
import { TRPCClientError, createTRPCClient, httpLink } from "@trpc/client";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { format, stripVTControlCharacters } from "node:util";

const input = { id: "r1", name: "Dispatcher", active: true };
function fakeRoleWriter(upsert: ModelWriterMethods<typeof Role>["upsert"]): ModelWriterMethods<typeof Role> {
  return {
    upsert,
    upsertAll: (states) => Promise.all(states.map(upsert)),
    delete: async (state) => deleted(state),
    deleteAll: async (states) => states.map(deleted),
  };
}
function versionedRole(role: { id: string; name: string; active: boolean }) {
  return { ...role, version: 1 };
}

function client(url: string, token = "example-token", headers: Record<string, string> = {}) {
  return createTRPCClient<AppRouter>({
    links: [httpLink({ url: `${url}/trpc`, headers: { authorization: `Bearer ${token}`, ...headers } })],
  });
}
async function status(url: string, path: string): Promise<number> {
  const response = await fetch(`${url}${path}`);
  await response.body?.cancel();
  return response.status;
}
function code(expected: string) {
  return (error: unknown) => error instanceof TRPCClientError && error.data?.code === expected;
}

const directory = mkdtempSync(join(tmpdir(), "openknot-quick-start-"));
after(() => {
  rmSync(directory, { recursive: true, force: true });
});
let databases = 0;

/** An environment of its own for each test: ephemeral ports, a database file, and the example defaults otherwise. */
const testEnv = () => ({
  PORT: "0",
  BROKER_HOST: "127.0.0.1",
  DATABASE_URL: `file:${join(directory, `${++databases}.db`)}`,
});

/** What the database holds, seen from outside the application, also after it stopped. */
async function stored(env: { readonly DATABASE_URL: string }, sql: string) {
  const client = new DatabaseSync(env.DATABASE_URL);
  try {
    return client
      .prepare(sql)
      .all()
      .map((row) => ({ ...row }));
  } finally {
    client.close();
  }
}

/** Waits for what a listener does on its own, after the command that published the event has answered. */
async function until<T>(read: () => Promise<T>, done: (value: T) => boolean): Promise<T> {
  for (;;) {
    const value = await read();
    if (done(value)) {
      return value;
    }
    await sleep(10);
  }
}

const createdLog = { id: "r1", action: 'Created role "Dispatcher"' };

test("models validate and normalize state, and expose mutations directly", () => {
  const created = Role.create({ ...input, name: "  Dispatcher  " });
  assert.ok(!created.isError);
  assert.deepEqual(created.value, input);
  assert.ok(Object.isFrozen(created.value));
  const renamed = Role.rename(created.value, "  Manager  ");
  assert.ok(!renamed.isError);
  assert.deepEqual(renamed.value, { ...input, name: "Manager" });
  assert.equal(created.value.name, "Dispatcher");
  assert.equal(Role.rename(created.value, " ").isError, true);
  const log = Log.createFromRole(created.value);
  assert.ok(!log.isError);
  assert.deepEqual(log.value, { id: "r1", action: 'Created role "Dispatcher"' });
});

test("pure operations return created state and their declared events", async () => {
  const role = await standalone(createRoleOp)(input);
  assert.ok(!role.isError);
  assert.deepEqual(role.value.output, { changeType: "created", next: input });
  assert.deepEqual(role.value.events, [{ type: "RoleChanged", role: input }]);
  const log = await standalone(createLogFromRoleOp)(role.value.events[0]!);
  assert.ok(!log.isError);
  assert.deepEqual(log.value.output, { changeType: "created", next: createdLog });
  const invalid = await standalone(createRoleOp)({ ...input, name: " " });
  assert.ok(invalid.isError && invalid.error.name === "ModelValidationError");
});

test("native persistence writers return upsert results for inserts and updates", async () => {
  const app = await runApplication(application, { env: testEnv() });
  try {
    await app.withScope(async (scope) => {
      const saveRole = scope.resolve(saveRoleWriter);
      const inserted = await saveRole.upsert(input);
      assert.deepEqual({ id: inserted.next.id, name: inserted.next.name, active: inserted.next.active }, input);
      assert.equal(inserted.next.version, 1);
      assert.ok(Object.isFrozen(inserted));
      assert.notEqual(inserted.next, input, "The result is the native returned row, not the submitted object.");
      const changed = { ...inserted.next, name: "Manager" };
      const updated = await saveRole.upsert(changed);
      assert.equal(updated.next.name, "Manager");
      assert.equal(updated.next.version, 2);
      assert.deepEqual(await app.resolve(database).select().from(roles), [updated.next]);
      const log = { id: input.id, action: "Stored log" };
      assert.deepEqual(await scope.resolve(saveLogWriter)(log), upserted(log));
      assert.deepEqual(await app.resolve(database).select().from(logs), [log]);
    });
  } finally {
    await app.stop();
  }
});

test("the log listener saves its log once, however often the event is delivered", async () => {
  const app = await runApplication(defineApplication({ inputs: [roleChangedListener], modules: [io] }), {
    env: testEnv(),
  });
  try {
    const deliver = (name: string) =>
      app.resolve(roleChangedListener)({
        input: { type: "RoleChanged", role: { ...input, name } },
        trigger: { messageId: "m1" },
      });
    await deliver(input.name);
    await deliver("Renamed");
    assert.deepEqual(await app.resolve(database).select().from(logs), [createdLog]);
  } finally {
    await app.stop();
  }
});

test("tRPC create role saves and publishes, then the listener creates the log", { timeout: 5_000 }, async () => {
  const env = testEnv();
  const app = await runApplication(application, { env });
  const data = app.resolve(database),
    server = app.resolve(httpServer);
  const waiting = () => stored(env, "select id from openknot_outbox");
  try {
    const api = client(server.url, app.resolve(accessConfig).ACCESS_TOKEN);
    assert.equal(await status(server.url, "/health"), 200);
    for (const path of ["/fake/getState", "/trpcxgetState"]) {
      const response = await fetch(`${server.url}${path}`, {
        headers: { authorization: `Bearer ${app.resolve(accessConfig).ACCESS_TOKEN}` },
      });
      assert.equal(response.status, 404, path);
      await response.body?.cancel();
    }
    const anonymous = await fetch(`${server.url}/trpc/getState`);
    assert.equal(anonymous.status, 401);
    assert.partialDeepStrictEqual(await anonymous.json(), {
      error: { data: { code: "UNAUTHORIZED", authenticationError: { type: "ActorAuthenticationError" } } },
    });
    await assert.rejects(client(server.url, "").createRole.mutate(input), code("UNAUTHORIZED"));
    await assert.rejects(client(server.url, "invalid").getState.query(), code("UNAUTHORIZED"));
    await assert.rejects(api.createRole.mutate({ ...input, name: " " }), code("INTERNAL_SERVER_ERROR"));
    // @ts-expect-error The network boundary must reject a wrong primitive type.
    await assert.rejects(api.createRole.mutate({ ...input, active: "yes" }), code("BAD_REQUEST"));
    assert.deepEqual(await data.select().from(roles), []);
    assert.deepEqual(await waiting(), []);
    assert.deepEqual(await api.createRole.mutate({ ...input, name: "  Dispatcher  " }), input);
    const state = { roles: [input], logs: [createdLog] };
    assert.deepEqual(
      await until(
        () => api.getState.query(),
        ({ logs }) => logs.length > 0,
      ),
      state,
    );
    await assert.rejects(api.createRole.mutate({ ...input, name: "Duplicate" }), code("CONFLICT"));
    assert.deepEqual(await api.getState.query(), state);
    assert.deepEqual(await until(waiting, ({ length }) => length === 0), [], "The refused write publishes nothing.");
  } finally {
    await app.stop();
  }
  assert.equal(server.listening, false);
  assert.equal(data.$client.isOpen, false);
});

test("HTTP probes follow the lifecycle, and a failing database turns only health down", async () => {
  let databaseUp = true;
  const readiness: string[] = [];
  const observe = (phase: string) =>
    lifecycleHook({
      requirements: { httpServer },
      async run({ httpServer }) {
        readiness.push(`${phase}: ${await status(httpServer.url, "/readyz")}`);
      },
    });
  const { startupTasks, shutdownTasks } = application.options;
  const app = await runApplication(
    defineApplication({
      ...application.options,
      // The host listens before startup tasks and drains after shutdown tasks.
      startupTasks: [...startupTasks, observe("starting")],
      shutdownTasks: [observe("stopping"), ...shutdownTasks],
    }),
    {
      env: testEnv(),
      overrides: [override(databaseHealth, { name: "database", check: async () => (databaseUp ? "up" : "down") })],
    },
  );
  try {
    const url = app.resolve(httpServer).url;
    const probes = () => Promise.all(["/livez", "/readyz", "/health"].map((path) => status(url, path)));
    assert.deepEqual(await probes(), [200, 200, 200]);
    databaseUp = false;
    // A failing dependency turns health down without withdrawing readiness or restarting the process.
    assert.deepEqual(await probes(), [200, 200, 503]);
  } finally {
    await app.stop();
  }
  assert.deepEqual(readiness, ["starting: 503", "stopping: 503"]);
});

test("a listener failure stays with the listener: the role is created and its event waits for another try", async (t) => {
  const reported = Promise.withResolvers<unknown[]>();
  t.mock.method(console, "error", (...args: unknown[]) => {
    reported.resolve(args);
  });
  const env = testEnv();
  const app: Application = await runApplication(application, {
    env,
    overrides: [
      override(saveLogWriter, async (log) => {
        const session = await app.resolve(transaction).current();
        assert.ok(session === app.resolve(transaction).session, "The write opens the command's transaction.");
        await session.insert(logs).values(log);
        throw new Error("private storage failure");
      }),
    ],
  });
  try {
    assert.deepEqual(await client(app.resolve(httpServer).url).createRole.mutate(input), input);
    const written = await reported.promise;
    assert.match(
      stripVTControlCharacters(format(...written)),
      / ERROR listener role-log failed /,
      "Flow logs the listener's defect by default.",
    );
    assert.ok(written.some((value) => InternalFlowError.is(value)));
    assert.deepEqual(await app.resolve(database).select().from(roles), [versionedRole(input)]);
    const failed = () => stored(env, "select name, attempts from openknot_outbox where attempts > 0");
    assert.deepEqual(await until(failed, ({ length }) => length > 0), [{ name: "roles.log", attempts: 1 }]);
    assert.deepEqual(await stored(env, "select * from logs"), [], "The failed log rolls back its real INSERT.");
  } finally {
    await app.stop();
  }
  // The next start runs it.
  const next = await runApplication(application, { env });
  try {
    const saved = await until(
      () => next.resolve(database).select().from(logs),
      ({ length }) => length > 0,
    );
    assert.deepEqual(saved, [createdLog]);
  } finally {
    await next.stop();
  }
});

test("shutdown waits for the listener that is running", async () => {
  const entered = Promise.withResolvers<void>(),
    finish = Promise.withResolvers<void>();
  const env = testEnv();
  const app = await runApplication(application, {
    env,
    overrides: [
      override(saveLogWriter, async (log) => {
        entered.resolve();
        await finish.promise;
        return upserted(log);
      }),
    ],
  });
  const server = app.resolve(httpServer);
  const created = await app.resolve(createRoleExposure)({
    input,
    userHasAccessToRoleGuard: undefined,
    actor: { userId: "example-user" },
  });
  assert.deepEqual(created, input, "The command answers without waiting for the listener.");
  await entered.promise;
  const stopping = app.stop();
  try {
    assert.equal(app.status, "stopping");
    finish.resolve();
    await stopping;
    assert.equal(server.listening, false);
    assert.deepEqual(await stored(env, "select id from openknot_outbox"), [], "The event was handled.");
  } finally {
    finish.resolve();
    await app.stop();
  }
});

test("a request still running when shutdown begins keeps its event for the listener", async (t) => {
  const entered = Promise.withResolvers<void>(),
    finish = Promise.withResolvers<void>();
  const env = testEnv();
  const app = await runApplication(application, {
    env,
    overrides: [
      override(
        saveRoleWriter,
        fakeRoleWriter(async (role) => {
          entered.resolve();
          await finish.promise;
          return upserted(versionedRole(role));
        }),
      ),
    ],
  });
  const server = app.resolve(httpServer);
  const close = server.native.close;
  t.mock.method(server.native, "close", function (this: typeof server.native, callback?: (error?: Error) => void) {
    const result = close.call(this, callback);
    // The command publishes only after the host has stopped intake.
    finish.resolve();
    return result;
  });
  const request = client(server.url).createRole.mutate(input);
  try {
    await entered.promise;
    await app.stop();
    assert.deepEqual(await request, input);
  } finally {
    finish.resolve();
    await app.stop();
  }
  // Handled while the application stopped, or by the next start.
  const next = await runApplication(application, { env });
  try {
    const saved = await until(
      () => next.resolve(database).select().from(logs),
      ({ length }) => length > 0,
    );
    assert.deepEqual(saved, [createdLog]);
  } finally {
    await next.stop();
  }
});

test("a request admitted before shutdown begins is still answered while the host drains", async () => {
  const resolving = Promise.withResolvers<void>(),
    resume = Promise.withResolvers<void>();
  const app = await runApplication(application, {
    env: testEnv(),
    overrides: [
      override(actorResolver, async () => {
        resolving.resolve();
        await resume.promise;
        return { userId: "example-user" };
      }),
    ],
  });
  const request = client(app.resolve(httpServer).url).getState.query();
  await resolving.promise;
  const stopping = app.stop();
  try {
    resume.resolve();
    assert.deepEqual((await request).roles, []);
  } finally {
    resume.resolve();
    await stopping;
  }
});

test("DI overrides reach tRPC and each application has its own instances and state", async () => {
  let contexts = 0;
  const context = createTrpcContext();
  const first = await runApplication(application, {
    env: testEnv(),
    overrides: [
      override(trpcContextFactory, (...args) => {
        contexts++;
        return context(...args);
      }),
    ],
  });
  let second: Awaited<ReturnType<typeof runApplication>> | undefined;
  try {
    second = await runApplication(application, { env: testEnv() });
    assert.notEqual(first.resolve(trpc), second.resolve(trpc));
    assert.notEqual(first.resolve(trpcRouter), second.resolve(trpcRouter));
    assert.notEqual(first.resolve(database), second.resolve(database));
    await client(first.resolve(httpServer).url).createRole.mutate(input);
    assert.equal(contexts, 1);
    assert.deepEqual(await client(second.resolve(httpServer).url).getState.query(), { roles: [], logs: [] });
    await first.withScope(async (scope) => {
      const writer = scope.resolve(saveLogWriter);
      assert.equal(writer, scope.resolve(saveLogWriter));
    });
  } finally {
    await Promise.all([first.stop(), second?.stop()]);
  }
});

test("cancellation before admission performs no persistence or publication", async () => {
  const app = await runApplication(application, { env: testEnv() });
  try {
    const cancelled = app.resolve(createRoleExposure)({
      input,
      userHasAccessToRoleGuard: undefined,
      actor: { userId: "example-user" },
      signal: AbortSignal.abort(),
    });
    await assert.rejects(cancelled, InputCancelledError.is);
    assert.deepEqual(await app.resolve(database).select().from(roles), []);
    assert.deepEqual(await app.resolve(database).all("select id from openknot_outbox"), []);
  } finally {
    await app.stop();
  }
});

test("a role and its event commit together, before the after-commit hooks", async () => {
  const waiting = "select name from openknot_outbox";
  const seen: unknown[] = [];
  const env = testEnv();
  const beforeCommit = hook<UowActive>()({
    requirements: { transaction },
    run: async (_, ctx) => {
      assert.ok(ctx.transaction.session);
      seen.push((await ctx.transaction.session.select().from(roles)).length, await stored(env, waiting));
      return success();
    },
  });
  const afterCommit = hook<UowCommitted>()({
    requirements: { database, transaction },
    run: async (_, ctx) => {
      assert.equal(ctx.transaction.session, undefined);
      seen.push((await ctx.database.select().from(roles)).length, await stored(env, waiting));
      return success();
    },
  });
  const selected = unitOfWork({ hooks: { beforeCommit: [beforeCommit], afterCommit: [afterCommit] } });
  const binding = plug({
    port: selected,
    requirements: { transaction },
    bind: ({ transaction }) => transaction,
  });
  const app = await runApplication(
    defineApplication({
      inputs: [createRoleExposure],
      modules: [
        composeModule({
          modules: [io.exclude([storage.unitOfWork]), channels.exclude([roleEvents])],
          providers: {
            binding,
            selection: unit({
              provides: defaultUnitOfWork,
              lifetime: "scoped",
              requirements: { selected },
              factory: ({ selected }) => selected,
            }),
          },
        }),
      ],
    }),
    { env },
  );
  try {
    await app.resolve(createRoleExposure)({
      input,
      userHasAccessToRoleGuard: undefined,
      actor: { userId: "example-user" },
    });
    assert.deepEqual(seen, [1, [], 1, [{ name: "roles.log" }]]);
  } finally {
    await app.stop();
  }
});

test("an event carries only W3C context", async () => {
  const propagation = {
    traceparent: "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01",
    tracestate: "vendor=value",
  };
  const env = testEnv();
  const app = await runApplication(
    defineApplication({ inputs: [createRoleExposure], modules: [io, channels.exclude([roleEvents])] }),
    { env },
  );
  try {
    await app.resolve(createRoleExposure)({
      input,
      userHasAccessToRoleGuard: undefined,
      actor: { userId: "example-user" },
      propagation,
    });
    const [event] = await stored(env, "select message, propagation from openknot_outbox");
    assert.deepEqual(JSON.parse(String(event!.message)), { type: "RoleChanged", role: input });
    assert.deepEqual(JSON.parse(String(event!.propagation)), propagation);
  } finally {
    await app.stop();
  }
});

test(
  "shutdown answers a running HTTP command and commits its role with its event",
  {
    timeout: 5_000,
  },
  async () => {
    const entered = Promise.withResolvers<void>(),
      finish = Promise.withResolvers<void>();
    const env = testEnv();
    const app: Application = await runApplication(application, {
      env,
      overrides: [
        override(
          saveRoleWriter,
          fakeRoleWriter(async (role) => {
            const session = await app.resolve(transaction).current();
            assert.ok(session === app.resolve(transaction).session, "The write opens the command's transaction.");
            const stored = versionedRole(role);
            await session.insert(roles).values(stored);
            entered.resolve();
            await finish.promise;
            return upserted(stored);
          }),
        ),
      ],
    });
    const server = app.resolve(httpServer),
      data = app.resolve(database);
    const pending = fetch(`${server.url}/trpc/createRole`, {
      method: "POST",
      headers: { authorization: "Bearer example-token", "content-type": "application/json" },
      body: JSON.stringify(input),
    });
    await entered.promise;
    const stopping = app.stop();
    try {
      assert.equal(app.status, "stopping");
      assert.equal(data.$client.isOpen, true);
      finish.resolve();
      const response = await pending;
      assert.equal(
        response.headers.get("connection"),
        "close",
        "A response sent while stopping closes its connection.",
      );
      assert.deepEqual(await response.json(), { result: { data: input } });
      await stopping;
      assert.deepEqual(await stored(env, "select id from roles"), [{ id: "r1" }]);
      // The event was handled while the application stopped, or waits for the next start.
      const kept = await stored(env, "select id from logs union all select name from openknot_outbox");
      assert.equal(kept.length, 1);
      assert.equal(server.listening, false);
      assert.equal(data.$client.isOpen, false);
    } finally {
      finish.resolve();
      await pending.catch(() => {});
      await app.stop();
    }
  },
);

test("HTTP resolves a trusted actor and carries trace context to the listener", async () => {
  const spans: TraceSpan[] = [];
  const tracing: Tracing = {
    propagationFields: ["traceparent", "tracestate"],
    run: async (span, work) => {
      spans.push(span);
      return work();
    },
    capture: () => undefined,
    bind: (work) => work,
  };
  const observability = composeModule({
    providers: {
      tracing: unit({ provides: trace, factory: () => tracing }),
    },
  });
  const configured = defineApplication({
    ...application.options,
    modules: observability.requiredBy(...application.options.modules.selections),
  });
  const app = await runApplication(configured, {
    env: testEnv(),
    overrides: [
      override(actorResolver, async (_token, { signal } = {}) => {
        signal?.throwIfAborted();
        return { userId: "trusted-user" };
      }),
      override(userHasAccessToRole, async (userId) => {
        assert.equal(userId, "trusted-user");
        return true;
      }),
    ],
  });
  assert.equal(app.resolve(roleChangedListener).tracing, tracing);
  const traceparent = "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01";
  try {
    await client(app.resolve(httpServer).url, "example-token", {
      traceparent,
      tracestate: "vendor=value",
      "x-openknot-actor-id": "untrusted",
    }).createRole.mutate(input);
    await until(
      () => app.resolve(database).select().from(logs),
      ({ length }) => length > 0,
    );
    assert.ok(spans.every((span) => !Object.hasOwn(span, "execution")));
    assert.ok(spans.every((span) => span.propagation?.authorization === undefined));
    assert.ok(spans.some((span) => span.name === "openknot.listener" && span.propagation?.traceparent === traceparent));
    assert.ok(spans.some((span) => span.name === "openknot.guard"));
  } finally {
    await app.stop();
  }
});

test("HTTP tuning and the application's tRPC body limit are independently configurable", async () => {
  const app = await runApplication(application, {
    env: {
      ...testEnv(),
      HTTP_KEEP_ALIVE_TIMEOUT_MS: "15000",
      HTTP_REQUEST_TIMEOUT_MS: "45000",
      TRPC_MAX_BODY_SIZE: "64",
    },
  });
  try {
    const server = app.resolve(httpServer);
    assert.equal(server.native.keepAliveTimeout, 15_000);
    assert.equal(server.native.requestTimeout, 45_000);
    assert.equal(server.native.headersTimeout, 45_000);
    const response = await fetch(`${server.url}/trpc/createRole`, {
      method: "POST",
      headers: { authorization: "Bearer example-token", "content-type": "application/json" },
      body: JSON.stringify({ id: "oversized", name: "r".repeat(128), active: true }),
    });
    assert.equal(response.status, 413);
    await response.text();
    assert.deepEqual(await client(server.url).getState.query(), { roles: [], logs: [] });
  } finally {
    await app.stop();
  }
});

test("repeated start, requests and stop leave no connection, timer or process listener behind", async () => {
  // Closed handles leave libuv in the close phase that follows the current turn of the event loop.
  const resources = async () => {
    await new Promise((resolve) => setImmediate(resolve));
    await new Promise((resolve) => setImmediate(resolve));
    return process.getActiveResourcesInfo().sort();
  };
  const signals = () => ["SIGINT", "SIGTERM"].map((name) => process.listenerCount(name));
  const before = { resources: await resources(), signals: signals() };
  for (let index = 0; index < 5; index++) {
    const app = await runApplication(application, { env: testEnv() });
    try {
      const api = client(app.resolve(httpServer).url);
      await api.createRole.mutate({ ...input, id: `cycle${index}` });
      await api.getState.query();
    } finally {
      await app.stop();
    }
  }
  assert.deepEqual({ resources: await resources(), signals: signals() }, before);
});
