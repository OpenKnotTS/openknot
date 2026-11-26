// Set OPENKNOT_UPDATE_PORT_MATRIX=1 to regenerate the observed fixture intentionally.
import { PostCommitError, upserted, writer } from "../src/index.ts";
import { unitOfWorkChanges } from "../src/wire.ts";
import type { Consumer } from "./fixtures/port-consumers.ts";
import { consumerOf, modeOf } from "./fixtures/port-consumers.ts";
import { observeModel } from "./fixtures/port-model-matrix.ts";
import { binding, operationBinding, readerBinding } from "./fixtures/port-writers.ts";
import type { Binding, Change, OperationRun, Save, State } from "./fixtures/port-writers.ts";
import { reader, success } from "@openknot-ts/behavior";
import { composeModule, defineApplication, optional, runApplication } from "@openknot-ts/wire";
import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { test } from "node:test";

const fixture = new URL("./fixtures/port-matrix.txt", import.meta.url);
const state: State = { entity: "role", id: "item", name: "one" };

type PortKind = "writer" | "reader" | "operation";
/** A behaviour of the plug, or an optional requirement: `optional-` before one of them, `optional-absent` unbound. */
type Scenario = string;

async function observe(
  portKind: PortKind,
  kind: Binding | "provided" | "absent",
  consumer: Consumer,
  scenario: Scenario,
) {
  const events: string[] = [];
  const cancel = new AbortController();
  // An optional requirement carries the behaviour after its prefix; an absent one has no binding at all.
  const optionalPort = scenario.startsWith("optional-");
  const behaviour = optionalPort ? scenario.slice("optional-".length) : scenario;
  const bound = kind === "absent" ? (portKind === "operation" ? "provided" : "plug") : kind;
  const fault =
    behaviour === "foreign" ? PostCommitError("publications", new Error("foreign")) : new Error("plug failure");
  let receipt: ReturnType<typeof upserted<State>> | undefined;
  let output: unknown;
  const run: Save = (value) => {
    events.push(`implementation:start:signal-aborted=${cancel.signal.aborted}`);
    if (behaviour === "throw-sync") {
      throw fault;
    }
    if (
      behaviour === "reject" ||
      behaviour === "foreign" ||
      behaviour === "caller-catches" ||
      behaviour === "not-awaited-late-failure"
    ) {
      return Promise.reject(fault);
    }
    events.push(`implementation:end:${portKind}`);
    receipt = upserted(value);
    return Promise.resolve(receipt);
  };
  const changing: OperationRun = (value) =>
    run(value).then((made) => success({ output: (output = { changeType: "updated" as const, next: made.next }) }));
  const pair =
    portKind === "writer"
      ? (() => {
          const save = writer<Save>();
          return { save, b: binding(bound as Binding, save, run, events) };
        })()
      : portKind === "reader"
        ? (() => {
            const save = reader<Save>();
            return { save, b: readerBinding(bound as Binding, save, run, events) };
          })()
        : (() => {
            const { port, ...rest } = operationBinding(bound as Exclude<Binding, "plug">, changing, events);
            return { save: port, b: rest };
          })();
  const { save, b } = pair;
  if (behaviour === "absent") {
    b.definitions.length = 0;
    b.overrides.length = 0;
  }
  const work = async (call: Save | undefined) => {
    if (call === undefined) {
      events.push("port:absent");
      return success();
    }
    if (behaviour === "aborted") {
      cancel.abort();
    }
    if (behaviour === "not-awaited-late-failure") {
      void call(state).catch(() => undefined);
      events.push("caller:returned-before-write");
      return success();
    }
    if (behaviour === "caller-catches") {
      try {
        await call(state);
      } catch (error) {
        events.push(`caller:caught:${error === fault ? "same" : "other"}`);
      }
      return success();
    }
    const result = (await call(state)) as unknown;
    if (portKind === "operation") {
      const change = result as Change;
      events.push(
        change.isError
          ? "result:failure"
          : `result:${change.value.output === output ? "same" : "new"}:${change.value.output.next.name}`,
      );
    } else {
      const made = result as ReturnType<typeof upserted<State>>;
      events.push(`result:${made === receipt ? "same" : "new"}:${made.next.name}`);
    }
    return success();
  };
  const consumed = consumerOf(optionalPort ? optional(save) : save, consumer, work as never, events);
  b.definitions.push(...consumed.definitions);
  const app = await runApplication(
    defineApplication({
      modules: [...consumed.modules, composeModule({ providers: b.definitions.map((source) => ({ source })) })],
    }),
    { overrides: b.overrides, stopOn: [] },
  );
  try {
    await app.withScope(async (scope) => {
      scope.resolve(unitOfWorkChanges).subscribe({
        recorded: (id) => {
          events.push(`recorded:${id.entity}:${id.id}`);
        },
        committed: (changes) => {
          events.push(
            `committed:${changes.map((change) => `${change.type}:${change.entity}:${change.id}:${Reflect.get(change.state as object, "name")}:${change.writer === save ? "same" : "other"}`).join(",")}`,
          );
        },
        settled: (ids) => {
          events.push(`settled:${ids.map((id) => `${id.entity}:${id.id}`).join(",")}`);
        },
      });
      const outcome = await consumed.invoke(app, scope, cancel.signal);
      if (outcome.isError) {
        const error = outcome.error as Error & { readonly type?: string; readonly cause?: unknown };
        events.push(`error:${error.type}:${error.cause === fault ? "same-cause" : "other-cause"}`);
      } else {
        events.push("success");
      }
    });
    return `${portKind} | ${kind} | ${consumer} | ${modeOf(consumer)} | ${scenario} -> ${events.join(";")}`;
  } finally {
    await app.stop();
  }
}

