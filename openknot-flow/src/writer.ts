import { integration } from "./internal/integration.ts";
import type { CapabilityDefinition, Deleted, StateOf, DraftOf } from "@openknot-ts/behavior";
import type { Outcome } from "@openknot-ts/behavior";
import type { Bindable, BindingFunction, ImplementationBinding } from "@openknot-ts/behavior/internal/bindable";
import type { ImplementationBindingMarker } from "@openknot-ts/behavior/internal/bindable";
import { callable, hasMethods, portFamily } from "@openknot-ts/behavior/internal/bindable";
import type { Composition } from "@openknot-ts/behavior/internal/composable";
import { composable } from "@openknot-ts/behavior/internal/composable";
import type { ValidateModel } from "@openknot-ts/behavior/internal/model-validation";
import type { BindPort } from "@openknot-ts/wire/internal/marker";
import { DefinitionIntegrationMarker, hasMarker } from "@openknot-ts/wire/internal/marker";

/** The implementation's reported persistence state, without distinguishing insert from update. */
export interface Upserted<State> {
  readonly changeType: "upserted";
  readonly next: State;
}

/** Retains the supplied state; write verification belongs to the implementation and commit to the UoW. */
export function upserted<State>(next: State): Upserted<State> {
  return Object.freeze({ changeType: "upserted", next });
}

/** Erases heterogeneous function arguments without accepting unsafe any. */
export type WriterFunction = BindingFunction;
export const WriterMarker = Symbol.for("@openknot-ts/flow/writer");
export const WriterBindingMarker = Symbol.for("@openknot-ts/flow/writer-binding");
export const WriterCompositionMarker = Symbol.for("@openknot-ts/flow/writer-composition");

export interface WriterDefinition {
  readonly [WriterMarker]: true;
  readonly kind: "writer";
}

export interface Writer<F extends WriterFunction> extends WriterDefinition, Bindable<F, WriterBinding<F>> {}

export interface ModelWriterMethods<M> {
  readonly upsert: (state: DraftOf<M>) => Promise<Upserted<StateOf<M>>>;
  readonly upsertAll: (states: readonly DraftOf<M>[]) => Promise<readonly Upserted<StateOf<M>>[]>;
  readonly delete: (state: StateOf<M>) => Promise<Deleted<StateOf<M>>>;
  readonly deleteAll: (states: readonly StateOf<M>[]) => Promise<readonly Deleted<StateOf<M>>[]>;
}
export type CapabilityRequirements<M> = M extends {
  readonly capabilities: readonly (infer C extends CapabilityDefinition)[];
}
  ? { readonly [P in C as P["name"]]: P }
  : Record<never, never>;
export interface CapabilityBinding<C extends CapabilityDefinition = CapabilityDefinition> {
  readonly capability: C;
  readonly implementation: unknown;
}
/** The bindings of a model's capabilities, in its declaration order: one element per declared capability. */
export type CapabilityBindings<M> = M extends { readonly capabilities: infer C extends readonly CapabilityDefinition[] }
  ? { readonly [I in keyof C]: C[I] extends CapabilityDefinition ? CapabilityBinding<C[I]> : never }
  : never;
/**
 * Type-level witness of the bindings an implementation applied. An implementation that carries it, as the Drizzle
 * writer does, must have received exactly the model's bindings; one that does not carry it is not constrained.
 */
export declare const CapabilityWitness: unique symbol;
export interface WitnessesCapabilities<M> {
  readonly [CapabilityWitness]?: CapabilityBindings<M>;
}
export interface ModelWriter<M> extends WriterDefinition {
  readonly requirements: CapabilityRequirements<M>;
  readonly model: M;
  readonly [BindPort]: (implementation: ModelWriterMethods<M>) => ModelWriterBinding<M>;
}
export interface ModelWriterBinding<M> {
  readonly [ImplementationBindingMarker]: true;
  readonly [WriterBindingMarker]: true;
  readonly writer: ModelWriter<M>;
  readonly implementation: ModelWriterMethods<M>;
}
export type ModelReference = {
  readonly [ValidateModel]: (state: unknown) => Outcome<unknown, Error>;
  readonly capabilities: readonly CapabilityDefinition[];
};
export const modelWriterMethods = ["upsert", "upsertAll", "delete", "deleteAll"] as const;

