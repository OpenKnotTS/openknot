import type { CapabilityDefinition, CapabilityFields } from "./capability.ts";
import { ModelValidationError } from "./errors.ts";
import { ValidateModel } from "./internal/model-validation.ts";
import { requireOutcome, safely } from "./internal/operation-safety.ts";
import type { ErrorOf, Outcome } from "./outcome.ts";
import { failure, success } from "./outcome.ts";
import { discardedThenable } from "@openknot-ts/wire/internal/synchronous";
import type { StandardSchemaV1 } from "@standard-schema/spec";

export type ModelMutation<State = unknown> = (...args: never[]) => Outcome<State, Error>;
export type ModelMutations<State = unknown> = Readonly<Record<string, ModelMutation<State>>>;
export type ModelQuery = (...args: never[]) => unknown;
export type ModelQueries = Readonly<Record<string, ModelQuery>>;
type NoMethods = Readonly<Record<never, never>>;

type CheckedQueries<Q extends ModelQueries, M extends ModelMutations> = {
  readonly [K in keyof Q]: K extends "name" | "capabilities" | keyof M
    ? never
    : Extract<ReturnType<Q[K]>, PromiseLike<unknown>> extends never
      ? Q[K]
      : never;
};

export type BoundModelMutations<State, M extends ModelMutations, InvariantError extends Error> = {
  readonly [K in keyof M]: (...args: Parameters<M[K]>) => Outcome<State, ErrorOf<ReturnType<M[K]>> | InvariantError>;
};

declare const ModelState: unique symbol;
export type StateOf<T> = T extends { readonly [ModelState]?: infer S } ? S : never;
export type DraftOf<T> = T extends { readonly [ModelDraft]?: infer S } ? S : never;
declare const ModelDraft: unique symbol;

export type Model<
  State,
  M extends ModelMutations,
  Q extends ModelQueries = NoMethods,
  InvariantError extends Error = never,
  C extends readonly CapabilityDefinition[] = readonly [],
> = {
  readonly name?: string;
  readonly capabilities: C;
  readonly [ValidateModel]: (state: unknown) => Outcome<unknown, Error>;
  readonly [ModelState]?: State & CapabilityFields<C>;
  readonly [ModelDraft]?: State & Partial<CapabilityFields<C>>;
} & BoundModelMutations<C extends readonly [] ? State : State & Partial<CapabilityFields<C>>, M, InvariantError> &
  Readonly<Q>;

/** Models without a schema select State once; method signatures and declared errors remain inferred. */
export interface ModelFactory<State> {
  <
    E extends Error,
    const M extends ModelMutations<State> = NoMethods,
    const Q extends ModelQueries = NoMethods,
    const C extends readonly CapabilityDefinition[] = readonly [],
  >(options: {
    readonly name?: string;
    readonly capabilities?: C;
    readonly invariants: (state: Readonly<State>) => Outcome<void, E>;
    readonly mutations?: M & { readonly name?: never; readonly capabilities?: never };
    readonly queries?: Q & CheckedQueries<Q, NoInfer<M>>;
  }): Model<State, M, Q, E, C>;
  <
    const M extends ModelMutations<State> = NoMethods,
    const Q extends ModelQueries = NoMethods,
    const C extends readonly CapabilityDefinition[] = readonly [],
  >(options: {
    readonly name?: string;
    readonly capabilities?: C;
    readonly invariants?: never;
    readonly mutations?: M & { readonly name?: never; readonly capabilities?: never };
    readonly queries?: Q & CheckedQueries<Q, NoInfer<M>>;
  }): Model<State, M, Q, never, C>;
}

/** A schema owns State: it is inferred from the schema's output, and mutations return its input. */
export function model<
  const Schema extends StandardSchemaV1,
  const M extends ModelMutations<NoInfer<StandardSchemaV1.InferInput<Schema>>> = NoMethods,
  const Q extends ModelQueries = NoMethods,
  const C extends readonly CapabilityDefinition[] = readonly [],
>(options: {
  readonly name?: string;
  readonly capabilities?: C;
  readonly invariants: Schema;
  readonly mutations?: M & { readonly name?: never; readonly capabilities?: never };
  readonly queries?: Q & CheckedQueries<Q, NoInfer<M>>;
}): Model<StandardSchemaV1.InferOutput<Schema>, M, Q, ModelValidationError, C>;
/** Without a schema, select State first: model<State>()({ invariants?, mutations, queries }). */
export function model<State>(): ModelFactory<State>;
export function model(options?: Parameters<typeof createModel>[0]): unknown {
  // The factory validates heterogeneous methods at runtime; its public signatures
  // retain each method's inputs, the selected state and its declared errors.
  return options === undefined ? createModel : createModel(options);
}

