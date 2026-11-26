import { isModelWriter, modelWriterMethods } from "../writer.ts";
import type { ModelWriterBinding, WriterBinding } from "../writer.ts";
import type { UnitOfWorkExecutor } from "./uow-runtime.ts";
import type { Check } from "./write-runtime.ts";
import { ValidateModel } from "@openknot-ts/behavior/internal/model-validation";
import { BindPort } from "@openknot-ts/wire/internal/marker";

export type Call = (...args: never[]) => unknown;

/** Wrap a function or each model method, preserving the receiver of bound methods. */
export function wrapCalls(
  value: unknown,
  methods: typeof modelWriterMethods | undefined,
  wrap: (call: Call, name?: string) => Call,
): unknown {
  if (typeof value === "function") {
    return wrap(value as Call);
  }
  if (methods === undefined) {
    return value;
  }
  if (typeof value !== "object" || value === null) {
    throw new TypeError("A model writer must be an object.");
  }
  return Object.freeze(
    Object.fromEntries(
      methods.map((name) => {
        const call: unknown = Reflect.get(value, name);
        if (typeof call !== "function") {
          throw new TypeError(`A model writer requires ${name}.`);
        }
        const bound: Call = (...args) => Reflect.apply(call, value, args);
        return [name, wrap(bound, name)];
      }),
    ),
  );
}

const drafts: Readonly<Record<string, (args: readonly unknown[]) => readonly unknown[]>> = {
  upsert: (args) => [args[0]],
  upsertAll: (args) => args[0] as readonly unknown[],
};

/**
 * What an upsert of a model writer checks before it writes: each draft against the model's invariants, so that invalid
 * state reaches no plug, at the consumer and again at the plug. A draft its parent checked, which is the same object,
 * is not checked again.
 */
export function invariants(writer: object, name: string | undefined): Check | undefined {
  const select = name === undefined ? undefined : drafts[name];
  if (select === undefined || !isModelWriter(writer)) {
    return undefined;
  }
  return (args, known) => {
    const checked = new Set<unknown>();
    for (const state of select(args)) {
      if (known?.has(state) !== true) {
        const outcome = writer.model[ValidateModel](state);
        if (outcome.isError) {
          throw outcome.error;
        }
      }
      checked.add(state);
    }
    return checked;
  };
}

/**
 * A plug's implementations write where they are bound, so a write that bypasses a consumer's checkpoint, or a decoration
 * of what the plug provides, is still recorded; a write of the same writer that runs inside another one joins it.
 */
export function recordWriterBinding<M>(
  binding: WriterBinding | ModelWriterBinding<M>,
  carrier: UnitOfWorkExecutor,
): unknown {
  const implementation = wrapCalls(
    binding.implementation,
    isModelWriter(binding.writer) ? modelWriterMethods : undefined,
    (call, name) => {
      const check = invariants(binding.writer, name);
      return (...args: never[]) => carrier.write(() => call(...args), args, binding.writer, check);
    },
  );
  return Reflect.apply(binding.writer[BindPort], binding.writer, [implementation]);
}
