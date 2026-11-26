import { outputKinds, resolveOutputBinding } from "../../../output.ts";
import type {
  ModelReference,
  ModelWriter,
  ModelWriterBinding,
  WriterBinding,
  WriterDefinition,
} from "../../../writer.ts";
import { isModelWriter, isWriterComposition } from "../../../writer.ts";
import type { UnitOfWorkExecutor } from "../../uow-runtime.ts";
import { recordWriterBinding } from "../../write-recording.ts";
import type { PortKind } from "../output-plug.ts";
import { fromBinding } from "../output-plug.ts";
import type { AdapterRuntime } from "../shared.ts";
import type { Definition } from "@openknot-ts/wire";

/** A model writer's plug also requires its model's capabilities, and its bind() is given what they bind. */
export function writerPort({
  carrier,
}: AdapterRuntime): PortKind<WriterDefinition, WriterBinding | ModelWriterBinding<ModelReference>> {
  const kind = outputKinds.writer;
  return {
    ...kind,
    needs: (members, plug) => {
      const models = members.filter(isModelWriter);
      const capabilities = new Map<string, Definition>();
      for (const member of models) {
        for (const capability of member.model.capabilities) {
          if (capability.name === "__carrier") {
            throw new TypeError("Reserved requirement name: __carrier");
          }
          if (Object.hasOwn(plug.requirements, capability.name)) {
            throw new TypeError(`Reserved requirement name: ${capability.name}`);
          }
          if (capabilities.has(capability.name) && capabilities.get(capability.name) !== capability) {
            throw new TypeError(`Conflicting capability name: ${capability.name}`);
          }
          capabilities.set(capability.name, capability);
        }
      }
      if (models.length && Object.hasOwn(plug.requirements, "capabilities")) {
        throw new TypeError("Reserved requirement name: capabilities");
      }
      const bindings = (member: ModelWriter<ModelReference>, values: Readonly<Record<string, unknown>>) =>
        Object.freeze(
          member.model.capabilities.map((capability) =>
            Object.freeze({ capability, implementation: values[capability.name] }),
          ),
        );
      const port = plug.port;
      return {
        references: [...capabilities.values()],
        requirements: { ...Object.fromEntries(capabilities), __carrier: carrier },
        context: (values) => {
          const given = isWriterComposition(port)
            ? Object.fromEntries(
                Object.entries(port.members)
                  .filter(([, member]) => isModelWriter(member))
                  .map(([name, member]) => [name, bindings(member as ModelWriter<ModelReference>, values)]),
              )
            : isModelWriter(port)
              ? bindings(port, values)
              : undefined;
          return models.length === 0 || given === undefined ? undefined : { capabilities: given };
        },
      };
    },
    // A writer records at its plug's own boundary, before any decoration.
    bound: (binding, values) => recordWriterBinding(binding, values.__carrier as UnitOfWorkExecutor),
    provide: fromBinding(kind, () => ({}), resolveOutputBinding),
  };
}