function createModel(options: {
  readonly name?: string;
  readonly capabilities?: readonly CapabilityDefinition[];
  readonly mutations?: ModelMutations;
  readonly queries?: ModelQueries;
  readonly invariants?: StandardSchemaV1 | ((state: never) => Outcome<void, Error>);
}): Readonly<Record<string, unknown>> {
  const modelName = options.name;
  if (modelName !== undefined && (typeof modelName !== "string" || modelName.length === 0)) {
    throw new TypeError("A model name, when given, must be a non-empty diagnostic name.");
  }
  const capabilities = Object.freeze([...(options.capabilities ?? [])]);
  const names = new Set<string>();
  const fields = new Set<string>();
  for (const capability of capabilities) {
    if (names.has(capability.name)) {
      throw new TypeError(`Duplicate capability '${capability.name}'.`);
    }
    names.add(capability.name);
    for (const field of capability.fields) {
      if (fields.has(field)) {
        throw new TypeError(`Duplicate capability field '${field}'.`);
      }
      fields.add(field);
    }
  }
  const invariant = options.invariants;
  const schema =
    invariant !== undefined &&
    invariant !== null &&
    (typeof invariant === "object" || typeof invariant === "function") &&
    "~standard" in invariant
      ? invariant["~standard"]
      : undefined;
  if (schema !== undefined) {
    if (
      typeof schema !== "object" ||
      schema === null ||
      schema.version !== 1 ||
      typeof schema.vendor !== "string" ||
      typeof schema.validate !== "function"
    ) {
      throw new TypeError("Model invariants must be a Standard Schema v1 schema or a function.");
    }
  } else if (invariant !== undefined && (typeof invariant !== "function" || "~standard" in invariant)) {
    throw new TypeError("Model invariants must be a Standard Schema v1 schema or a function.");
  }
  const validate = (state: unknown): Outcome<unknown, Error> => {
    let base: unknown = state;
    const carried: Record<string, unknown> = {};
    if (fields.size && typeof base === "object" && base !== null && !Array.isArray(base)) {
      const copy = { ...base } as Record<string, unknown>;
      for (const field of fields) {
        if (Object.hasOwn(copy, field)) {
          carried[field] = copy[field];
          delete copy[field];
        }
      }
      base = copy;
    }
    if (schema !== undefined) {
      const parsed = schema.validate(base);
      if (discardedThenable(parsed)) {
        throw new TypeError("Model schema validation must be synchronous.");
      }
      if (parsed.issues !== undefined) {
        return failure(ModelValidationError(parsed.issues));
      }
      if (Object.keys(carried).length === 0) {
        return success(parsed.value);
      }
      const result = { ...(parsed.value as object), ...carried };
      return success(Object.isFrozen(parsed.value) ? Object.freeze(result) : result);
    }
    if (typeof invariant === "function") {
      const checked = invariant(base as never);
      requireOutcome(checked);
      if (checked.isError) {
        return checked;
      }
    }
    return success(state);
  };
  // The states a schema produced for a mutation. Its output need not be its input, so it cannot check them again.
  const parsed = new WeakSet<object>();
  const methods: Record<string, ModelQuery> = Object.create(null) as Record<string, ModelQuery>;
  for (const [kind, definitions] of [
    ["mutation", options.mutations],
    ["query", options.queries],
  ] as const) {
    if (definitions === undefined) {
      continue;
    }
    if (typeof definitions !== "object" || definitions === null || Array.isArray(definitions)) {
      throw new TypeError(`Model ${kind} definitions must be a named object of functions.`);
    }
    for (const [name, execute] of Object.entries(definitions)) {
      if (name === "name") {
        throw new TypeError(`Model ${kind} 'name' conflicts with the model's diagnostic name.`);
      }
      if (name === "capabilities") {
        throw new TypeError(`Model ${kind} 'capabilities' conflicts with the model's capabilities.`);
      }
      if (Object.hasOwn(methods, name)) {
        throw new TypeError(`Duplicate model method '${name}': mutation and query names must be distinct.`);
      }
      if (typeof execute !== "function") {
        throw new TypeError(`Invalid model ${kind}: ${name}`);
      }
      if (kind === "query") {
        methods[name] = (...args: never[]) => {
          const value: unknown = execute(...args);
          if (discardedThenable(value)) {
            throw new TypeError("Model queries must be synchronous.");
          }
          return value;
        };
        continue;
      }
      methods[name] = (...args: never[]) =>
        safely(modelName === undefined ? name : `${modelName}.${name}`, () => {
          const changed: unknown = execute(...args);
          requireOutcome(changed);
          if (changed.isError) {
            return changed;
          }
          const validated = validate(changed.value);
          if (schema !== undefined && !validated.isError) {
            const state = validated.value;
            if (typeof state === "object" && state !== null) {
              parsed.add(state);
            }
          }
          return validated;
        });
    }
  }
  return Object.freeze({
    [ValidateModel]: (state: unknown) =>
      typeof state === "object" && state !== null && parsed.has(state) ? success(state) : validate(state),
    capabilities,
    ...(modelName === undefined ? {} : { name: modelName }),
    ...methods,
  });
}
