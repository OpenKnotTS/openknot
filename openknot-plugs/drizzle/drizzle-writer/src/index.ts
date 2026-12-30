import { deleted } from "@openknot-ts/behavior";
import type { CapabilityDefinition, CapabilityFields, Deleted } from "@openknot-ts/behavior";
import { managedIdentity } from "@openknot-ts/behavior/internal/managed";
import { upserted } from "@openknot-ts/flow";
import type { CapabilityBinding, CapabilityWitness, UnitOfWorkImplementation, Upserted } from "@openknot-ts/flow";
import { unit } from "@openknot-ts/wire";
import { and, eq, getTableColumns, getTableName, is } from "drizzle-orm";
import type { Column, InferSelectModel, SQL } from "drizzle-orm";
import { getTableConfig as pgConfig, PgAsyncDatabase, PgTable } from "drizzle-orm/pg-core";
import type { PgColumn, PgQueryResultHKT } from "drizzle-orm/pg-core";
import { getTableConfig as sqliteConfig, SQLiteAsyncDatabase, SQLiteTable } from "drizzle-orm/sqlite-core";

type SQLiteSession = SQLiteAsyncDatabase<"async", unknown>;
type PgSession = PgAsyncDatabase<PgQueryResultHKT>;
export type RowTable = SQLiteTable | PgTable;
export type Row<T extends RowTable> = InferSelectModel<T>;
export type RowInput<T extends RowTable> = { readonly [K in keyof Row<T>]?: Row<T>[K] };
export interface CapabilityWrite {
  readonly stored?: boolean;
  readonly insert?: Readonly<Record<string, unknown>>;
  readonly update?: Readonly<Record<string, unknown>>;
  readonly where?: Readonly<Record<string, unknown>>;
  readonly conflict?: (context: { readonly table: string; readonly key: Readonly<Record<string, unknown>> }) => Error;
}
export type WriteOperation = "upsert" | "delete";
export interface WriterCapability {
  readonly write: (state: object, operation: WriteOperation) => CapabilityWrite;
}
export function writerCapability(implementation: WriterCapability): WriterCapability {
  return Object.freeze(implementation);
}
/**
 * The Unit of Work implementation itself: the same value binds `defaultUnitOfWork` and supplies this contract, so
 * the writes join the Flow transaction instead of running on a transaction context of their own.
 */
export interface WriterTransaction extends UnitOfWorkImplementation {
  current(): Promise<SQLiteSession | PgSession>;
}
/** Provided once by the application's Drizzle Unit of Work; Flow's `defaultUnitOfWork` binds the same contract. */
export const transaction = unit.contract<WriterTransaction>();
export const drizzleWriter = unit({
  requirements: { transaction },
  factory: ({ transaction }) => createDrizzleWriter({ transaction }),
});

