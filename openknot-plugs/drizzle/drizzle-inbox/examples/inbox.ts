import { drizzleInbox } from "../src/sqlite.ts";
import { createClient } from "@libsql/client";
import { success } from "@openknot-ts/behavior";
import { drizzleUnitOfWork } from "@openknot-ts/drizzle-uow";
import { command, defaultUnitOfWork, writer } from "@openknot-ts/flow";
import type {} from "@openknot-ts/flow/wire";
import { inbox } from "@openknot-ts/inbox";
import { composeModule, defineApplication, plug, runApplication, unit } from "@openknot-ts/wire";
import { drizzle } from "drizzle-orm/libsql";
import { sqliteTable, text } from "drizzle-orm/sqlite-core";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

interface RoleCreated {
  readonly type: "role-created";
  readonly name: string;
}

// A file database with the application's table and the inbox table
const notices = sqliteTable("notices", { text: text("text").notNull() });

const directory = await mkdtemp(join(tmpdir(), "openknot-inbox-example-"));
const client = createClient({ url: `file:${join(directory, "app.db")}` });

await client.executeMultiple(`
  CREATE TABLE notices (text TEXT NOT NULL);
  CREATE TABLE openknot_inbox (consumer TEXT NOT NULL, message_id TEXT NOT NULL, received_at INTEGER NOT NULL,
    PRIMARY KEY (consumer, message_id));
`);

const database = drizzle({ client });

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

const transaction = unit({ factory: () => drizzleUnitOfWork({ database }) });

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

client.close();
await rm(directory, { recursive: true, force: true });
