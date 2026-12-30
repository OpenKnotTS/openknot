import { cache } from "../src/index.ts";
import { reader } from "@openknot-ts/behavior";
import type {} from "@openknot-ts/behavior/wire";

interface Role {
  readonly entity: "role";
  readonly id: string;
}

const findRole = reader<(id: string) => Promise<Role | undefined>>();
const listRoles = reader<() => Promise<readonly Role[]>>();
const listByTeam = reader<(team: string) => Promise<readonly Role[]>>();
const listUsers = reader<() => Promise<readonly { readonly entity: "user"; readonly id: string }[]>>();

const layer = {
  entity: "role",
  strategy: "snapshot",
  port: findRole,
  persist: () => () => {},
  bind: () => ({}),
} as const;

cache({ ...layer, load: listRoles });
// A function loads a partial set, from the layer's own requirements.
cache({ ...layer, load: () => [] });
cache({ ...layer });

// @ts-expect-error A load reads every state without arguments.
cache({ ...layer, load: findRole });
// @ts-expect-error A load reads every state without arguments.
cache({ ...layer, load: listByTeam });
// @ts-expect-error A load reads the entity that the layer keeps.
cache({ ...layer, load: listUsers });
