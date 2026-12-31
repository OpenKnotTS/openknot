import { postgresRows } from "@openknot-ts/drizzle-uow";
import { postgres, sqlBrokerOver } from "@openknot-ts/sql-broker";
import { bigint, index, pgTable, text } from "drizzle-orm/pg-core";

export type { SqlBrokerOptions as DrizzleBrokerOptions } from "@openknot-ts/sql-broker";

/** The running instances. The broker creates both tables; list them in a schema that Drizzle migrates. */
export const instancesTable = pgTable("openknot_instances", {
  id: text("id").primaryKey(),
  url: text("url").notNull(),
  token: text("token").notNull(),
  seen: bigint("seen", { mode: "number" }).notNull(),
});

/** Messages waiting for instances that cannot be reached over the network. */
export const instanceMessagesTable = pgTable(
  "openknot_instance_messages",
  {
    sequence: bigint("sequence", { mode: "number" }).primaryKey().generatedAlwaysAsIdentity(),
    instance: text("instance").notNull(),
    message: text("message").notNull(),
  },
  (table) => [index("openknot_instance_messages_instance_sequence").on(table.instance, table.sequence)],
);

/** The broker store over PostgreSQL. */
export const drizzleBroker = sqlBrokerOver(postgres, postgresRows);
