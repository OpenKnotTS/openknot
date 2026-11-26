import { isModelWriter, modelWriterMethods } from "../writer.ts";
import type { ModelWriterBinding, WriterBinding } from "../writer.ts";
import type { UnitOfWorkExecutor } from "./uow-runtime.ts";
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

/** A consumer's upsert checks every draft before running the writer. */
export function invariants(writer: object, name: string | undefined): ((args: readonly unknown[]) => void) | undefined {
  const select = name === undefined ? undefined : drafts[name];
  if (select === undefined || !isModelWriter(writer)) {
    return undefined;
  }
  return (args) => {
    for (const state of select(args)) {
      const outcome = writer.model[ValidateModel](state);
      if (outcome.isError) {
        throw outcome.error;
      }
    }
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
    (call) =>
      (...args: never[]) =>
        carrier.write(() => call(...args), args, binding.writer),
  );
  return Reflect.apply(binding.writer[BindPort], binding.writer, [implementation]);
}
