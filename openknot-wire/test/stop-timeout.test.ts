import type { LifecycleEvent } from "@openknot-ts/wire";
import {
  composeModule,
  defineApplication,
  providePlugs,
  hook,
  requiredBy,
  resource,
  runApplication,
  unit,
} from "@openknot-ts/wire";
import assert from "node:assert/strict";
import { test } from "node:test";

const never = new Promise<never>(() => undefined);

/** Waits for the signal and then closes by force, as a driver whose server no longer answers. */
const forced = (events: string[], name: string) =>
  resource({
    async initialize() {
      return {
        value: name,
        release: ({ signal }) =>
          new Promise<void>((resolve) => {
            signal.addEventListener(
              "abort",
              () => {
                events.push(`${name}:forced`);
                resolve();
              },
              { once: true },
            );
          }),
      };
    },
  });

const recorded = (events: string[], name: string, release: () => void | Promise<void> = () => undefined) =>
  resource({
    async initialize() {
      return {
        value: name,
        release() {
          events.push(name);
          return release();
        },
      };
    },
  });

const messages = (error: unknown): string[] => {
  assert.ok(error instanceof AggregateError);
  return error.errors.map((failure: Error) => failure.message);
};

test("past the limit the release in progress closes by force and the later ones still run", async () => {
  const events: string[] = [];
  const database = recorded(events, "database");
  const broker = forced(events, "broker");
  const application = defineApplication({
    modules: requiredBy(composeModule({ providers: { database, broker } })),
    resourceOrder: [database, broker],
  });
  const app = await runApplication(application, { stopOn: [], stopTimeoutMs: 20 });
  await assert.rejects(app.stop(), (error) => {
    assert.deepEqual(messages(error), [
      "Shutdown did not finish within 20 ms: it was waiting for the resource 'broker'.",
    ]);
    return true;
  });
  assert.deepEqual(events, ["broker:forced", "database"]);
  assert.equal(app.status, "stopped");
});

test("a release that ignores its signal is left behind, named, and does not keep the others from closing", async () => {
  const events: string[] = [];
  const database = recorded(events, "database");
  const stuck = recorded(events, "stuck", () => never);
  const application = defineApplication({
    modules: requiredBy(composeModule({ providers: { database, stuck } })),
    resourceOrder: [database, stuck],
  });
  const app = await runApplication(application, { stopOn: [], stopTimeoutMs: 20 });
  await assert.rejects(app.stop(), (error) => {
    assert.deepEqual(messages(error), [
      "Shutdown did not finish within 20 ms: it was waiting for the resource 'stuck'.",
      "Shutdown left the resource 'stuck' unfinished.",
    ]);
    return true;
  });
  assert.deepEqual(events, ["stuck", "database"]);
});

test("the limit covers shutdown tasks and draining scopes, whose resources release with the same signal", async () => {
  const events: string[] = [];
  const session = resource({
    lifetime: "scoped",
    async initialize() {
      return {
        value: "session",
        release: ({ signal }) => void events.push(`session:${signal.aborted ? "forced" : "graceful"}`),
      };
    },
  });
  const database = recorded(events, "database");
  const flush = hook({
    run: (_, { signal }) =>
      new Promise<void>((_, reject) => {
        signal.addEventListener("abort", () => reject(signal.reason), { once: true });
      }),
  });
  const record = hook({ run: (_, { signal }) => void events.push(`record:${signal.aborted}`) });
  const app = await runApplication(
    defineApplication({
      modules: requiredBy(composeModule({ providers: { session, database, flush, record } })),
      shutdownTasks: [flush, record],
    }),
    { stopOn: [], stopTimeoutMs: 20 },
  );
  await app.withScope(() => undefined);
  const finish = Promise.withResolvers<void>();
  const stuck = app.withScope(() => finish.promise);
  await assert.rejects(app.stop(), (error) => {
    assert.deepEqual(messages(error), [
      "Shutdown did not finish within 20 ms: it was waiting for the shutdown task, hook 'flush'.",
      "Shutdown left the active execution scopes unfinished.",
    ]);
    return true;
  });
  assert.deepEqual(events, ["session:graceful", "record:true", "database"]);
  finish.resolve();
  await stuck;
  assert.equal(events.at(-1), "session:forced");
});

test("a failed startup unwinds within the limit and keeps its own error first", async () => {
  const events: string[] = [];
  const broker = forced(events, "broker");
  const failing = resource({
    requirements: { broker },
    initialize: () => Promise.reject(new Error("no database")),
  });
  await assert.rejects(
    runApplication(defineApplication({ modules: requiredBy(composeModule({ providers: { broker, failing } })) }), {
      stopOn: [],
      stopTimeoutMs: 20,
    }),
    (error) => {
      const [first, second, ...rest] = messages(error);
      assert.equal(first, "no database");
      assert.match(second!, /within 20 ms: it was waiting for the resource 'broker'/);
      assert.deepEqual(rest, []);
      return true;
    },
  );
  assert.deepEqual(events, ["broker:forced"]);
});

test("the observers see the limit among the errors of the end, and a shutdown within it reports none", async () => {
  const run = async (stopTimeoutMs: number, release: () => void | Promise<void>) => {
    const seen: LifecycleEvent[] = [];
    const observer = unit({ factory: () => seen, onLifecycle: (events, event) => void events.push(event) });
    const app = await runApplication(
      defineApplication({
        modules: requiredBy(composeModule({ providers: { observer, slow: recorded([], "slow", release) } })),
      }),
      { stopOn: [], stopTimeoutMs },
    );
    await app.stop().catch(() => undefined);
    const last = seen.at(-1);
    assert.ok(last?.type === "stopped");
    return last.error;
  };
  assert.match(messages(await run(20, () => never))[0]!, /within 20 ms/);
  const brief = () => new Promise<void>((resolve) => setTimeout(resolve, 30));
  assert.equal(await run(10_000, brief), undefined);
  assert.equal(await run(Infinity, brief), undefined);
});

test("a limit no timer can hold is refused before anything opens", async () => {
  const events: string[] = [];
  const application = defineApplication({
    modules: requiredBy(composeModule({ providers: { database: recorded(events, "x") } })),
  });
  for (const stopTimeoutMs of [0, -1, Number.NaN, 2 ** 31]) {
    await assert.rejects(runApplication(application, { stopOn: [], stopTimeoutMs }), /stopTimeoutMs must be from 1/);
  }
  assert.deepEqual(events, []);
});

test("a resource that its module leaves without a name is named by what needs it", async () => {
  const stuck = recorded([], "stuck", () => never);
  const store = unit({ requirements: { broker: stuck }, factory: ({ broker }) => broker });
  const app = await runApplication(defineApplication({ modules: [providePlugs([stuck, store])] }), {
    stopOn: [],
    stopTimeoutMs: 20,
  });
  await assert.rejects(app.stop(), (error) => {
    assert.match(messages(error)[0]!, /waiting for the resource 'broker'\.$/);
    return true;
  });
});
