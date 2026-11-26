import { adaptGuards, adaptHandlers, adaptHooks } from "./handlers.ts";
import { createInputAdapter } from "./inputs.ts";
import { adaptOutputPlug, adaptPorts } from "./output-plug.ts";
import { publisherPort } from "./ports/publisher.ts";
import { subscriptionPort } from "./ports/subscription.ts";
import { unitOfWorkPort } from "./ports/unit-of-work.ts";
import { writerPort } from "./ports/writer.ts";
import type { FamilyAdapter } from "./shared.ts";
import { createAdapterRuntime } from "./shared.ts";
import type { AdaptedDefinition, DefinitionAdapter, DefinitionAdapterContext } from "@openknot-ts/wire";

/** One adapter per application; each definition family adapts only its own kinds. */
export function createFlowAdapter(): DefinitionAdapter {
  const runtime = createAdapterRuntime();
  // Writers, publishers, topics and broadcasts, and units of work: the output ports Flow adapts.
  const ports = [unitOfWorkPort(), publisherPort(runtime), subscriptionPort(runtime), writerPort(runtime)];
  const families: readonly FamilyAdapter[] = [
    adaptHandlers(runtime),
    adaptHooks(runtime),
    adaptGuards(runtime),
    adaptPorts(ports),
    adaptOutputPlug(ports),
    createInputAdapter(runtime),
  ];
  return Object.freeze({
    name: "@openknot-ts/flow",
    adapt(definition: object, context?: DefinitionAdapterContext): AdaptedDefinition | undefined {
      for (const adapt of families) {
        const adapted = adapt(definition, context);
        if (adapted !== undefined) {
          return adapted;
        }
      }
      return undefined;
    },
  });
}
