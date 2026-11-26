import { upserted, writer } from "../../src/index.ts";
import type { Upserted, Writer } from "../../src/index.ts";
import { operation, reader, success } from "@openknot-ts/behavior";
import type { Outcome } from "@openknot-ts/behavior";
import type { Reader } from "@openknot-ts/behavior";
import type { Definition, ValueOverride, Decoration } from "@openknot-ts/wire";
import { decorate, override, plug, unit } from "@openknot-ts/wire";

export type State = { readonly entity: "role"; readonly id: string; readonly name: string };
export type Save = (state: State) => Promise<Upserted<State>>;
export type Binding =
  | "plug"
  | "decorated"
  | "decorated-new"
  | "decorated-changed"
  | "twice"
  | "override"
  | "unit"
  | "unit-decorated"
  | "compose";

export function binding(kind: Binding, port: Writer<Save>, run: Save, events?: string[]) {
  const definitions: (Definition | Decoration)[] = [];
  const overrides: ValueOverride[] = [];
  if (kind === "override") {
    overrides.push(override(port, run));
  } else if (kind === "unit" || kind === "unit-decorated") {
    definitions.push(unit({ provides: port, lifetime: "scoped", factory: () => run }));
  } else if (kind === "compose") {
    definitions.push(plug({ port: writer.compose({ port }), bind: () => ({ port: run }) }));
  } else {
    definitions.push(plug({ port, bind: () => run }));
  }
  if (
    kind === "decorated" ||
    kind === "decorated-new" ||
    kind === "decorated-changed" ||
    kind === "twice" ||
    kind === "unit-decorated"
  ) {
    definitions.push(
      decorate(port, {
        requirements: {},
        wrap: (inner) => async (value) => {
          events?.push("decorator:start");
          const receipt = await inner(value);
          events?.push("decorator:end");
          if (kind === "decorated-new") {
            return upserted(receipt.next);
          }
          if (kind === "decorated-changed") {
            return upserted({ ...receipt.next, name: "changed" });
          }
          return receipt;
        },
      }),
    );
  }
  if (kind === "twice") {
    definitions.push(
      decorate(port, {
        requirements: {},
        wrap: (inner) => async (value) => {
          events?.push("decorator2:start");
          const result = await inner(value);
          events?.push("decorator2:end");
          return result;
        },
      }),
    );
  }
  return { definitions, overrides };
}

export function readerBinding(kind: Binding, port: Reader<Save>, run: Save, events?: string[]) {
  const definitions: (Definition | Decoration)[] = [];
  const overrides: ValueOverride[] = [];
  if (kind === "override") {
    overrides.push(override(port, run));
  } else if (kind === "unit" || kind === "unit-decorated") {
    definitions.push(unit({ provides: port, lifetime: "scoped", factory: () => run }));
  } else if (kind === "compose") {
    definitions.push(plug({ port: reader.compose({ port }), bind: () => ({ port: run }) }));
  } else {
    definitions.push(plug({ port, bind: () => run }));
  }
  if (
    kind === "decorated" ||
    kind === "decorated-new" ||
    kind === "decorated-changed" ||
    kind === "twice" ||
    kind === "unit-decorated"
  ) {
    definitions.push(
      decorate(port, {
        requirements: {},
        wrap: (inner) => async (value) => {
          events?.push("decorator:start");
          const receipt = await inner(value);
          events?.push("decorator:end");
          if (kind === "decorated-new") {
            return upserted(receipt.next);
          }
          if (kind === "decorated-changed") {
            return upserted({ ...receipt.next, name: "changed" });
          }
          return receipt;
        },
      }),
    );
  }
  if (kind === "twice") {
    definitions.push(
      decorate(port, {
        requirements: {},
        wrap: (inner) => async (value) => {
          events?.push("decorator2:start");
          const result = await inner(value);
          events?.push("decorator2:end");
          return result;
        },
      }),
    );
  }
  return { definitions, overrides };
}

/** What an operation answers: the change it made. */
export type Change = Outcome<{ readonly output: { readonly changeType: "updated"; readonly next: State } }, Error>;
export type OperationRun = (state: State) => Promise<Change>;

/**
 * An operation is its own implementation: it is provided by its definition, not bound by a plug, so `provided` stands
 * in the matrix for the plug binding of the other ports.
 */
export function operationBinding(kind: Exclude<Binding, "plug"> | "provided", run: OperationRun, events?: string[]) {
  const port = operation({ run: (state: State) => run(state) } as never) as unknown as Parameters<typeof override>[0];
  const definitions: (Definition | Decoration)[] = [];
  const overrides: ValueOverride[] = [];
  if (kind === "override") {
    overrides.push(override(port, run as never));
  } else if (kind === "unit" || kind === "unit-decorated") {
    definitions.push(unit({ provides: port, lifetime: "scoped", factory: () => run } as never));
  } else if (kind === "compose") {
    definitions.push(operation.compose({ port: port as never }) as never);
  } else {
    definitions.push(port as never);
  }
  const wrapped =
    (name: string, changed: (result: Change) => Change) => (inner: OperationRun) => async (state: State) => {
      events?.push(`${name}:start`);
      const result = await inner(state);
      events?.push(`${name}:end`);
      return changed(result);
    };
  if (["decorated", "decorated-new", "decorated-changed", "twice", "unit-decorated"].includes(kind)) {
    definitions.push(
      decorate(port, {
        requirements: {},
        wrap: wrapped("decorator", (result) =>
          result.isError || kind === "decorated" || kind === "twice" || kind === "unit-decorated"
            ? result
            : success({
                output: {
                  changeType: "updated" as const,
                  next:
                    kind === "decorated-changed"
                      ? { ...result.value.output.next, name: "changed" }
                      : result.value.output.next,
                },
              }),
        ),
      } as never) as never,
    );
  }
  if (kind === "twice") {
    definitions.push(
      decorate(port, { requirements: {}, wrap: wrapped("decorator2", (result) => result) } as never) as never,
    );
  }
  return { port, definitions, overrides };
}
