import { integration } from "./internal/integration.ts";
import type {
  CapabilityDefinition,
  Created,
  Deleted,
  OperationOutput,
  StateOf,
  DraftOf,
  Unchanged,
  Updated,
} from "@openknot-ts/behavior";
import type { Outcome } from "@openknot-ts/behavior";
import type { Bindable, BindingFunction, ImplementationBinding } from "@openknot-ts/behavior/internal/bindable";
import { bindable, ImplementationBindingMarker, isBindableBinding } from "@openknot-ts/behavior/internal/bindable";
import type { Composition } from "@openknot-ts/behavior/internal/composable";
import { composable } from "@openknot-ts/behavior/internal/composable";
import type { ValidateModel } from "@openknot-ts/behavior/internal/model-validation";
import { BindPort, DefinitionIntegrationMarker, hasMarker } from "@openknot-ts/wire/internal/marker";

/** The implementation's reported persistence state, without distinguishing insert from update. */
export interface Upserted<State> {
  readonly changeType: "upserted";
  readonly next: State;
}

/** Retains the supplied state; write verification belongs to the implementation and commit to the UoW. */
export function upserted<State>(next: State): Upserted<State> {
  return Object.freeze({ changeType: "upserted", next });
}

type ChangeOf<O, Kind> = Extract<O, { readonly changeType: Kind }>;
type ChangedState<O> = O extends { readonly changeType: "created" | "updated"; readonly next: infer State }
  ? State
  : O extends { readonly changeType: "deleted"; readonly previous: infer State }
    ? State
    : O extends { readonly changeType: "unchanged"; readonly current: infer State }
      ? State
      : never;

type Changes = OperationOutput<unknown> | readonly OperationOutput<unknown>[];
type ChangeItem<O> = [O] extends [readonly (infer Change)[]] ? Change : O;

/** A single output writes one state; a list writes its states in one call. A mix of both has no writer. */
type Write<O, State, Receipt> = [O] extends [readonly unknown[]]
  ? (states: readonly State[]) => PromiseLike<readonly Receipt[]>
  : [O] extends [OperationOutput<unknown>]
    ? (state: State) => PromiseLike<Receipt>
    : never;

/** The writers persist() needs: an upsert when the output can create or update, a delete when it can delete. */
export type PersistWriters<O extends Changes, State = ChangedState<ChangeItem<O>>> = ([
  ChangeOf<ChangeItem<O>, "created" | "updated">,
] extends [never]
  ? { readonly upsert?: Write<O, State, Upserted<State>> }
  : { readonly upsert: Write<O, State, Upserted<State>> }) &
  ([ChangeOf<ChangeItem<O>, "deleted">] extends [never]
    ? { readonly delete?: Write<O, State, Deleted<State>> }
    : { readonly delete: Write<O, State, Deleted<State>> });

/** The persisted state: the upserted or unchanged state, or undefined once deleted; a list keeps its order and drops deletions. */
export type Persisted<O extends Changes> = [O] extends [readonly (infer Change)[]]
  ? readonly ChangedState<Exclude<Change, ChangeOf<Change, "deleted">>>[]
  : ChangedState<Exclude<O, ChangeOf<O, "deleted">>> | ([ChangeOf<O, "deleted">] extends [never] ? never : undefined);

type ModelPersistenceWriter = {
  readonly upsert: (...args: never[]) => PromiseLike<Upserted<unknown>>;
  readonly upsertAll: (...args: never[]) => PromiseLike<readonly Upserted<unknown>[]>;
  readonly delete: (...args: never[]) => PromiseLike<Deleted<unknown>>;
  readonly deleteAll: (...args: never[]) => PromiseLike<readonly Deleted<unknown>[]>;
};
type ModelDraft<W extends ModelPersistenceWriter> = Parameters<W["upsert"]>[0];
type ModelStored<W extends ModelPersistenceWriter> = Awaited<ReturnType<W["upsert"]>>["next"];
type ModelChanges<W extends ModelPersistenceWriter> =
  | Created<ModelDraft<W>>
  | Updated<ModelDraft<W>>
  | Deleted<ModelStored<W>>
  | Unchanged<ModelStored<W>>;
type ModelPersisted<O extends Changes, W extends ModelPersistenceWriter> = [O] extends [readonly unknown[]]
  ? readonly ModelStored<W>[]
  :
      | ([Exclude<O, Deleted<unknown>>] extends [never] ? never : ModelStored<W>)
      | ([Extract<O, Deleted<unknown>>] extends [never] ? never : undefined);

type Writers<Upsert, Delete> = { readonly upsert?: Upsert; readonly delete?: Delete };
type SingleWriters = Writers<
  (state: unknown) => PromiseLike<Upserted<unknown>>,
  (state: unknown) => PromiseLike<unknown>
>;
type ListWriters = Writers<
  (states: readonly unknown[]) => PromiseLike<readonly Upserted<unknown>[]>,
  (states: readonly unknown[]) => PromiseLike<unknown>
>;

/**
 * Applies an operation's output: created/updated upsert their next state, deleted deletes its previous state, unchanged
 * writes nothing. A list upserts all its next states in one call, then deletes all its previous states in one call.
 */
