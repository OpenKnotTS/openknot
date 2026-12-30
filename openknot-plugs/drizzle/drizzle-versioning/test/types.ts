import { model } from "@openknot-ts/behavior";
import type { DraftOf, StateOf } from "@openknot-ts/behavior";
import { drizzleWriter } from "@openknot-ts/drizzle-writer";
import { writer } from "@openknot-ts/flow";
import "@openknot-ts/flow/wire";
import { versioned } from "@openknot-ts/versioning";
import { plug } from "@openknot-ts/wire";
import { integer, sqliteTable, text } from "drizzle-orm/sqlite-core";
const roleTable = sqliteTable("roles", {
  id: text().primaryKey(),
  name: text().notNull(),
  version: integer().notNull(),
});
const optionalVersionTable = sqliteTable("optional", {
  id: text().primaryKey(),
  name: text().notNull(),
  version: integer(),
});
const Plain = model<{ id: string; name: string }>()({});
const unversioned = writer(Plain);
const Role = model<{ id: string; name: string }>()({ capabilities: [versioned()] });
const roles = writer(Role);
plug({
  port: roles,
  requirements: { drizzleWriter },
  bind: ({ drizzleWriter, capabilities }) => drizzleWriter(roleTable, capabilities),
});
plug({
  port: roles,
  requirements: { drizzleWriter },
  bind: ({ drizzleWriter, capabilities }) =>
    // @ts-expect-error a table whose version column is nullable does not store the capability's fields
    drizzleWriter(optionalVersionTable, capabilities),
});
plug({
  port: roles,
  requirements: { drizzleWriter },
  // @ts-expect-error a Drizzle writer must receive the model's capability bindings
  bind: ({ drizzleWriter }) => drizzleWriter(roleTable, []),
});
plug({
  port: roles,
  requirements: { drizzleWriter },
  // @ts-expect-error a Drizzle writer must receive the model's capability bindings
  bind: ({ drizzleWriter }) => drizzleWriter(roleTable),
});
plug({
  port: unversioned,
  requirements: { drizzleWriter },
  bind: ({ drizzleWriter, capabilities }) => drizzleWriter(roleTable, capabilities),
});
plug({
  port: unversioned,
  requirements: { drizzleWriter },
  // @ts-expect-error a model without capabilities is bound with its empty bindings
  bind: ({ drizzleWriter }) => drizzleWriter(roleTable, [{ capability: versioned(), implementation: {} }]),
});
plug({
  port: writer.compose({ roles, unversioned }),
  requirements: { drizzleWriter },
  bind: ({ drizzleWriter, capabilities }) => ({
    roles: drizzleWriter(roleTable, capabilities.roles),
    unversioned: drizzleWriter(roleTable, capabilities.unversioned),
  }),
});
plug({
  port: writer.compose({ roles, unversioned }),
  requirements: { drizzleWriter },
  bind: ({ drizzleWriter, capabilities }) => ({
    // @ts-expect-error the bindings of another member do not belong to this model
    roles: drizzleWriter(roleTable, capabilities.unversioned),
    unversioned: drizzleWriter(roleTable, capabilities.unversioned),
  }),
});
const managed = writer(model<{ entity: "role"; id: string; name: string }>()({}));
plug({
  port: managed,
  requirements: { drizzleWriter },
  // The entity name is the model's constant: a table need not repeat it.
  bind: ({ drizzleWriter, capabilities }) => drizzleWriter(roleTable, capabilities),
});
const noted = writer(model<{ id: string; name: string; note?: string }>()({}));
plug({
  port: noted,
  requirements: { drizzleWriter },
  // @ts-expect-error a table without a column for a field of the state would lose it
  bind: ({ drizzleWriter, capabilities }) => drizzleWriter(roleTable, capabilities),
});
const draft: DraftOf<typeof Role> = { id: "a", name: "name" };
const stored: StateOf<typeof Role> = { ...draft, version: 1 };
// @ts-expect-error stored states require version
const bad: StateOf<typeof Role> = draft;
// @ts-expect-error the version must be numeric
const invalid: StateOf<typeof Role> = { ...stored, version: "1" };
void [bad, invalid];
