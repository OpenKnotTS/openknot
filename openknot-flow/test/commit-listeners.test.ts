import { upserted } from "../src/index.ts";
import { createCommitListeners } from "../src/internal/commit-listeners.ts";
import { createJournal } from "../src/internal/journal.ts";
import type { CommitListener } from "../src/internal/wire/changes.ts";
import assert from "node:assert/strict";
import { test } from "node:test";

const role = (id: string) => ({ entity: "role", id, name: id });

function listener(
  log: string[],
  name: string,
  failing: readonly ("recorded" | "committed" | "settled")[] = [],
): CommitListener {
  const act = (phase: "recorded" | "committed" | "settled", detail: string) => {
    log.push(`${name}.${phase} ${detail}`);
    if (failing.includes(phase)) {
      throw new Error(`${name}.${phase}`);
    }
  };
  return {
    recorded: (identity) => act("recorded", String(identity.id)),
    committed: async (changes) => act("committed", changes.map((change) => String(change.id)).join(",")),
    settled: (identities) => act("settled", identities.map((identity) => String(identity.id)).join(",")),
  };
}

/** A journal that records through the listeners, as a Unit of Work's does. */
function written(listeners: ReturnType<typeof createCommitListeners>, ...ids: string[]) {
  const journal = createJournal(listeners.record);
  for (const id of ids) {
    const token = journal.begin();
    journal.finish(token, upserted(role(id)), [], {});
  }
  return journal;
}

test("listeners are told in subscription order, and an unsubscribed one no more", async () => {
  const listeners = createCommitListeners();
  const log: string[] = [];
  assert.equal(listeners.size, 0);
  const stopFirst = listeners.subscribe(listener(log, "a"));
  listeners.subscribe(listener(log, "b"));
  assert.equal(listeners.size, 2);
  const journal = written(listeners, "x");
  assert.deepEqual(await listeners.deliver(journal.changes()), []);
  assert.deepEqual(listeners.settle(journal, [], true), []);
  assert.deepEqual(log, [
    "a.recorded x",
    "b.recorded x",
    "a.committed x",
    "b.committed x",
    "a.settled x",
    "b.settled x",
  ]);
  stopFirst();
  stopFirst();
  assert.equal(listeners.size, 1);
  log.length = 0;
  await listeners.deliver(journal.changes());
  assert.deepEqual(log, ["b.committed x"]);
});

test("delivery and settlement tell nobody when there is nothing to tell", async () => {
  const listeners = createCommitListeners();
  const log: string[] = [];
  listeners.subscribe(listener(log, "a"));
  assert.deepEqual(await listeners.deliver([]), []);
  const empty = createJournal(listeners.record);
  assert.deepEqual(listeners.settle(empty, [], true), []);
  assert.deepEqual(listeners.settle(undefined, [], false), []);
  assert.deepEqual(log, []);
});

test("one failing listener does not stop the others, and every failure is returned in order", async () => {
  const listeners = createCommitListeners();
  const log: string[] = [];
  listeners.subscribe(listener(log, "a", ["committed", "settled"]));
  listeners.subscribe(listener(log, "b"));
  listeners.subscribe(listener(log, "c", ["committed", "settled"]));
  const journal = written(listeners, "x");
  const committed = await listeners.deliver(journal.changes());
  assert.deepEqual(committed.map(String), ["Error: a.committed", "Error: c.committed"]);
  const settled = listeners.settle(journal, [], true);
  assert.deepEqual(settled.map(String), ["Error: a.settled", "Error: c.settled"]);
  assert.equal(log.filter((line) => line.startsWith("b.")).length, 3);
});

test("a recorded listener's failure is kept by the journal and returned at settlement, before the listeners' own", () => {
  const listeners = createCommitListeners();
  const log: string[] = [];
  listeners.subscribe(listener(log, "a", ["recorded"]));
  listeners.subscribe(listener(log, "b"));
  const journal = written(listeners, "x");
  assert.deepEqual(log, ["a.recorded x"], "the failing listener stops the rest of that record");
  const errors = listeners.settle(journal, [], true);
  assert.deepEqual(errors.map(String), ["Error: a.recorded"]);
});

test("completions run first, with the outcome, and a failing one does not stop the next", () => {
  const listeners = createCommitListeners();
  const log: string[] = [];
  listeners.subscribe(listener(log, "a"));
  const journal = written(listeners, "x");
  const errors = listeners.settle(
    journal,
    [
      (committed) => void log.push(`first ${String(committed)}`),
      () => {
        throw new Error("second");
      },
      (committed) => void log.push(`third ${String(committed)}`),
    ],
    false,
  );
  assert.deepEqual(errors.map(String), ["Error: second"]);
  assert.deepEqual(log, ["a.recorded x", "first false", "third false", "a.settled x"]);
});

test("standalone announcement records synchronously and isolates all listener failures", async () => {
  const listeners = createCommitListeners();
  const events: string[] = [];
  listeners.subscribe(listener(events, "a", ["recorded", "committed", "settled"]));
  listeners.subscribe(listener(events, "b"));
  const journal = createJournal();
  journal.finish(journal.begin(), upserted(role("x")), [], {});
  const pending = listeners.announce(journal.changes());
  assert.deepEqual(events.slice(0, 1), ["a.recorded x"]);
  const failures = await pending;
  assert.deepEqual(failures.map(String), ["Error: a.committed", "Error: a.recorded", "Error: a.settled"]);
  assert.deepEqual(events, ["a.recorded x", "a.committed x", "b.committed x", "a.settled x", "b.settled x"]);
});