export function persist<const O extends Changes, W extends ModelPersistenceWriter>(
  output: O & (ChangeItem<O> extends ModelChanges<NoInfer<W>> ? unknown : never),
  writers: W,
): Promise<ModelPersisted<O, W>>;
export function persist<const O extends Changes>(output: O, writers: PersistWriters<O>): Promise<Persisted<O>>;
export async function persist(
  output: Changes,
  writers: Writers<unknown, unknown> & { readonly upsertAll?: unknown; readonly deleteAll?: unknown },
): Promise<unknown> {
  return Array.isArray(output)
    ? persistList(
        output,
        writers as ListWriters & {
          readonly upsertAll?: ListWriters["upsert"];
          readonly deleteAll?: ListWriters["delete"];
        },
      )
    : persistOne(output as OperationOutput<unknown>, writers as SingleWriters);
}

async function persistList(
  outputs: readonly OperationOutput<unknown>[],
  writers: ListWriters & { readonly upsertAll?: ListWriters["upsert"]; readonly deleteAll?: ListWriters["delete"] },
): Promise<unknown[]> {
  const upserts = outputs.flatMap((output) =>
    output.changeType === "created" || output.changeType === "updated" ? [output.next] : [],
  );
  const deletions = outputs.flatMap((output) => (output.changeType === "deleted" ? [output.previous] : []));
  const receipts = upserts.length === 0 ? [] : await (writers.upsertAll ?? writers.upsert)!.call(writers, upserts);

  if (receipts.length !== upserts.length) {
    throw new TypeError(`An upsert writer returned ${receipts.length} receipts for ${upserts.length} states.`);
  }

  if (deletions.length !== 0) {
    await (writers.deleteAll ?? writers.delete)!.call(writers, deletions);
  }

  let written = 0;
  return outputs.flatMap((output) => {
    switch (output.changeType) {
      case "created":
      case "updated":
        return [receipts[written++]!.next];
      case "deleted":
        return [];
      case "unchanged":
        return [output.current];
    }
  });
}

async function persistOne(output: OperationOutput<unknown>, writers: SingleWriters): Promise<unknown> {
  switch (output.changeType) {
    case "created":
    case "updated":
      return (await writers.upsert!(output.next)).next;
    case "deleted":
      await writers.delete!(output.previous);
      return undefined;
    case "unchanged":
      return output.current;
  }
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
 * row writer does, must have received exactly the model's bindings; one that does not carry it is not constrained.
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
type ModelReference = {
  readonly [ValidateModel]: (state: unknown) => Outcome<unknown, Error>;
  readonly capabilities: readonly CapabilityDefinition[];
};
export const modelWriterMethods = ["upsert", "upsertAll", "delete", "deleteAll"] as const;
export function isModelWriter(value: unknown): value is ModelWriter<ModelReference> {
  return isWriter(value) && "model" in value;
}
function createModelWriter<M extends ModelReference>(model: M): ModelWriter<M> {
  const definition: ModelWriter<M> = Object.freeze({
    [WriterMarker]: true as const,
    [DefinitionIntegrationMarker]: integration(model.capabilities),
    kind: "writer" as const,
    model,
    requirements: Object.freeze(
      Object.fromEntries(model.capabilities.map((capability) => [capability.name, capability])),
    ) as CapabilityRequirements<M>,
    [BindPort]: (implementation: ModelWriterMethods<M>): ModelWriterBinding<M> => {
      if (
        typeof implementation !== "object" ||
        implementation === null ||
        modelWriterMethods.some((key) => typeof implementation[key] !== "function")
      ) {
        throw new TypeError("A model writer requires upsert, upsertAll, delete and deleteAll functions.");
      }
      return Object.freeze({
        [ImplementationBindingMarker]: true as const,
        [WriterBindingMarker]: true as const,
        [DefinitionIntegrationMarker]: integration([definition]),
        writer: definition,
        implementation,
      });
    },
  });
  return definition;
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

type Element<T> = T extends readonly (infer Item)[] ? Item : T;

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
  return bindable<WriterFunction, Writer<WriterFunction>, WriterBinding<WriterFunction>>({
    name: "writer",
    define: (bindPort) => ({
      [WriterMarker]: true,
      [DefinitionIntegrationMarker]: integration(),
      kind: "writer",
      [BindPort]: bindPort,
    }),
    bind: (writer, implementation) => ({
      [ImplementationBindingMarker]: true,
      [WriterBindingMarker]: true,
      [DefinitionIntegrationMarker]: integration([writer]),
      writer,
      implementation,
    }),
  });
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

export function isWriter(value: unknown): value is WriterDefinition {
  return hasMarker(value, WriterMarker);
}

export function isWriterBinding(value: unknown): value is WriterBinding | ModelWriterBinding<ModelReference> {
  return (
    isBindableBinding(value, WriterBindingMarker, "writer", isWriter) ||
    (hasMarker(value, WriterBindingMarker) &&
      "writer" in value &&
      isModelWriter(value.writer) &&
      "implementation" in value)
  );
}

export function isWriterComposition(value: unknown): value is WriterComposition {
  return hasMarker(value, WriterCompositionMarker);
}
