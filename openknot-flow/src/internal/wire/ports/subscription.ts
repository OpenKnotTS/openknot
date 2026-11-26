import { guardedReferences } from "../../../guard.ts";
import { outputKinds } from "../../../output.ts";
import type { SubscriptionBinding, SubscriptionDefinition } from "../../../subscription.ts";
import { plugPublication } from "../../publication.ts";
import type { SubscriptionImplementation } from "../../subscription-execution.ts";
import { createSubscriptionPort } from "../../subscription-execution.ts";
import type { PortKind } from "../output-plug.ts";
import type { AdapterRuntime } from "../shared.ts";
import { requireContext } from "../shared.ts";
import { errorReports } from "@openknot-ts/error-reporting/wire";
import type { Definition, DefinitionAdapterContext } from "@openknot-ts/wire";
import { unit } from "@openknot-ts/wire";

export function subscriptionPort(runtime: AdapterRuntime): PortKind<SubscriptionDefinition, SubscriptionBinding> {
  const { carrier, environment } = runtime;
  /** Singleton admission and publication; the native binding is resolved in each short scope. */
  function nativePort(
    port: SubscriptionDefinition,
    context: DefinitionAdapterContext,
    native: SubscriptionImplementation,
  ) {
    return unit({
      requirements: { carrier, report: errorReports },
      factory: ({ carrier, report }) =>
        plugPublication(createSubscriptionPort(port, runtime.host(context, carrier, report), native), carrier, port),
    });
  }
  return {
    ...outputKinds.subscription,
    // A subscription port admits and publishes in scopes of its own: its guards are admission dependencies.
    contract: (definition) => ({
      reference: definition,
      references: [...guardedReferences(definition), environment] as readonly Definition[],
      opensScope: true,
      provider: unit.contract(),
    }),
    // A publication executes the plug in its own scope, with the environment; the port's guards belong to
    // admission, which the provided port declares.
    needs: () => ({ references: [environment], requirements: {} }),
    provide: (member, plug, _name, context) => ({
      reference: member,
      // Admission resolves the plug's binding with the port's guards; a publication opens its scope for
      // the plug alone, so it acquires only what delivery needs.
      references: [plug, ...guardedReferences(member), environment] as readonly Definition[],
      opensScope: true,
      provider: nativePort(member, requireContext(context), {
        root: plug,
        resolve: (scope) => {
          const binding = scope.resolve(plug);
          if (!outputKinds.subscription.isBinding(binding)) {
            throw new Error("Output plug did not provide the required subscription binding");
          }
          return binding.implementation;
        },
      }),
    }),
  };
}