/** A function writer binds one function; a model writer binds the four methods, which it keeps as they are. */
const writers = portFamily<WriterDefinition, WriterBinding>({
  integration,
  marker: WriterMarker,
  bindingMarker: WriterBindingMarker,
  key: "writer",
  rule: callable,
});
export const isWriter = writers.isDefinition;

const modelWriters = portFamily<ModelWriter<ModelReference>, ModelWriterBinding<ModelReference>>({
  integration,
  marker: WriterMarker,
  bindingMarker: WriterBindingMarker,
  key: "writer",
  has: (definition) => "model" in definition,
  rule: {
    marked: true,
    read: (implementation) => (hasMethods(implementation, modelWriterMethods) ? implementation : undefined),
    after: (binding) => "implementation" in binding,
    message: () => "A model writer requires upsert, upsertAll, delete and deleteAll functions.",
  },
});

export const isModelWriter = modelWriters.isDefinition;

function createModelWriter<M extends ModelReference>(model: M): ModelWriter<M> {
  return modelWriters.create<ModelWriter<M>>({
    kind: "writer",
    fields: {
      model,
      requirements: Object.freeze(
        Object.fromEntries(model.capabilities.map((capability) => [capability.name, capability])),
      ) as CapabilityRequirements<M>,
    },
    references: model.capabilities,
  });
}

export interface WriterBinding<F extends WriterFunction = WriterFunction> extends ImplementationBinding<F> {
  readonly [WriterBindingMarker]: true;
  readonly writer: Writer<F>;
}

export interface WriterComposition<
  P extends Readonly<Record<string, WriterDefinition>> = Readonly<Record<string, WriterDefinition>>,
> extends Composition<typeof WriterCompositionMarker, "writer-composition", P> {}

type Managed<T> = T extends { readonly entity: infer E extends string; readonly id: string | number | bigint }
  ? string extends E
    ? never
    : T
  : never;

export type Element<T> = T extends readonly (infer Item)[] ? Item : T;

type UpsertedState<T> = T extends Upserted<infer State> ? State : never;

type DeletedPayload<T> = T extends { readonly changeType: "deleted"; readonly previous: infer Payload }
  ? Payload
  : never;

/** A writer of managed states deletes with the full state, which identifies the entity and carries its version. */
type ManagedDeletions<F> = F extends (...args: infer A) => infer R
  ? [Managed<Element<A[number]>> | Managed<UpsertedState<Element<Awaited<R>>>>] extends [never]
    ? []
    : [Exclude<DeletedPayload<Element<Awaited<R>>>, Managed<DeletedPayload<Element<Awaited<R>>>>>] extends [never]
      ? []
      : [managedWriterDeletionPayloadMustBeTheFullState: never]
  : [];

function createWriter<M extends ModelReference>(model: M): ModelWriter<M>;
function createWriter<F extends WriterFunction>(...check: ManagedDeletions<F>): Writer<F>;
function createWriter(model?: ModelReference): Writer<WriterFunction> | ModelWriter<ModelReference> {
  if (model !== undefined) {
    return createModelWriter(model);
  }
  return writers.create<Writer<WriterFunction>>({ kind: "writer" });
}

export const writer: typeof createWriter & {
  readonly compose: <const P extends Readonly<Record<string, WriterDefinition>>>(members: P) => WriterComposition<P>;
} = composable(createWriter, {
  name: "writer",
  memberName: "writer",
  marker: WriterCompositionMarker,
  kind: "writer-composition",
  isMember: isWriter,
  metadata: (members) => ({ [DefinitionIntegrationMarker]: integration(members) }),
});

export function isWriterBinding(value: unknown): value is WriterBinding | ModelWriterBinding<ModelReference> {
  return writers.isBinding(value) || modelWriters.isBinding(value);
}

export function isWriterComposition(value: unknown): value is WriterComposition {
  return hasMarker(value, WriterCompositionMarker);
}