type Property = readonly [string, Column];
interface Engine {
  config(): {
    readonly columns: readonly Column[];
    readonly primaryKeys: readonly { readonly columns: readonly Column[] }[];
  };
  insert(values: object, target: readonly Column[] | undefined, update?: object, where?: SQL): Promise<object[]>;
  update(values: object, where: SQL | undefined): Promise<object[]>;
  remove(where: SQL | undefined): Promise<object[]>;
  find(where: SQL | undefined): Promise<object[]>;
}
const resultRows = (query: PromiseLike<unknown>) => query as Promise<object[]>;
function engineOf(session: SQLiteSession | PgSession, table: RowTable): Engine {
  if (is(session, SQLiteAsyncDatabase) && is(table, SQLiteTable)) {
    // Both dialects build these queries through the same calls, which their types do not share.
    return queriesOf(session as unknown as PgSession, table as unknown as PgTable, () => sqliteConfig(table));
  }
  if (is(session, PgAsyncDatabase) && is(table, PgTable)) {
    return queriesOf(session, table, () => pgConfig(table));
  }
  throw new TypeError("The Drizzle session and table must use the same supported dialect");
}
function queriesOf(session: PgSession, table: PgTable, config: Engine["config"]): Engine {
  return {
    config,
    insert: (values, target, update, where) => {
      const insert = session.insert(table).values(values);
      const query =
        target === undefined
          ? insert
          : update === undefined
            ? insert.onConflictDoNothing({ target: target as PgColumn[] })
            : insert.onConflictDoUpdate({
                target: target as PgColumn[],
                set: update,
                ...(where === undefined ? {} : { setWhere: where }),
              });
      return resultRows(query.returning());
    },
    update: (set, where) => resultRows(session.update(table).set(set).where(where).returning()),
    remove: (where) => resultRows(session.delete(table).where(where).returning()),
    find: (where) => resultRows(session.select().from(table).where(where)),
  };
}
interface Plan {
  readonly key: readonly Property[];
  readonly insertable: readonly Property[];
  readonly updatable: readonly Property[];
  readonly columns: Readonly<Record<string, Column>>;
  /** The key columns the database generates, which an insert drops, and the other key columns. Split once per table. */
  readonly generatedKey: readonly Property[];
  readonly ordinaryKey: readonly Property[];
  /** The key columns an ON CONFLICT clause can name. Undefined when the key has generated columns. */
  readonly target: readonly Column[] | undefined;
  readonly name: string;
}
const plans = new WeakMap<RowTable, Plan>();
function generated(column: Column) {
  return (
    (column.generated !== undefined && column.generated.type !== "byDefault") ||
    (column.generatedIdentity !== undefined && column.generatedIdentity.type !== "byDefault")
  );
}
function planOf(table: RowTable, engine: Engine): Plan {
  const cached = plans.get(table);
  if (cached) {
    return cached;
  }
  const config = engine.config();
  const keys = new Set(
    [...config.columns.filter((c) => c.primary), ...config.primaryKeys.flatMap((pk) => pk.columns)].map((c) => c.name),
  );
  const columns = getTableColumns(table) as Record<string, Column>;
  const entries = Object.entries(columns);
  const key = entries.filter(([, c]) => keys.has(c.name));
  if (!key.length) {
    throw new TypeError(`Table ${getTableName(table)} requires a primary key`);
  }
  const generatedKey = key.filter(([, c]) => generated(c));
  const plan = {
    key,
    generatedKey,
    ordinaryKey: key.filter(([, c]) => !generated(c)),
    insertable: entries,
    updatable: entries.filter(([, c]) => !keys.has(c.name) && !generated(c) && c.onUpdateFn === undefined),
    columns,
    target: generatedKey.length ? undefined : key.map(([, c]) => c),
    name: getTableName(table),
  };
  plans.set(table, plan);
  return plan;
}
function select(state: object, properties: readonly Property[], excluded: ReadonlySet<string>) {
  return Object.fromEntries(
    properties
      .filter(([key]) => !excluded.has(key) && Reflect.get(state, key) !== undefined)
      .map(([key]) => [key, Reflect.get(state, key)]),
  );
}
/** Refuses a state with a value that no column stores: its receipt would say that it was. */
function requireColumns(state: object, plan: Plan, capabilities: readonly CapabilityBinding[]) {
  for (const [name, value] of Object.entries(state)) {
    if (
      value !== undefined &&
      !Object.hasOwn(plan.columns, name) &&
      !capabilities.some(({ capability }) => capability.fields.includes(name)) &&
      !(name === "entity" && managedIdentity(state) !== undefined)
    ) {
      throw new TypeError(`The ${plan.name} table has no column for the state's ${name}`);
    }
  }
}
const isEmptied = (state: object, name: string) => Object.hasOwn(state, name) && Reflect.get(state, name) === undefined;
/** What an update writes: a field that the state holds as undefined has no value, so its nullable column is emptied. */
function selectUpdate(state: object, plan: Plan, excluded: ReadonlySet<string>) {
  const emptied = plan.updatable
    .filter(([name, column]) => !column.notNull && !excluded.has(name) && isEmptied(state, name))
    .map(([name]) => [name, null]);
  return { ...select(state, plan.updatable, excluded), ...Object.fromEntries(emptied) };
}
/** The state as the database stored it. A field that the state holds as undefined stays so over a NULL. */
function receiptOf<S extends object, R>(state: S, row: object) {
  const values = Object.entries(row).filter(([name, value]) => value !== null || !isEmptied(state, name));
  return { ...state, ...Object.fromEntries(values) } as S & R;
}
function prepare(state: object, capabilities: readonly CapabilityBinding[], operation: WriteOperation) {
  return capabilities.map(({ capability, implementation }) => {
    if (
      typeof implementation !== "object" ||
      implementation === null ||
      !("write" in implementation) ||
      typeof implementation.write !== "function"
    ) {
      throw new TypeError(`Invalid writer capability implementation: ${capability.name}`);
    }
    return { fields: capability.fields, write: (implementation as WriterCapability).write(state, operation) };
  });
}
/** The fields the bound capabilities store in a row. */
type BoundCapabilities<C> = { readonly [I in keyof C]: C[I] extends CapabilityBinding<infer D> ? D : never };
type BoundFields<C extends readonly CapabilityBinding[]> =
  BoundCapabilities<C> extends infer D extends readonly CapabilityDefinition[] ? CapabilityFields<D> : never;
