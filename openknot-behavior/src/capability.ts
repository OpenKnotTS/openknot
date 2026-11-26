import { integration } from "./internal/integration.ts";
import { DefinitionIntegrationMarker } from "@openknot-ts/wire/internal/marker";

const CapabilityMarker: unique symbol = Symbol.for("@openknot-ts/behavior/capability");
declare const CapabilityTypes: unique symbol;

export interface CapabilityDefinition {
  readonly [CapabilityMarker]: true;
  readonly kind: "capability";
  readonly name: string;
  readonly fields: readonly string[];
}
export interface Capability<Name extends string = string, Fields extends object = object> extends CapabilityDefinition {
  readonly name: Name;
  readonly fields: readonly (keyof Fields & string)[];
  readonly [CapabilityTypes]?: Fields;
}
type UnionToIntersection<U> = (U extends unknown ? (value: U) => void : never) extends (value: infer I) => void
  ? I
  : never;
export type CapabilityFields<C extends readonly CapabilityDefinition[]> = C extends readonly []
  ? object
  : UnionToIntersection<C[number] extends infer T ? (T extends Capability<string, infer F> ? F : never) : never>;
export function capability<Fields extends object>() {
  return <const Name extends string>(options: {
    readonly name: Name;
    readonly fields: readonly (keyof Fields & string)[];
  }): Capability<Name, Fields> => {
    if (!options.name || new Set(options.fields).size !== options.fields.length) {
      throw new TypeError("Invalid capability definition.");
    }
    return Object.freeze({
      [CapabilityMarker]: true as const,
      [DefinitionIntegrationMarker]: integration(),
      kind: "capability" as const,
      name: options.name,
      fields: Object.freeze([...options.fields]),
    });
  };
}
export function isCapability(value: unknown): value is CapabilityDefinition {
  return typeof value === "object" && value !== null && CapabilityMarker in value && value[CapabilityMarker] === true;
}
