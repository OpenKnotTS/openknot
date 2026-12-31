import type {} from "@openknot-ts/flow/wire";
import { inboxWriters } from "@openknot-ts/inbox";
import type { Requirement, ResolvedReferences } from "@openknot-ts/wire";
import { plug } from "@openknot-ts/wire";
import type { SQL } from "drizzle-orm";
import { sql } from "drizzle-orm";

export interface Transaction<D> {
  readonly session: unknown;
  current(): Promise<D>;
}

/** What differs between databases: how a statement returns its rows and the database clock in milliseconds. */
export interface Dialect<D> {
  readonly now: SQL;
  rows(database: D, query: SQL): Promise<readonly unknown[]>;
}

type ResolvesTransaction<T extends Requirement, D> =
  ResolvedReferences<{ readonly transaction: T }>["transaction"] extends Transaction<D> ? T : never;

export interface DrizzleInboxOptions<T extends Requirement, D> {
  /** The application's `drizzleUnitOfWork()`, whose transaction the receipts join. */
  readonly transaction: ResolvesTransaction<T, D>;
}

const table = sql.identifier("openknot_inbox");

export function drizzleInboxOf<D>({ now, rows }: Dialect<D>) {
  return function drizzleInbox<const T extends Requirement>(options: DrizzleInboxOptions<T, D>) {
    return plug({
      port: inboxWriters,
      requirements: { transaction: options.transaction as T },
      bind: (dependencies) => {
        const { transaction } = dependencies as unknown as { readonly transaction: Transaction<D> };
        return {
          async recordReceived({ consumer, messageId }) {
            const session = await transaction.current();
            if (transaction.session === undefined) {
              throw new TypeError("Inbox receipts must be recorded in the Drizzle Unit of Work's transaction.");
            }
            // The insert waits for a transaction that is recording the same receipt, so exactly one of them handles it.
            const recorded = await rows(
              session,
              sql`
                insert into ${table} (consumer, message_id, received_at) values (${consumer}, ${messageId}, ${now})
                on conflict (consumer, message_id) do nothing
                returning message_id`,
            );
            return recorded.length > 0;
          },
          async forgetReceived(before) {
            await rows(await transaction.current(), sql`delete from ${table} where received_at < ${before}`);
          },
        };
      },
    });
  };
}
