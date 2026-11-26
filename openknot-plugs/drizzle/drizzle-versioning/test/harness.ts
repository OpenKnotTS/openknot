import { drizzleVersioning } from "../src/index.ts";
import { createClient } from "@libsql/client";
import { drizzleUnitOfWork } from "@openknot-ts/drizzle-uow";
import { transaction as transactionContract } from "@openknot-ts/drizzle-writer";
import type { WriterTransaction } from "@openknot-ts/drizzle-writer";
import { defaultUnitOfWork } from "@openknot-ts/flow";
import "@openknot-ts/flow/wire";
import { composeModule, defineApplication, plug, runApplication, unit } from "@openknot-ts/wire";
import type { Application } from "@openknot-ts/wire";
import { drizzle } from "drizzle-orm/libsql";

/** An in-memory libSQL database with one table, and the Unit of Work over it. */
export async function sqlite(ddl: string) {
  const client = createClient({ url: ":memory:" });
  await client.execute(ddl);
  const database = drizzle({ client });
  return { client, database, transaction: drizzleUnitOfWork({ database }) };
}

/**
 * An application whose one Unit of Work supplies drizzle-writer's `transaction` contract and Flow's
 * `defaultUnitOfWork`, with the versioning implementation.
 */
export function versionedApplication(
  transaction: WriterTransaction,
  providers: Parameters<typeof composeModule>[0]["providers"],
): Promise<Application> {
  return runApplication(
    defineApplication({
      modules: [
        composeModule({
          providers: {
            ...providers,
            drizzleVersioning,
            transactions: unit({ provides: transactionContract, factory: () => transaction }),
            uow: plug({
              port: defaultUnitOfWork,
              requirements: { transactions: transactionContract },
              bind: ({ transactions }) => transactions,
            }),
          },
        }),
      ],
    }),
  );
}
