import type { Upserted } from "./writer.ts";
import type { Created, Deleted, OperationOutput, Unchanged, Updated } from "@openknot-ts/behavior";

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
