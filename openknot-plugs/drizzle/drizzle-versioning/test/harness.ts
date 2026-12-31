import { drizzleFile } from "../../drizzle-uow/test/drizzle-file.ts";
import { drizzleVersioning } from "../src/index.ts";
import { drizzleUnitOfWork } from "@openknot-ts/drizzle-uow/sqlite";
import { transaction as transactionContract } from "@openknot-ts/drizzle-writer";
import type { WriterTransaction } from "@openknot-ts/drizzle-writer";
import { defaultUnitOfWork } from "@openknot-ts/flow";
import "@openknot-ts/flow/wire";
import { composeModule, defineApplication, plug, runApplication, unit } from "@openknot-ts/wire";
import type { Application } from "@openknot-ts/wire";

/** A SQLite file with one table, and the Unit of Work over it. */
export function sqlite(ddl: string) {
  const file = drizzleFile(ddl);
  return { ...file, transaction: drizzleUnitOfWork(file) };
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
