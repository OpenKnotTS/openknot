import { PostCommitError, upserted, writer } from "../../src/index.ts";
import type { ModelWriterMethods } from "../../src/index.ts";
import { unitOfWorkChanges } from "../../src/wire.ts";
import type { Consumer } from "./port-consumers.ts";
import { consumerOf, modeOf } from "./port-consumers.ts";
import type { Binding, State } from "./port-writers.ts";
import { deleted, failure, model, success } from "@openknot-ts/behavior";
import type { Definition, Decoration, ValueOverride } from "@openknot-ts/wire";
import {
  composeModule,
  decorate,
  defineApplication,
  optional,
  override,
  plug,
  runApplication,
  unit,
} from "@openknot-ts/wire";

type Method = "upsert" | "upsertAll" | "delete" | "deleteAll";
type Scenario = string;
const original: State = { entity: "role", id: "item", name: "one" };

export async function observeModel(method: Method, kind: Binding | "absent", consumer: Consumer, scenario: Scenario) {
  const events: string[] = [];
  // An optional requirement carries the behaviour after its prefix; an absent one has no binding at all.
  const optionalPort = scenario.startsWith("optional-");
  const behaviour = optionalPort ? scenario.slice("optional-".length) : scenario;
  const bound = kind === "absent" ? "plug" : kind;
  const cancel = new AbortController();
  const failureValue =
    behaviour === "foreign" ? PostCommitError("publications", new Error("foreign")) : new Error("plug failure");
  const invariant = new Error("invalid draft");
  const Item = model<State>()({ invariants: (value) => (value.name ? success() : failure(invariant)) });
  const items = writer(Item);
  const input = behaviour === "invalid" ? { ...original, name: "" } : original;
  const values = behaviour === "second-invalid" ? [original, { ...original, id: "second", name: "" }] : [input];
  function execute<T>(name: string, result: T): Promise<T> {
    events.push(`implementation:start:${name}:aborted=${cancel.signal.aborted}`);
    if (behaviour === "throw-sync") {
      throw failureValue;
    }
    if (behaviour === "reject" || behaviour === "foreign") {
      return Promise.reject(failureValue);
    }
    events.push(`implementation:end:${name}`);
    return Promise.resolve(result);
  }
  const implementation = {
    upsert: (value: State) => execute("upsert", upserted(value)),
    upsertAll: (value: readonly State[]) => execute("upsertAll", value.map(upserted)),
    delete: (value: State) => execute("delete", deleted(value)),
    deleteAll: (value: readonly State[]) => execute("deleteAll", value.map(deleted)),
  };
  const defs: (Definition | Decoration)[] = [];
  const overrides: ValueOverride[] = [];
  if (bound === "override") {
    overrides.push(override(items, implementation));
  } else if (bound === "unit" || bound === "unit-decorated") {
    defs.push(unit({ provides: items, lifetime: "scoped", factory: () => implementation }));
  } else if (bound === "compose") {
    defs.push(plug({ port: writer.compose({ items }), bind: () => ({ items: implementation }) }));
  } else {
    defs.push(plug({ port: items, bind: () => implementation }));
  }
  if (["decorated", "decorated-new", "decorated-changed", "twice", "unit-decorated"].includes(bound)) {
    defs.push(
      decorate(items, {
        requirements: {},
        wrap: (inner) => ({
          upsert: async (s) => {
            events.push("decorator:start:upsert");
            const r = await inner.upsert(s);
            events.push("decorator:end:upsert");
            return bound === "decorated-new"
              ? upserted(r.next)
              : bound === "decorated-changed"
                ? upserted({ ...r.next, name: "changed" })
                : r;
          },
          upsertAll: async (ss) => {
            events.push("decorator:start:upsertAll");
            const r = await inner.upsertAll(ss);
            events.push("decorator:end:upsertAll");
            return bound === "decorated-new"
              ? r.map((x) => upserted(x.next))
              : bound === "decorated-changed"
                ? r.map((x) => upserted({ ...x.next, name: "changed" }))
                : r;
          },
          delete: async (s) => {
            events.push("decorator:start:delete");
            const r = await inner.delete(s);
            events.push("decorator:end:delete");
            return bound === "decorated-new"
              ? deleted(r.previous)
              : bound === "decorated-changed"
                ? deleted({ ...r.previous, name: "changed" })
                : r;
          },
          deleteAll: async (ss) => {
            events.push("decorator:start:deleteAll");
            const r = await inner.deleteAll(ss);
            events.push("decorator:end:deleteAll");
            return bound === "decorated-new"
              ? r.map((x) => deleted(x.previous))
              : bound === "decorated-changed"
                ? r.map((x) => deleted({ ...x.previous, name: "changed" }))
                : r;
          },
        }),
      }),
    );
  }
  if (bound === "twice") {
    defs.push(decorate(items, { requirements: {}, wrap: (inner) => ({ ...inner }) }));
  }
  const invoke = async (resolved: ModelWriterMethods<typeof Item> | undefined) => {
    if (resolved === undefined) {
      events.push("port:absent");
      return success();
    }
    if (behaviour === "aborted") {
      cancel.abort();
    }
    if (method === "upsert") {
      await resolved.upsert(input);
    }
    if (method === "upsertAll") {
      await resolved.upsertAll(values);
    }
    if (method === "delete") {
      await resolved.delete(input);
    }
    if (method === "deleteAll") {
      await resolved.deleteAll(values);
    }
    events.push("returned");
    return success();
  };
  if (behaviour === "absent") {
    defs.length = 0;
    overrides.length = 0;
  }
  const consumed = consumerOf(
    optionalPort ? optional(items) : items,
    consumer,
    (resolved) => invoke(resolved as ModelWriterMethods<typeof Item>),
    events,
  );
  defs.push(...consumed.definitions);
  const app = await runApplication(
    defineApplication({
      modules: [...consumed.modules, composeModule({ providers: defs.map((source) => ({ source })) })],
    }),
    { overrides, stopOn: [] },
  );
  try {
    await app.withScope(async (scope) => {
      scope.resolve(unitOfWorkChanges).subscribe({
        recorded: (id) => {
          events.push(`recorded:${id.entity}:${id.id}`);
        },
        committed: (changes) => {
          events.push(
            `committed:${changes.map((x) => `${x.type}:${x.id}:${Reflect.get(x.state as object, "name")}:${x.writer === items ? "same" : "other"}`).join(",")}`,
          );
        },
        settled: (ids) => {
          events.push(`settled:${ids.map((x) => x.id).join(",")}`);
        },
      });
      const outcome = await consumed.invoke(app, scope, cancel.signal);
      if (outcome.isError) {
        const error = outcome.error as Error & { readonly type?: string; readonly cause?: unknown };
        events.push(
          `error:${error.type}:${error.cause === failureValue ? "same-plug" : error.cause === invariant ? "same-invariant" : "other"}`,
        );
      } else {
        events.push("success");
      }
    });
    return `model.${method} | ${kind} | ${consumer} | ${modeOf(consumer)} | ${scenario} -> ${events.join(";")}`;
  } finally {
    await app.stop();
  }
}
