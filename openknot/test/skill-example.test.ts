/** The code shown in skills/openknot, kept compiling so it cannot drift from the API. skill.test.ts finds each block here. */
import { defineApplication, override, plug, runApplication } from "@openknot-ts/core";
import {
  created,
  deleted,
  error,
  failure,
  model,
  operation,
  reader,
  standalone,
  success,
} from "@openknot-ts/core/behavior";
import { command, expose, guard, listener, persist, publisher, upserted, writer } from "@openknot-ts/core/flow";
import "@openknot-ts/core/flow/wire";
import assert from "node:assert/strict";
import { test } from "node:test";

type DialState = { readonly id: string; readonly houseId: string; readonly price: number };
type ReadingState = { readonly id: string; readonly dialId: string; readonly units: number };
type ReadingEvent = { readonly type: "ReadingTaken"; readonly reading: ReadingState; readonly houseId: string };
type NotificationState = {
  readonly id: string;
  readonly houseId: string;
  readonly readingId: string;
  readonly at: Date;
};
type Telling = { readonly event: ReadingEvent; readonly at: Date };

const LowerReading = error("LowerReading");
const AccessDenied = error("AccessDenied");
const DialNotFound = error("DialNotFound", (id: string) => ({ message: `Dial ${id} was not found`, id }));

const Reading = model<ReadingState>()({
  mutations: {
    take: (reading: ReadingState, last: ReadingState | undefined) =>
      last === undefined || reading.units >= last.units ? success(reading) : failure(LowerReading()),
  },
});

const Notification = model<NotificationState>()({
  mutations: {
    make: ({ event, at }: Telling) =>
      success({ id: `taken-${event.reading.id}`, houseId: event.houseId, readingId: event.reading.id, at }),
  },
});

const now = reader<() => Date>();
const findDial = reader<(id: string) => Promise<DialState | undefined>>();
const lastReading = reader<(dialId: string) => Promise<ReadingState | undefined>>();
const readingWriter = writer(Reading);
const readingPublisher = publisher<ReadingEvent>();
const notificationWriter = writer(Notification);
const houseChannel = publisher<NotificationState>();

type Taking = { readonly dial: DialState; readonly reading: ReadingState };

/** Takes a reading of a dial; it is never lower than the one before. */
const takeReadingOp = operation<Taking, ReadingState, ReadingEvent>()({
  requirements: { lastReading },
  run: async ({ dial, reading }, ctx) => {
    const taken = Reading.take(reading, await ctx.lastReading(dial.id));

    if (taken.isError) {
      return taken;
    }

    return success({
      output: created(taken.value),
      events: [{ type: "ReadingTaken", reading: taken.value, houseId: dial.houseId }],
    });
  },
});

const takeReadingCommand = command<ReadingState>()({
  requirements: { findDial, takeReadingOp, readingWriter, readingPublisher },
  run: async (reading, ctx) => {
    const dial = await ctx.findDial(reading.dialId);

    if (dial === undefined) {
      return failure(DialNotFound(reading.dialId));
    }

    const result = await ctx.takeReadingOp({ dial, reading });

    if (result.isError) {
      return result;
    }

    await persist(result.value.output, ctx.readingWriter);

    for (const event of result.value.events) {
      await ctx.readingPublisher.publish(event);
    }

    return success();
  },
});

/** A house is told once per reading: told again, it is the same notification. */
const notifyOp = operation<Telling, NotificationState>()({
  run: (telling) => {
    const made = Notification.make(telling);

    return made.isError ? made : success({ output: created(made.value) });
  },
});

const notifyCommand = command<ReadingEvent>()({
  requirements: { now, notifyOp, notificationWriter, houseChannel },
  run: async (event, ctx) => {
    const result = await ctx.notifyOp({ event, at: await ctx.now() });

    if (result.isError) {
      return result;
    }

    const saved = await persist(result.value.output, ctx.notificationWriter);
    await ctx.houseChannel.publish(saved);

    return success();
  },
});

const readingListener = listener<ReadingEvent>()({
  requirements: { notifyCommand },
  run: (event, ctx) => ctx.notifyCommand(event),
});

const signedIn = guard({
  run: (_input, ctx) => (ctx.actor === undefined ? failure(AccessDenied()) : success()),
});

const takeReadingExposure = expose({ handler: takeReadingCommand, guards: { signedIn } });

function inMemory<State>(saved: unknown[]) {
  const upsert = async (state: State) => {
    saved.push(state);
    return upserted(state);
  };
  return {
    upsert,
    upsertAll: (states: readonly State[]) => Promise.all(states.map(upsert)),
    delete: async (state: State) => deleted(state),
    deleteAll: async (states: readonly State[]) => states.map((state) => deleted(state)),
  };
}

const night: DialState = { id: "night", houseId: "h1", price: 9 };
const reading: ReadingState = { id: "r2", dialId: "night", units: 120 };
const earlier: ReadingState = { id: "r1", dialId: "night", units: 100 };

test("a reading is taken and tells its house", async () => {
  const takeReading = standalone(takeReadingOp, [override(lastReading, async () => earlier)]);
  const result = await takeReading({ dial: night, reading });

  assert.ok(!result.isError);
  assert.equal(result.value.output.changeType, "created");
  assert.equal(result.value.events[0]!.houseId, "h1");
});

test("a lower reading saves and publishes nothing", async () => {
  const saved: unknown[] = [];
  const published: ReadingEvent[] = [];

  const app = await runApplication(
    defineApplication({
      inputs: [takeReadingExposure],
      modules: [
        plug({ port: findDial, bind: () => async () => night }),
        plug({ port: lastReading, bind: () => async () => ({ ...earlier, units: 130 }) }),
        plug({ port: readingWriter, bind: () => inMemory<ReadingState>(saved) }),
        plug({ port: readingPublisher, bind: () => (event) => void published.push(event) }),
      ],
    }),
    { env: {}, stopOn: [] },
  );

  try {
    const request = { input: reading, actor: { userId: "u1" } };
    await assert.rejects(app.resolve(takeReadingExposure)(request), LowerReading.is);
    assert.deepEqual([saved, published], [[], []]);
  } finally {
    await app.stop();
  }
});

test("a taken reading saves one notification and hands it to the channel", async () => {
  const saved: unknown[] = [];
  const sent: NotificationState[] = [];
  let deliver: ((event: ReadingEvent) => Promise<unknown>) | undefined;

  const app = await runApplication(
    defineApplication({
      inputs: [readingListener],
      modules: [
        plug({
          port: readingListener,
          bind: ({ invoke }) => {
            deliver = (event) => invoke({ input: event });
            return { release: () => undefined };
          },
        }),
        plug({ port: now, bind: () => () => new Date(0) }),
        plug({ port: notificationWriter, bind: () => inMemory<NotificationState>(saved) }),
        plug({ port: houseChannel, bind: () => (notification) => void sent.push(notification) }),
      ],
    }),
    { env: {}, stopOn: [] },
  );

  try {
    await deliver!({ type: "ReadingTaken", reading, houseId: "h1" });
    assert.deepEqual(sent, [{ id: "taken-r2", houseId: "h1", readingId: "r2", at: new Date(0) }]);
    assert.deepEqual(saved, sent);
  } finally {
    await app.stop();
  }
});
