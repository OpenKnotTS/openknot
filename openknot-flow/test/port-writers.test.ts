import { command, hook, InternalFlowError, PostCommitError, upserted, writer } from "../src/index.ts";
import { unitOfWorkChanges } from "../src/wire.ts";
import { binding } from "./fixtures/port-writers.ts";
import type { Save, State } from "./fixtures/port-writers.ts";
import { deleted, failure, model, success } from "@openknot-ts/behavior";
import { composeModule, defineApplication, plug, runApplication } from "@openknot-ts/wire";
import assert from "node:assert/strict";
import { describe, test } from "node:test";

const state: State = { entity: "role", id: "a", name: "one" };

/**
 * An invalid state fails the execution that made it with an `InternalFlowError`. Each Flow boundary it crosses may wrap
 * it once more, so the invariant's error is somewhere down the causes.
 */
function refusedWith(error: unknown, fault: unknown): boolean {
  for (let current = error; InternalFlowError.is(current); current = current.cause) {
    if (current.cause === fault) {
      return true;
    }
  }
  return false;
}

describe("writer delivery characterization", () => {
  for (const [kind, commandCount, directCount] of [
    ["plug", 1, 1],
    ["decorated", 1, 1],
    ["twice", 1, 1],
    ["override", 1, 0],
    ["unit", 1, 0],
    ["unit-decorated", 1, 0],
    ["compose", 1, 1],
  ] as const) {
    for (const [consumer, expected] of [
      ["command", commandCount],
      ["scope", directCount],
    ] as const) {
      test(`${kind} through ${consumer}`, async () => {
        const save = writer<Save>();
        const b = binding(kind, save, async (value) => upserted(value));
        const change = command({
          requirements: { save },
          run: async (_, ctx) => {
            await ctx.save(state);
            return success();
          },
        });
        b.definitions.push(change);
        const app = await runApplication(
          defineApplication({
            modules: [composeModule({ providers: b.definitions.map((source) => ({ source })) })],
          }),
          { overrides: b.overrides, stopOn: [] },
        );
        try {
          const recorded: unknown[] = [],
            committed: unknown[] = [],
            settled: unknown[] = [];
          await app.withScope(async (scope) => {
            scope.resolve(unitOfWorkChanges).subscribe({
              recorded: (value) => {
                recorded.push(value);
              },
              committed: (value) => {
                committed.push(value);
              },
              settled: (value) => {
                settled.push(value);
              },
            });
            if (consumer === "command") {
              const result = await scope.resolve(change)();
              assert.equal(result.isError, false);
            } else {
              await scope.resolve(save)(state);
            }
          });
          assert.equal(recorded.length, expected);
          assert.equal(committed.length, expected);
          assert.equal(settled.length, expected);
          for (const identity of recorded) {
            assert.deepEqual(identity, { entity: "role", id: "a" });
          }
          for (const identities of settled) {
            assert.deepEqual(identities, [{ entity: "role", id: "a" }]);
          }
          for (const changes of committed) {
            assert.deepEqual(changes, [{ entity: "role", id: "a", type: "set", state, writer: save }]);
          }
        } finally {
          await app.stop();
        }
      });
    }
  }
});

// README.md#managed-receipts: a logical write reaches listeners once, even when a decorator wraps the plug.
test("a decorated plug called from a hook outside a unit of work delivers once", async () => {
  const save = writer<Save>();
  const b = binding("decorated", save, async (value) => upserted(value));
  const task = hook()({
    requirements: { save },
    run: async (_, ctx) => {
      await ctx.save(state);
      return success();
    },
  });
  b.definitions.push(task);
  const app = await runApplication(
    defineApplication({ modules: [composeModule({ providers: b.definitions.map((source) => ({ source })) })] }),
    { stopOn: [] },
  );
  try {
    const deliveries: unknown[] = [];
    await app.withScope(async (scope) => {
      scope.resolve(unitOfWorkChanges).subscribe({
        recorded() {},
        settled() {},
        committed: (changes) => {
          deliveries.push(changes);
        },
      });
      const result = await scope.resolve(task)(undefined, { signal: new AbortController().signal, actor: undefined });
      assert.equal(result.isError, false);
    });
    assert.deepEqual(deliveries, [[{ entity: "role", id: "a", type: "set", state, writer: save }]]);
  } finally {
    await app.stop();
  }
});

