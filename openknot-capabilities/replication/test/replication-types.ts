import { replication } from "../src/index.ts";
import { reader } from "@openknot-ts/behavior";
import type {} from "@openknot-ts/behavior/wire";
import { plug, providePlugs } from "@openknot-ts/wire";

interface State {
  readonly entity: "role";
  readonly id: string;
}

const roleReader = reader<(id: string) => Promise<State | undefined>>();
const listRoles = reader<() => Promise<readonly State[]>>();

// @ts-expect-error A distributed section whose port states lack version requires order.
const sharedNoOrder = replication.distributed({
  entity: "role",
  port: roleReader,
  namespace: "test:role",
  load: listRoles,
});

const sharedValid = replication.distributed({
  entity: "role",
  port: roleReader,
  namespace: "test:role:valid",
  load: listRoles,
  order: (state) => state.id,
});

// A replication is listed in a plug module like the plug it replaces.
const roleReaders = plug({ port: roleReader, bind: () => async () => undefined });
const listed = providePlugs([replication({ roleReaders, sharedValid })]);

// Without an argument it could answer nothing, and a load of nothing counts as complete.
replication.distributed({
  entity: "role",
  port: roleReader,
  namespace: "test:role:one",
  // @ts-expect-error A load reads every state without arguments.
  load: roleReader,
  order: (state) => state.id,
});

const listByTeam = reader<(team: string) => Promise<readonly State[]>>();
replication.distributed({
  entity: "role",
  port: roleReader,
  namespace: "test:role:team",
  // @ts-expect-error A load reads every state without arguments.
  load: listByTeam,
  order: (state) => state.id,
});

const listUsers = reader<() => Promise<readonly { readonly entity: "user"; readonly id: string }[]>>();
replication.distributed({
  entity: "role",
  port: roleReader,
  namespace: "test:role:user",
  // @ts-expect-error A load reads the entity that the layer replicates.
  load: listUsers,
  order: (state) => state.id,
});

const pageRoles = reader<() => AsyncIterable<readonly State[]>>();
const listPaged = reader<(cursor?: string) => Promise<{ readonly items: readonly State[] }>>();
replication.distributed({
  entity: "role",
  port: roleReader,
  namespace: "test:role:pages",
  load: pageRoles,
  order: (state) => state.id,
});
replication.distributed({
  entity: "role",
  port: roleReader,
  namespace: "test:role:items",
  load: listPaged,
  order: (state) => state.id,
});

void sharedNoOrder;
void listed;

const storage = { persist: () => () => undefined, bind: () => ({}) };
const byId = reader.compose({ byId: roleReader });

// An instance layer alone needs no order and no store.
const rolesLocal = replication.instance({ entity: "role", port: byId, load: listRoles, ...storage });
providePlugs([replication({ roleReaders, rolesLocal })]);

// @ts-expect-error A layer that loads names its entity.
replication.instance({ port: byId, load: listRoles, ...storage });

// @ts-expect-error A layer loads the entity that its port answers.
replication.instance({ entity: "role", port: byId, load: listUsers, ...storage });
