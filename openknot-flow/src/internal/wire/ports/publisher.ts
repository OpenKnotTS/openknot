import { outputKinds } from "../../../output.ts";
import { resolvePublisher } from "../../../publisher.ts";
import type { PublisherBinding, PublisherDefinition } from "../../../publisher.ts";
import type { ExecutionEnvironment } from "../../execution-runtime.ts";
import { plugPublication } from "../../publication.ts";
import type { PortKind } from "../output-plug.ts";
import { fromBinding } from "../output-plug.ts";
import type { AdapterRuntime } from "../shared.ts";

export function publisherPort({ environment }: AdapterRuntime): PortKind<PublisherDefinition, PublisherBinding> {
  const kind = outputKinds.publisher;
  return {
    ...kind,
    // A publication follows the execution that publishes it, so it is made with the environment.
    provide: fromBinding(
      kind,
      () => ({ __environment: environment }),
      (binding, values) => {
        const scope = values.__environment as ExecutionEnvironment;
        return plugPublication(resolvePublisher(binding), scope.uow, binding.publisher, () => ({
          signal: scope.signal,
          propagation: scope.propagation,
        }));
      },
    ),
  };
}
