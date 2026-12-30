import type { LifecycleEvent } from "@openknot-ts/wire";
import {
  defineApplication,
  describeApplication,
  hook,
  override,
  resource,
  runApplication,
  unit,
} from "@openknot-ts/wire";
import assert from "node:assert/strict";
import { test } from "node:test";

function tracked(events: string[], name: string) {
  return resource({
    async initialize() {
      events.push(`${name}:open`);
      return { value: name, release: () => void events.push(`${name}:close`) };
    },
  });
}

/** An observer that records each event among what else happens, and keeps the events themselves. */
function recording(events: string[] = []) {
  const received: LifecycleEvent[] = [];
  const observer = unit({
    factory: () => received,
    onLifecycle(value, event) {
      events.push(event.type);
      value.push(event);
    },
  });
  return { observer, received };
}

test("an observer sees the lifecycle around everything the application opens, and closes", async () => {
  const events: string[] = [];
  const sink = tracked(events, "sink");
  const database = tracked(events, "database");
  const observer = unit({
    requirements: { sink },
    factory: () => events,
    onLifecycle: (value, event) => void value.push(event.type),
  });
  const startupTask = hook({ run: () => void events.push("startup task") });
  const shutdownTask = hook({ run: () => void events.push("shutdown task") });
  const app = await runApplication(
    defineApplication({
      modules: [database, observer],
      startupTasks: [startupTask],
      shutdownTasks: [shutdownTask],
    }),
  );
  await app.stop();
  assert.deepEqual(events, [
    "sink:open",
    "starting",
    "database:open",
    "startup task",
    "ready",
    "stopping",
    "shutdown task",
    "database:close",
    "stopped",
    "sink:close",
  ]);
});

test("resourceOrder still holds for what an observer needs", async () => {
  const events: string[] = [];
  const telemetry = tracked(events, "telemetry");
  const sink = tracked(events, "sink");
  const database = tracked(events, "database");
  const observer = unit({
    requirements: { sink },
    factory: () => events,
    onLifecycle: (value, event) => void value.push(event.type),
  });
  const application = defineApplication({ modules: [database, telemetry, observer], resourceOrder: [telemetry] });
  const app = await runApplication(application);
  await app.stop();
  assert.deepEqual(events, [
    "telemetry:open",
    "sink:open",
    "starting",
    "database:open",
    "ready",
    "stopping",
    "database:close",
    "stopped",
    "sink:close",
    "telemetry:close",
  ]);
  const { definitions } = await describeApplication(application);
  assert.equal(definitions.filter(({ roles }) => roles.includes("resource")).length, 3);
});

test("events carry durations, and a stop the reason of the signal that asked for it", async () => {
  const { observer, received } = recording();
  const controller = new AbortController();
  const app = await runApplication(defineApplication({ modules: [observer] }), { signal: controller.signal });
  const reason = new Error("replaced by a newer version");
  controller.abort(reason);
  await app.stopped;
  const [starting, ready, stopping, stopped] = received;
  assert.equal(received.length, 4);
  assert.deepEqual(starting, { type: "starting" });
  assert.ok(ready?.type === "ready" && ready.durationMs > 0);
  assert.ok(stopping?.type === "stopping" && stopping.reason === reason);
  assert.ok(stopped?.type === "stopped" && stopped.durationMs > 0 && stopped.error === undefined);
  assert.ok(received.every((event) => Object.isFrozen(event)));
});

test("a failed startup is reported with its error, then its end", async () => {
  const { observer, received } = recording();
  const failure = new Error("connection refused");
  const database = resource({ initialize: () => Promise.reject(failure) });
  await assert.rejects(
    runApplication(defineApplication({ modules: [database, observer] })),
    (error) => error === failure,
  );
  assert.deepEqual(
    received.map(({ type }) => type),
    ["starting", "failed", "stopped"],
  );
  assert.ok(received[1]?.type === "failed" && received[1].error === failure);
});

