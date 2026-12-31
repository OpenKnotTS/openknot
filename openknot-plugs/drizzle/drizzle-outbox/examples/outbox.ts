import { drizzleOutbox, outboxTable } from "../src/sqlite.ts";
import { success } from "@openknot-ts/behavior";
import { drizzleUnitOfWork } from "@openknot-ts/drizzle-uow/sqlite";
import { command, defaultUnitOfWork, publisher, writer } from "@openknot-ts/flow";
import type {} from "@openknot-ts/flow/wire";
import { outbox } from "@openknot-ts/outbox";
import { composeModule, defineApplication, plug, runApplication, unit } from "@openknot-ts/wire";
import { drizzle } from "drizzle-orm/node-sqlite";
import { sqliteTable, text } from "drizzle-orm/sqlite-core";
import { EventEmitter, once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

interface RoleCreated {
  readonly type: "role-created";
  readonly name: string;
}

// A file database with the application's table; the store creates its own
const roles = sqliteTable("roles", {
  id: text("id").primaryKey(),
  name: text("name").notNull(),
});

const directory = await mkdtemp(join(tmpdir(), "openknot-outbox-example-"));
const connect = () => drizzle({ client: new DatabaseSync(join(directory, "app.db"), { timeout: 500 }) });
const database = connect();

database.$client.exec("CREATE TABLE roles (id TEXT PRIMARY KEY, name TEXT NOT NULL)");

// The command saves a role and publishes an event in the same transaction.
const roleEvents = publisher<RoleCreated>();
const saveRole = writer<(role: { readonly id: string; readonly name: string }) => Promise<void>>();

const createRole = command<{ readonly id: string; readonly name: string }>()({
  requirements: { saveRole, roleEvents },
  run: async (role, ctx) => {
    await ctx.saveRole(role);
    await ctx.roleEvents.publish({ type: "role-created", name: role.name });
    return success();
  },
});

// The "broker" the outbox delivers to after the commit: its send() resolves once the message is taken
const bus = new EventEmitter<{ roleCreated: [RoleCreated, string | undefined] }>();
bus.on("roleCreated", (event, messageId) => console.log(`delivered ${event.name} as ${messageId}`));

const transaction = unit({ factory: () => drizzleUnitOfWork({ database, connect }) });

const roleEventsBus = plug({
  port: roleEvents,
  bind: () => ({
    connection: undefined,
    send: async (event, { messageId }) => void bus.emit("roleCreated", event, messageId),
  }),
});

const application = defineApplication({
  modules: [
    composeModule({
      providers: [
        createRole,
        transaction,
        plug({ port: defaultUnitOfWork, requirements: { transaction }, bind: ({ transaction }) => transaction }),
        plug({
          port: saveRole,
          requirements: { transaction },
          bind:
            ({ transaction }) =>
            async (role) => {
              await (await transaction.current()).insert(roles).values(role);
            },
        }),

        // The outbox takes the native publisher's place; the store keeps records in the same transaction.
        outbox({ name: "role-events", plug: roleEventsBus }),
        drizzleOutbox({ transaction }),
      ].map((source) => ({ source })),
    }),
  ],
});

const app = await runApplication(application);

const delivered = once(bus, "roleCreated");
await app.withScope((scope) => scope.resolve(createRole)({ id: "r1", name: "admin" }));
await delivered;

await app.stop();

console.log("undelivered:", await database.$count(outboxTable));

database.$client.close();
await rm(directory, { recursive: true, force: true });
