import "@openknot-ts/flow/wire";
import { database, databaseHealth, transaction } from "./database.ts";
import { storage, identity } from "./drizzle.ts";
import { drizzleBroker } from "@openknot-ts/drizzle-broker/sqlite";
import { drizzleInbox } from "@openknot-ts/drizzle-inbox/sqlite";
import { drizzleOutbox } from "@openknot-ts/drizzle-outbox/sqlite";
import { drizzleVersioning } from "@openknot-ts/drizzle-versioning";
import { drizzleWriter, transaction as writerTransaction } from "@openknot-ts/drizzle-writer";
import { providePlugs, unit } from "@openknot-ts/wire";

export { accessConfig, identity, roles, logs, storage } from "./drizzle.ts";
export { database, databaseHealth, transaction } from "./database.ts";

const transactions = unit({
  provides: writerTransaction,
  requirements: { transaction },
  factory: ({ transaction }) => transaction,
});

export const io = providePlugs([
  database,
  transaction,
  transactions,
  drizzleWriter,
  drizzleVersioning,
  drizzleBroker({ transaction }),
  drizzleOutbox({ transaction }),
  drizzleInbox({ transaction }),
  databaseHealth,
  identity,
  storage,
]);