const bindings: readonly Binding[] = [
  "plug",
  "decorated",
  "decorated-new",
  "decorated-changed",
  "twice",
  "override",
  "unit",
  "unit-decorated",
  "compose",
];
const main = ["success", "reject", "throw-sync", "aborted", "foreign"] as const;
const lateFailures = ["caller-catches", "not-awaited-late-failure"] as const;
const lateBindings: readonly Binding[] = ["plug", "decorated", "unit", "unit-decorated", "override", "compose"];
const handlers = ["command", "query", "hook"] as const;
const others = ["guard", "expose", "unit"] as const;
const methods = ["upsert", "upsertAll", "delete", "deleteAll"] as const;
const drafts = ["invalid", "second-invalid"] as const;

interface Cell {
  readonly port: string;
  readonly kind: string;
  readonly consumer: Consumer;
  readonly scenario: string;
}

/** Pairs that cannot exist, each with its reason; the matrix records them as `n/a: reason`. */
const notApplicable: readonly (readonly [(cell: Cell) => boolean, string])[] = [
  [(cell) => /^model\.(upsert|delete)$/.test(cell.port) && cell.scenario === "second-invalid", "single-state method"],
  [
    (cell) => cell.kind === "override" && cell.scenario.startsWith("optional-") && cell.scenario !== "optional-absent",
    "an override needs its target to be available, and an optional requirement does not make it so",
  ],
  [
    (cell) => cell.port === "operation" && cell.kind === "plug",
    "an operation is implemented by its own run and bound by no plug; `provided` takes its place",
  ],
];

async function line(cell: Cell, observed: () => Promise<string>): Promise<string> {
  const reason = notApplicable.find(([applies]) => applies(cell))?.[1];
  return reason === undefined
    ? observed()
    : `${cell.port} | ${cell.kind} | ${cell.consumer} | n/a | ${cell.scenario} -> n/a: ${reason}`;
}

test("port matrix matches observed behavior", async () => {
  const lines: string[] = [];
  const add = async (
    port: string,
    kind: string,
    consumer: Consumer,
    scenario: string,
    observed: () => Promise<string>,
  ) => lines.push(await line({ port, kind, consumer, scenario }, observed));

  // Function ports: handlers, then the guard, the input and the plain unit that require them.
  for (const portKind of ["writer", "reader"] as const) {
    for (const kind of bindings) {
      for (const consumer of [...handlers, ...others]) {
        for (const scenario of main) {
          await add(portKind, kind, consumer, scenario, () => observe(portKind, kind, consumer, scenario));
        }
      }
    }
  }
  for (const kind of lateBindings) {
    for (const consumer of ["command", ...others] as const) {
      for (const scenario of lateFailures) {
        await add("writer", kind, consumer, scenario, () => observe("writer", kind, consumer, scenario));
      }
    }
  }
  // An operation is provided by its own run.
  for (const kind of ["plug", "provided", ...bindings.filter((binding) => binding !== "plug")] as const) {
    for (const consumer of [...handlers, ...others]) {
      for (const scenario of main) {
        await add("operation", kind, consumer, scenario, () => observe("operation", kind, consumer, scenario));
      }
    }
  }
  // An optional requirement: bound as the others are, and absent, where it stays absent.
  const optionals = ["optional-success", "optional-aborted"] as const;
  for (const portKind of ["writer", "reader", "operation"] as const) {
    const kinds = portKind === "operation" ? ["plug", "provided", ...bindings.filter((b) => b !== "plug")] : bindings;
    for (const consumer of [...handlers, ...others]) {
      for (const kind of kinds) {
        for (const scenario of optionals) {
          await add(portKind, kind, consumer, scenario, () => observe(portKind, kind as Binding, consumer, scenario));
        }
      }
      await add(portKind, "absent", consumer, "optional-absent", () =>
        observe(portKind, "absent", consumer, "optional-absent"),
      );
    }
  }
  for (const method of methods) {
    for (const kind of bindings) {
      for (const consumer of [...handlers, ...others]) {
        for (const scenario of [...main, ...drafts]) {
          await add(`model.${method}`, kind, consumer, scenario, () => observeModel(method, kind, consumer, scenario));
        }
      }
    }
    for (const consumer of [...handlers, ...others]) {
      for (const kind of bindings) {
        for (const scenario of optionals) {
          await add(`model.${method}`, kind, consumer, scenario, () => observeModel(method, kind, consumer, scenario));
        }
      }
      await add(`model.${method}`, "absent", consumer, "optional-absent", () =>
        observeModel(method, "absent", consumer, "optional-absent"),
      );
    }
  }
  lines.sort();
  if (process.env.OPENKNOT_UPDATE_PORT_MATRIX === "1") {
    await writeFile(fixture, `${lines.join("\n")}\n`);
  }
  const expected = (await readFile(fixture, "utf8")).trimEnd().split("\n");
  const actualOnly = lines.filter((line) => !expected.includes(line));
  const expectedOnly = expected.filter((line) => !lines.includes(line));
  assert.deepEqual({ actualOnly, expectedOnly }, { actualOnly: [], expectedOnly: [] });
});
