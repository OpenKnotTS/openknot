import { snapshotRequirements } from "../../definitions.ts";
import type { OutputKind, OutputMember, RuntimeOutputBinding } from "../../output.ts";
import { bindingReference, compositionMembers, isOutputPort, normalizeOutputPorts } from "../../output.ts";
import type { FamilyAdapter } from "./shared.ts";
import { lifetime } from "./shared.ts";
import type {
  AdaptedDefinition,
  Definition,
  DefinitionAdapterContext,
  PlugDefinition,
  ProvidedDefinition,
} from "@openknot-ts/wire";
import { isPlug, unit } from "@openknot-ts/wire";
import { bindPorts } from "@openknot-ts/wire/internal/plug-bindings";

type Values = Readonly<Record<string, unknown>>;
type Provide<Member extends OutputMember> = (
  member: Member,
  plug: PlugDefinition,
  name: string | undefined,
  context?: DefinitionAdapterContext,
) => ProvidedDefinition;

/** What Flow adds to a kind of output port to adapt it: its bare contract, and how its plugs are built and provide it. */
export interface PortKind<
  Member extends OutputMember = OutputMember,
  Binding extends object = RuntimeOutputBinding,
> extends OutputKind<Member, Binding> {
  /** The bare port: by default a contract its plugs implement, bound once per scope. */
  contract?(definition: Member, context?: DefinitionAdapterContext): AdaptedDefinition;
  /** What a plug of this kind's ports needs beyond what it declares, and what its bind() is given beyond that. */
  needs?(
    members: readonly Member[],
    plug: PlugDefinition,
  ): {
    readonly references: readonly Definition[];
    readonly requirements: Readonly<Record<string, Definition>>;
    readonly context?: (values: Values) => object | undefined;
  };
  /** What becomes of a binding once its plug has bound it. */
  bound?(binding: Binding, values: Values): unknown;
  /** One member of the plug's port, provided by the plug; `name` is its name in a composition. */
  provide(...args: Parameters<Provide<Member>>): ProvidedDefinition;
}

/**
 * A member made of the binding its plug builds, with what the member needs besides it: the plug's binding is
 * resolved in its own scope, so the member is built from requirements alone.
 */
export function fromBinding<Member extends OutputMember, Binding extends object>(
  kind: OutputKind<Member, Binding>,
  requirements: (member: Member) => Readonly<Record<string, Definition>>,
  resolve: (binding: Binding, values: Values) => unknown,
): Provide<Member> {
  return (member, plug, name) => ({
    reference: member,
    pure: true,
    provider: unit({
      lifetime,
      requirements: { outputAdapter: plug, ...requirements(member) },
      factory: (values) => {
        const bindings = values.outputAdapter;
        const binding = name === undefined ? bindings : (bindings as Values)[name];
        if (!kind.isBinding(binding)) {
          throw new Error("Output plug did not provide the required binding");
        }
        return resolve(binding, values);
      },
    }),
  });
}

/** The bare ports of the kinds. */
export function adaptPorts(kinds: readonly PortKind[]): FamilyAdapter {
  return (definition, context) => {
    for (const kind of kinds) {
      if (kind.isDefinition(definition)) {
        return kind.contract?.(definition, context) ?? { reference: definition, provider: unit.contract({ lifetime }) };
      }
    }
    return undefined;
  };
}

/** Output plugs: one generic adapter, which knows no kind. Reader plugs are Behavior's. */
export function adaptOutputPlug(kinds: readonly PortKind[]): FamilyAdapter {
  const isBinding = (binding: unknown): binding is RuntimeOutputBinding =>
    kinds.some((kind) => kind.isBinding(binding));
  return (definition, context) => {
    if (!isPlug(definition) || !isOutputPort(definition.port)) {
      return undefined;
    }
    const port = definition.port;
    const kind = kinds.find((candidate) => candidate.isDefinition(port) || candidate.isComposition?.(port));
    if (kind === undefined) {
      return undefined;
    }
    snapshotRequirements(definition.requirements);
    const members = normalizeOutputPorts(port);
    const needs = kind.needs?.(members, definition) ?? { references: [], requirements: {} };
    if (Object.keys(definition.options).length > 0) {
      throw new TypeError("Unknown plug option");
    }
    const named = compositionMembers(port);
    const names = named === undefined ? [undefined] : Object.keys(named);
    return {
      reference: definition,
      references: needs.references,
      // A binding is built from its requirements alone: it is scoped only when one of them is.
      pure: true,
      provider: unit({
        lifetime,
        requirements: { ...definition.requirements, ...needs.requirements } as Readonly<Record<string, Definition>>,
        factory: (values) => {
          // What a kind adds under a name is the kind's: a declared requirement of that name reads as none.
          const declared = Object.fromEntries(
            Object.keys(definition.requirements).map((key) => [
              key,
              Object.hasOwn(needs.requirements, key) ? undefined : values[key],
            ]),
          );
          const given = needs.context?.(values);
          const bindings = bindPorts(
            definition,
            given === undefined ? declared : { ...declared, ...given },
            isBinding,
            bindingReference,
            named,
          );
          const bound = (binding: unknown) =>
            isBinding(binding) ? (kind.bound?.(binding, values) ?? binding) : binding;
          return named === undefined
            ? bound(bindings)
            : Object.freeze(
                Object.fromEntries(Object.entries(bindings).map(([key, binding]) => [key, bound(binding)])),
              );
        },
      }),
      provides: members.map((member, index) => kind.provide(member, definition, names[index], context)),
    };
  };
}
