import type { ErrorOf, Outcome } from "@openknot-ts/behavior";
import { failure, success } from "@openknot-ts/behavior";
import type { FlowExecutionError, Handler, InputResult, Requirements, Timestamp } from "@openknot-ts/flow";
import { command, isHandler, listener, writer } from "@openknot-ts/flow";
import type {} from "@openknot-ts/flow/wire";
import { unit } from "@openknot-ts/wire";

/** A message that a consumer received; the same message reaches each of its consumers once. */
export interface Receipt {
  readonly consumer: string;
  readonly messageId: string;
}

/**
 * Records a receipt in the current Unit of Work's native transaction, and rejects outside one. False when a committed
 * one exists: a receipt that another transaction is recording is waited for.
 */
export const recordReceived = writer<(receipt: Receipt) => Promise<boolean>>();

/** Removes the receipts recorded before a moment; a message delivered again after that is handled again. */
export const forgetReceived = writer<(before: Timestamp) => Promise<void>>();

/** What a store plug binds, over the application's database. */
export const inboxWriters = writer.compose({ recordReceived, forgetReceived });

const consumers = unit({ factory: () => new Set<string>() });

export interface InboxOptions<I, R extends Requirements, O extends InputResult> {
  /** Stable across deployments: receipts are kept under it. Each inbox of the application has its own. */
  readonly name: string;
  /** The command that handles a message, in the transaction that records it. */
  readonly handler: Handler<I, R, O, "command">;
}

/**
 * A listener that handles each message once. The message is recorded in the transaction of its command, so both commit
 * or neither does: a delivery that failed is handled when it comes again, and one that succeeded is skipped.
 */
export function inbox<I, R extends Requirements, O extends InputResult>(options: InboxOptions<I, R, O>) {
  type Result = Promise<Outcome<void, ErrorOf<Awaited<O>> | FlowExecutionError>>;
  const { name, handler } = options;

  if (typeof name !== "string" || name.trim().length === 0) {
    throw new TypeError("inbox() requires a name.");
  }
  if (!isHandler(handler) || handler.kind !== "command") {
    throw new TypeError("inbox() handler must be a command().");
  }

  // Two inboxes of one name would skip each other's messages; singletons are built at startup, so it fails there.
  const consumer = unit({
    requirements: { consumers },
    factory: ({ consumers }) => {
      if (consumers.has(name)) {
        throw new TypeError(`inbox() name '${name}' is declared more than once.`);
      }
      consumers.add(name);
      return name;
    },
  });

  const receive = command<{ readonly messageId: string; readonly input: I }>()({
    requirements: { consumer, recordReceived, handler },
    unitOfWork: handler.unitOfWork,
    run: async ({ messageId, input }, ctx): Result => {
      if (!(await ctx.recordReceived({ consumer: ctx.consumer, messageId }))) {
        return success();
      }
      const handled = await ctx.handler(input);
      return handled.isError ? failure(handled.error) : success();
    },
  });

  return listener<I>()({
    tag: name,
    requirements: { receive },
    run: async (input, ctx): Result => {
      const { messageId } = ctx.trigger;
      if (messageId === undefined) {
        throw new TypeError(`inbox() '${name}' requires the messageId of every delivery.`);
      }
      return ctx.receive({ messageId, input });
    },
  });
}
