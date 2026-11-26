import { writer, upserted } from "../src/index.ts";
import type { ModelWriterMethods } from "../src/index.ts";
import { model, deleted } from "@openknot-ts/behavior";
import { plug } from "@openknot-ts/wire";
import "../src/wire.ts";
const Item = model<{ id: string }>()({});
const items = writer(Item);
plug({
  port: items,
  bind: () => ({
    upsert: async (state) => {
      // @ts-expect-error state has an id, not a label
      void state.label;
      return upserted(state);
    },
    upsertAll: async (states) => states.map(upserted),
    delete: async (state) => deleted(state),
    deleteAll: async (states) => states.map(deleted),
  }),
});
// @ts-expect-error the plug must implement all four methods
plug({ port: items, bind: () => ({ upsert: async (state: { id: string }) => upserted(state) }) });
const group = writer.compose({ items, metric: writer<(n: number) => Promise<number>>() });
void group;

const typed = writer(model<{ id: string }>()({}));
type Methods = ModelWriterMethods<typeof Item>;
function verifyInputs(methods: Methods): void {
  // @ts-expect-error a model state requires its id
  void methods.upsert({ name: "bad" });
}
void [typed, verifyInputs];

import { capability } from "@openknot-ts/behavior";
import type { MissingImplementations, NeedsOf } from "@openknot-ts/wire";
const version = capability<{ version: number }>()({ name: "versioning", fields: ["version"] });
const Versioned = model<{ id: string }>()({ capabilities: [version] });
const versionedWriter = writer(Versioned);
type Missing = MissingImplementations<NeedsOf<typeof versionedWriter>, never>;
const missing: Missing = "versioning";
void missing;

import { command } from "../src/index.ts";
import { success } from "@openknot-ts/behavior";
import { composeModule, defineApplication, runApplication, unit } from "@openknot-ts/wire";
const commandWithCapability = command({ requirements: { versionedWriter }, run: () => success() });
const versionedPlug = plug({
  port: versionedWriter,
  bind: () => ({
    upsert: async (s) => upserted({ ...s, version: 1 }),
    upsertAll: async (ss) => ss.map((s) => upserted({ ...s, version: 1 })),
    delete: async (s) => deleted(s),
    deleteAll: async (ss) => ss.map(deleted),
  }),
});
const withoutCapability = defineApplication({
  modules: [composeModule({ providers: { commandWithCapability, versionedPlug } })],
});
// @ts-expect-error the model writer requires a versioning implementation
void runApplication(withoutCapability);
void runApplication(
  defineApplication({
    modules: [
      composeModule({
        providers: {
          commandWithCapability,
          versionedPlug,
          versioning: unit({ provides: version, factory: () => ({}) }),
        },
      }),
    ],
  }),
);

import type { CapabilityBinding, CapabilityBindings } from "../src/index.ts";
const stamp = capability<{ stamp: string }>()({ name: "stamp", fields: ["stamp"] });
const Stamped = model<{ id: string }>()({ capabilities: [version, stamp] });
const bindings: CapabilityBindings<typeof Stamped> = [
  { capability: version, implementation: {} },
  { capability: stamp, implementation: {} },
];
// @ts-expect-error the bindings follow the model's declaration order
const reordered: CapabilityBindings<typeof Stamped> = [bindings[1], bindings[0]];
// @ts-expect-error every declared capability has a binding
const incomplete: CapabilityBindings<typeof Stamped> = [bindings[0]];
const none: CapabilityBindings<typeof Item> = [];
const bound: CapabilityBinding<typeof version> = bindings[0];
void [reordered, incomplete, none, bound];
const stampedWriter = writer(Stamped);
plug({
  port: stampedWriter,
  bind: ({ capabilities }) => {
    const [first, second] = capabilities;
    first.capability.name satisfies "versioning";
    second.capability.name satisfies "stamp";
    return {
      upsert: async (s) => upserted({ ...s, version: 1, stamp: "" }),
      upsertAll: async (ss) => ss.map((s) => upserted({ ...s, version: 1, stamp: "" })),
      delete: async (s) => deleted(s),
      deleteAll: async (ss) => ss.map(deleted),
    };
  },
});
