import type { DefinitionIntegration } from "@openknot-ts/wire";
import { BindPort, DefinitionIntegrationMarker, define, hasMarker } from "@openknot-ts/wire/internal/marker";

/** Heterogeneous callable contracts keep their concrete signature at the boundary. */
export type BindingFunction = (...args: never[]) => unknown;

export const ImplementationBindingMarker = Symbol.for("@openknot-ts/behavior/implementation-binding");

export interface ImplementationBinding<F extends BindingFunction> {
  readonly [ImplementationBindingMarker]: true;
  readonly implementation: F;
}

export interface Bindable<F extends BindingFunction, B extends ImplementationBinding<F>> {
  [BindPort](implementation: F): B;
}

/** What a layer's definitions tell Wire about themselves: which adapter interprets them, and what they refer to. */
export function integrationOf(
  name: string,
  load: DefinitionIntegration["load"],
): (references?: readonly object[]) => DefinitionIntegration {
  return (references = []) => Object.freeze({ name, references: Object.freeze([...references]), load });
}

/** Shared by standalone convenience execution across dependency kinds. */
export function isImplementationBinding(value: unknown): value is ImplementationBinding<BindingFunction> {
  return (
    hasMarker(value, ImplementationBindingMarker) &&
    "implementation" in value &&
    typeof value.implementation === "function"
  );
}

/** Whether a value is an object that has every one of these members as a function. */
export function hasMethods<const Name extends string>(
  value: unknown,
  names: readonly Name[],
): value is Readonly<Record<Name, BindingFunction>> {
  return (
    typeof value === "object" &&
    value !== null &&
    names.every((name) => typeof (value as Readonly<Record<string, unknown>>)[name] === "function")
  );
}

/**
 * Whether a binding holds an object whose members of these names are functions, asking in this order for each: that the
 * binding has an implementation, that it is an object, then that each member is there and is a function.
 */
export function holdsMethods(binding: object, names: readonly string[]): boolean {
  const held = (): unknown => Reflect.get(binding, "implementation");
  return (
    "implementation" in binding &&
    typeof held() === "object" &&
    held() !== null &&
    names.every((name) => name in (held() as object) && typeof Reflect.get(held() as object, name) === "function")
  );
}

/** What a port accepts as the implementation a plug binds to it, and what its binding keeps of it. */
export interface ImplementationRule {
  /** Whether the binding carries the implementation marker: it holds the implementation as it was given. */
  readonly marked: boolean;
  /** What the binding keeps of an implementation, or undefined when the port does not accept it. */
  readonly read: (implementation: unknown) => unknown;
  /** What a binding must satisfy before its reference is looked at. */
  readonly before?: (binding: unknown) => boolean;
  /** What a binding must satisfy once its reference is a definition of the family. */
  readonly after?: (binding: object) => boolean;
  readonly message: (kind: string) => string;
}

/** A function, kept as it is. */
export const callable: ImplementationRule = {
  marked: true,
  read: (implementation) => (typeof implementation === "function" ? implementation : undefined),
  before: isImplementationBinding,
  message: (kind) => `A ${kind}'s implementation must be a function.`,
};

/**
 * One family of ports: the markers of its definitions and bindings, the field its binding refers to its definition by,
 * and the rule for its implementations. It builds the definitions, which bind through `[BindPort]` into frozen bindings
 * that own their implementation, and it says which values are its definitions and bindings.
 */
export function portFamily<D extends object, B extends object>(family: {
  readonly integration: (references?: readonly object[]) => DefinitionIntegration;
  readonly marker: symbol;
  readonly bindingMarker: symbol;
  readonly key: string;
  readonly rule: ImplementationRule;
  /** Narrows the definitions of the marker to those of this family. */
  readonly has?: (definition: object) => boolean;
}) {
  const { integration, marker, bindingMarker, key, rule, has } = family;

  const isDefinition = (value: unknown): value is D => hasMarker(value, marker) && (has?.(value) ?? true);

  const isBinding = (value: unknown): value is B =>
    (rule.before?.(value) ?? true) &&
    hasMarker(value, bindingMarker) &&
    key in value &&
    isDefinition(Reflect.get(value, key)) &&
    (rule.after?.(value) ?? true);

  /** A binding owns its implementation; the original definition is never mutated. */
  function create<P extends D>(options: {
    readonly kind: string;
    /** The definition's own fields, after its kind. */
    readonly fields?: object;
    readonly references?: readonly object[];
  }): P {
    const { kind, fields, references } = options;
    const definition = define(marker, kind, {
      ...fields,
      [DefinitionIntegrationMarker]: integration(references),
      [BindPort]: (implementation: unknown) => {
        const kept = rule.read(implementation);
        if (kept === undefined) {
          throw new TypeError(rule.message(kind));
        }
        return Object.freeze({
          ...(rule.marked ? { [ImplementationBindingMarker]: true } : {}),
          [bindingMarker]: true,
          [DefinitionIntegrationMarker]: integration([definition]),
          [key]: definition,
          implementation: kept,
        });
      },
    });
    return definition as unknown as P;
  }

  return { isDefinition, isBinding, create };
}