test("a cancelled startup is a stop with its reason, not a failure", async () => {
  const { observer, received } = recording();
  const controller = new AbortController();
  const reason = new Error("no longer needed");
  const database = resource({
    async initialize(_, { signal }) {
      controller.abort(reason);
      signal.throwIfAborted();
      return { value: "database", release() {} };
    },
  });
  await assert.rejects(
    runApplication(defineApplication({ modules: [database, observer] }), { signal: controller.signal }),
    (error) => error === reason,
  );
  assert.deepEqual(
    received.map(({ type }) => type),
    ["starting", "stopping", "stopped"],
  );
  assert.ok(received[1]?.type === "stopping" && received[1].reason === reason);
});

test("the end reports every step that failed while closing", async () => {
  const { observer, received } = recording();
  const failure = new Error("could not flush");
  const database = resource({
    initialize: async () => ({ value: "database", release: () => Promise.reject(failure) }),
  });
  const app = await runApplication(defineApplication({ modules: [database, observer] }));
  await assert.rejects(app.stop(), AggregateError);
  const stopped = received.at(-1);
  assert.ok(stopped?.type === "stopped");
  assert.deepEqual(stopped.error?.errors, [failure]);
});

test("an observer that throws fails the startup, and joins the errors of a shutdown it cannot interrupt", async () => {
  const events: string[] = [];
  const database = tracked(events, "database");
  const throwsOn = (type: LifecycleEvent["type"]) =>
    unit({
      factory: () => type,
      onLifecycle(value, event) {
        if (event.type === value) {
          throw new Error(`refused ${value}`);
        }
      },
    });
  await assert.rejects(runApplication(defineApplication({ modules: [database, throwsOn("ready")] })), /refused ready/);
  assert.deepEqual(events.splice(0), ["database:open", "database:close"]);

  for (const type of ["stopping", "stopped"] as const) {
    const app = await runApplication(defineApplication({ modules: [database, throwsOn(type)] }));
    await assert.rejects(app.stop(), (error: AggregateError) => /refused/.test(error.errors[0].message));
    assert.equal(app.status, "stopped");
    assert.deepEqual(events.splice(0), ["database:open", "database:close"]);
  }
});

test("a unit observes wherever the application reaches it, through the implementation bound to it", async () => {
  const received: string[] = [];
  const reporter = unit({
    factory: (): ((type: string) => void) => () => assert.fail("The default is replaced."),
    onLifecycle: (report, event) => report(event.type),
  });
  const bound = unit({ provides: reporter, factory: () => (type: string) => void received.push(type) });
  const consumer = unit({ requirements: { reporter }, factory: () => "consumer" });
  const app = await runApplication(defineApplication({ modules: [consumer, bound] }));
  await app.stop();
  assert.deepEqual(received, ["starting", "ready", "stopping", "stopped"]);
});

test("an overridden observer opens nothing for the one it replaces", async () => {
  const events: string[] = [];
  const sink = tracked(events, "sink");
  const observer = unit({
    requirements: { sink },
    factory: (): string[] => [],
    onLifecycle: (value, event) => void value.push(event.type),
  });
  const received: string[] = [];
  const app = await runApplication(defineApplication({ modules: [observer] }), {
    overrides: [override(observer, received)],
  });
  await app.stop();
  assert.deepEqual(received, ["starting", "ready", "stopping", "stopped"]);
  assert.deepEqual(events, []);
});

test("only a singleton unit's own declaration observes", () => {
  const onLifecycle = () => {};
  const contract = unit({ factory: () => "contract" });
  assert.throws(() => unit({ lifetime: "scoped", factory: () => 1, onLifecycle }), /onLifecycle belongs/);
  assert.throws(
    // @ts-expect-error A binding only implements its contract.
    () => unit({ provides: contract, factory: () => "bound", onLifecycle }),
    /onLifecycle belongs/,
  );
});
