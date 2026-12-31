import { drizzleInbox } from "../src/sqlite.ts";
import { success } from "@openknot-ts/behavior";
import { drizzleUnitOfWork } from "@openknot-ts/drizzle-uow/sqlite";
import { command, defaultUnitOfWork, writer } from "@openknot-ts/flow";
import type {} from "@openknot-ts/flow/wire";
import { inbox } from "@openknot-ts/inbox";
import { composeModule, defineApplication, plug, runApplication, unit } from "@openknot-ts/wire";
import { drizzle } from "drizzle-orm/node-sqlite";
import { sqliteTable, text } from "drizzle-orm/sqlite-core";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

interface RoleCreated {
  readonly type: "role-created";
  readonly name: string;
}

// A file database with the application's table; the inbox creates its own
const notices = sqliteTable("notices", { text: text("text").notNull() });

const directory = await mkdtemp(join(tmpdir(), "openknot-inbox-example-"));
const connect = () => drizzle({ client: new DatabaseSync(join(directory, "app.db"), { timeout: 500 }) });
const database = connect();

database.$client.exec("CREATE TABLE notices (text TEXT NOT NULL)");

// The command saves a notice; the inbox records the message in the same transaction.
const saveNotice = writer<(text: string) => Promise<void>>();

const notifyRoleCreated = command<RoleCreated>()({
  requirements: { saveNotice },
  run: async (event, ctx) => {
    await ctx.saveNotice(`${event.name} was created`);
    return success();
  },
});

const onRoleCreated = inbox({ name: "role-notifier", handler: notifyRoleCreated });

const transaction = unit({ factory: () => drizzleUnitOfWork({ database, connect }) });

const application = defineApplication({
  inputs: [onRoleCreated],
  modules: [
    composeModule({
      providers: [
        transaction,
        plug({ port: defaultUnitOfWork, requirements: { transaction }, bind: ({ transaction }) => transaction }),
        plug({
          port: saveNotice,
          requirements: { transaction },
          bind:
            ({ transaction }) =>
            async (text) => {
              await (await transaction.current()).insert(notices).values({ text });
            },
        }),
        drizzleInbox({ transaction }),

        // A "broker" that delivers the same message twice
        plug({
          port: onRoleCreated,
          bind: async ({ invoke }) => {
            for (const attempt of [1, 2]) {
              await invoke({ input: { type: "role-created", name: "admin" }, trigger: { messageId: "m1", attempt } });
              console.log(`delivery ${attempt} of m1`);
            }
            return { release() {} };
          },
        }),
      ].map((source) => ({ source })),
    }),
  ],
});

const app = await runApplication(application);
await app.stop();

console.log("notices:", await database.select().from(notices));

database.$client.close();
await rm(directory, { recursive: true, force: true });