/** A table must store every field of the capabilities it is bound to, with the column types the state carries. */
type StoresFields<T extends RowTable, C extends readonly CapabilityBinding[]> =
  Row<T> extends BoundFields<C> ? [] : [tableDoesNotStoreTheFieldsOfItsCapabilities: never];
/** A state's fields that the table has no column for, which nothing can satisfy; `entity` names a managed state. */
type StoresState<S, T extends RowTable> = { readonly [K in Exclude<keyof S, keyof Row<T> | "entity">]?: never };
/** What the writer applied: the exact bindings it was given, which Flow compares with the model's. */
export interface DrizzleWriter<T extends RowTable, C extends readonly CapabilityBinding[]> {
  readonly [CapabilityWitness]?: C;
  upsert<S extends RowInput<T>>(state: S & StoresState<S, T>): Promise<Upserted<S & Row<T>>>;
  upsertAll<S extends RowInput<T>>(states: readonly (S & StoresState<S, T>)[]): Promise<Upserted<S & Row<T>>[]>;
  delete<S extends RowInput<T>>(state: S): Promise<Deleted<S & Row<T>>>;
  deleteAll<S extends RowInput<T>>(states: readonly S[]): Promise<Deleted<S & Row<T>>[]>;
}
export function createDrizzleWriter({ transaction }: { readonly transaction: WriterTransaction }) {
  return function <T extends RowTable, const C extends readonly CapabilityBinding[]>(
    table: T,
    capabilities: C,
    ..._check: StoresFields<T, C>
  ): DrizzleWriter<T, C> {
    async function each<S extends RowInput<T>>(states: readonly S[], operation: "upsert" | "delete") {
      const prepared = states.map((state) => prepare(state, capabilities, operation));
      const session = await transaction.current();
      const engine = engineOf(session, table);
      const plan = planOf(table, engine);
      if (operation === "upsert") {
        for (const state of states) {
          requireColumns(state, plan, capabilities);
        }
      }
      const results = [];
      for (let i = 0; i < states.length; i++) {
        const state = states[i]!;
        const effects = prepared[i]!;
        const excluded = new Set(effects.flatMap((effect) => [...effect.fields]));
        const insert = select(state, plan.insertable, excluded);
        const update: Record<string, unknown> = selectUpdate(state, plan, excluded);
        const extra: Record<string, unknown> = {};
        let stored: boolean | undefined;
        let conflict: CapabilityWrite["conflict"];
        for (const effect of effects) {
          Object.assign(insert, effect.write.insert);
          Object.assign(update, effect.write.update);
          Object.assign(extra, effect.write.where);
          if (effect.write.stored !== undefined) {
            if (stored !== undefined && stored !== effect.write.stored) {
              throw new TypeError("Conflicting writer capability write decisions");
            }
            stored = effect.write.stored;
          }
          conflict ??= effect.write.conflict;
        }
        const key = Object.fromEntries(plan.key.map(([name]) => [name, Reflect.get(state, name)]));
        const requireKey = () => {
          for (const [name, value] of Object.entries(key)) {
            if (value === undefined || value === null) {
              throw new TypeError(`A stored ${plan.name} state requires its primary key ${name}`);
            }
          }
        };
        for (const name of [...Object.keys(insert), ...Object.keys(update)]) {
          if (!Object.hasOwn(plan.columns, name)) {
            throw new TypeError(`Unknown column: ${name}`);
          }
        }
        const equal = ([name, value]: readonly [string, unknown]) => {
          const column = plan.columns[name];
          if (!column) {
            throw new TypeError(`Unknown column: ${name}`);
          }
          return eq(column, value);
        };
        const capabilityConditions = () => Object.entries(extra).map(equal);
        const conditions = () => [...Object.entries(key).map(equal), ...capabilityConditions()];
        /** Updates the row the key and the capabilities select; with nothing to set, reads it instead. */
        const rewrite = async () => {
          const where = and(...conditions());
          const rewritten = Object.keys(update).length ? await engine.update(update, where) : await engine.find(where);
          if (rewritten[0] === undefined) {
            throw (
              conflict?.({ table: plan.name, key }) ?? new TypeError(`No row matched the key of the ${plan.name} state`)
            );
          }
          return rewritten;
        };
        const carries = (properties: readonly Property[]) =>
          properties.filter(([name]) => key[name] !== undefined && key[name] !== null).length;
        let found: object[];
        if (operation === "delete") {
          requireKey();
          found = await engine.remove(and(...conditions()));
        } else if (plan.generatedKey.length > 0) {
          // The database assigns the generated key columns and an insert drops them, so the key decides the write:
          // a state with its whole key is an existing row to update, one with only its ordinary key is new.
          const generatedKey = carries(plan.generatedKey);
          const ordinaryKey = carries(plan.ordinaryKey);
          if (generatedKey === plan.generatedKey.length && ordinaryKey === plan.ordinaryKey.length) {
            if (stored === false) {
              throw (
                conflict?.({ table: plan.name, key }) ??
                new TypeError(`The generated key of a ${plan.name} state cannot be inserted`)
              );
            }
            found = await rewrite();
          } else if (generatedKey === 0 && ordinaryKey === plan.ordinaryKey.length) {
            if (stored === true) {
              throw new TypeError(`A stored ${plan.name} state must carry its generated key`);
            }
            found = await engine.insert(insert, undefined);
          } else {
            throw new TypeError(`A ${plan.name} state carries only part of its primary key`);
          }
        } else if (stored === true) {
          requireKey();
          found = await rewrite();
        } else if (carries(plan.key) === 0) {
          // A state without its key, which the database fills from a default, can never conflict on it.
          found = await engine.insert(insert, undefined);
        } else if (carries(plan.key) < plan.key.length) {
          throw new TypeError(`A ${plan.name} state carries only part of its primary key`);
        } else if (stored === false) {
          found = await engine.insert(insert, plan.target);
        } else {
          found = await engine.insert(
            insert,
            plan.target,
            Object.keys(update).length ? update : Object.fromEntries(plan.key.map(([name]) => [name, key[name]])),
            Object.keys(extra).length ? and(...capabilityConditions()) : undefined,
          );
        }
        const row = found[0];
        if (row === undefined) {
          if (conflict) {
            throw conflict({ table: plan.name, key });
          }
          throw new Error(`No row affected in ${plan.name}`);
        }
        const merged = receiptOf<S, Row<T>>(state, row);
        results.push(operation === "delete" ? deleted(merged) : upserted(merged));
      }
      return results;
    }
    return {
      upsert: async <S extends RowInput<T>>(state: S) => (await each([state], "upsert"))[0] as Upserted<S & Row<T>>,
      upsertAll: async <S extends RowInput<T>>(states: readonly S[]) =>
        (await each(states, "upsert")) as Upserted<S & Row<T>>[],
      delete: async <S extends RowInput<T>>(state: S) => (await each([state], "delete"))[0] as Deleted<S & Row<T>>,
      deleteAll: async <S extends RowInput<T>>(states: readonly S[]) =>
        (await each(states, "delete")) as Deleted<S & Row<T>>[],
    };
  };
}
