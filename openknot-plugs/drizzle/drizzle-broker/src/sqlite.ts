import { sqliteRows } from "@openknot-ts/drizzle-uow/sqlite";
import { sqlite, sqlBrokerOver } from "@openknot-ts/sql-broker";
import { index, integer, sqliteTable, text } from "drizzle-orm/sqlite-core";

export type { SqlBrokerOptions as DrizzleBrokerOptions } from "@openknot-ts/sql-broker";

/** The running instances. The broker creates both tables; list them in a schema that Drizzle migrates. */
export const instancesTable = sqliteTable("openknot_instances", {
  id: text("id").primaryKey(),
  url: text("url").notNull(),
  token: text("token").notNull(),
  seen: integer("seen").notNull(),
});

/** Messages waiting for instances that cannot be reached over the network. */
export const instanceMessagesTable = sqliteTable(
  "openknot_instance_messages",
  {
    sequence: integer("sequence").primaryKey({ autoIncrement: true }),
    instance: text("instance").notNull(),
    message: text("message").notNull(),
  },
  (table) => [index("openknot_instance_messages_instance_sequence").on(table.instance, table.sequence)],
);

/** The broker store over SQLite, for instances that share the database file. */
export const drizzleBroker = sqlBrokerOver(sqlite, sqliteRows);