test("model validation checks every upsert before the implementation and leaves deletions unchecked", async () => {
  const fault = new Error("invalid state");
  const Item = model<State>()({ invariants: (value) => (value.name ? success() : failure(fault)) });
  const items = writer(Item);
  const invalid = { ...state, name: "" };
  const calls: string[] = [];
  const data = {
    upsert: async (s: State) => {
      calls.push("upsert");
      return upserted(s);
    },
    upsertAll: async (ss: readonly State[]) => {
      calls.push("upsertAll");
      return ss.map(upserted);
    },
    delete: async (s: State) => {
      calls.push("delete");
      return deleted(s);
    },
    deleteAll: async (ss: readonly State[]) => {
      calls.push("deleteAll");
      return ss.map(deleted);
    },
  };
  const change = command<"single" | "batch" | "delete" | "deleteAll">()({
    requirements: { items },
    run: async (mode, ctx) => {
      if (mode === "single") {
        await ctx.items.upsert(invalid);
      }
      if (mode === "batch") {
        await ctx.items.upsertAll([state, invalid]);
      }
      if (mode === "delete") {
        await ctx.items.delete(invalid);
      }
      if (mode === "deleteAll") {
        await ctx.items.deleteAll([invalid]);
      }
      return success();
    },
  });
  const app = await runApplication(
    defineApplication({
      modules: [composeModule({ providers: { change, storage: plug({ port: items, bind: () => data }) } })],
    }),
    { stopOn: [] },
  );
  try {
    for (const mode of ["single", "batch"] as const) {
      const result = await app.withScope((scope) => scope.resolve(change)(mode));
      assert.ok(result.isError);
      assert.ok(refusedWith(result.error, fault));
      assert.deepEqual(calls, []);
    }
    for (const mode of ["delete", "deleteAll"] as const) {
      const result = await app.withScope((scope) => scope.resolve(change)(mode));
      assert.equal(result.isError, false);
    }
    assert.deepEqual(calls, ["delete", "deleteAll"]);
  } finally {
    await app.stop();
  }
});

test("standalone managed writes report listener failures after delivery, singly and together", async () => {
  const cases: readonly (readonly ("recorded" | "committed" | "settled")[])[] = [
    ["recorded"],
    ["committed"],
    ["settled"],
    ["recorded", "committed", "settled"],
  ];
  for (const phases of cases) {
    const save = writer<Save>();
    const failures = {
      recorded: new Error("recorded"),
      committed: new Error("committed"),
      settled: new Error("settled"),
    };
    const source = plug({ port: save, bind: () => async (value) => upserted(value) });
    const app = await runApplication(defineApplication({ modules: [composeModule({ providers: { source } })] }), {
      stopOn: [],
    });
    try {
      await app.withScope(async (scope) => {
        scope.resolve(unitOfWorkChanges).subscribe({
          recorded() {
            if (phases.includes("recorded")) {
              throw failures.recorded;
            }
          },
          committed() {
            if (phases.includes("committed")) {
              throw failures.committed;
            }
          },
          settled() {
            if (phases.includes("settled")) {
              throw failures.settled;
            }
          },
        });
        await assert.rejects(scope.resolve(save)(state), (error) => {
          assert.ok(PostCommitError.is(error));
          assert.equal(error.type, "PostCommitError");
          assert.equal(error.phase, "changes");
          if (phases.length === 1) {
            assert.equal(error.cause, failures[phases[0]!]);
          } else {
            assert.ok(error.cause instanceof AggregateError);
            assert.deepEqual(error.cause.errors, [failures.committed, failures.recorded, failures.settled]);
          }
          return true;
        });
      });
    } finally {
      await app.stop();
    }
  }
});
