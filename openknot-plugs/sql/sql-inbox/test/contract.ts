import { error, failure, success } from "@openknot-ts/behavior";
import type { InputInvoker, UnitOfWorkImplementation } from "@openknot-ts/flow";
import { command, defaultUnitOfWork, InternalFlowError, scheduler, writer } from "@openknot-ts/flow";
import type {} from "@openknot-ts/flow/wire";
import type { inboxWriters } from "@openknot-ts/inbox";
import { forgetReceived, inbox } from "@openknot-ts/inbox";
import type { Plug, Provider, Requirements } from "@openknot-ts/wire";
import { composeModule, defineApplication, plug, runApplication } from "@openknot-ts/wire";
import assert from "node:assert/strict";
import { setTimeout as sleep } from "node:timers/promises";

export const Refused = error("Refused");

type Settle = () => Promise<boolean>;

interface Message {
  readonly roleId: string;
  /** Called once the handler has written: whether it then succeeds. */
  readonly settle?: Settle;
}

export interface ApplicationOptions<T extends UnitOfWorkImplementation> {
  readonly transaction: Provider<T>;
  readonly store: Plug<typeof inboxWriters, Requirements>;
  readonly save: (transaction: T, roleId: string) => Promise<unknown>;
  /** Without it Flow runs on a Unit of Work that has no native transaction. */
  readonly native?: false;
}

/** An application whose listener writes a role for each message, over the inbox store of a database. */
export async function application<T extends UnitOfWorkImplementation>(options: ApplicationOptions<T>) {
  const { store, save, native } = options;
  const transaction = options.transaction as Provider<UnitOfWorkImplementation>;
  const saveRole = writer<(roleId: string) => Promise<void>>();
  const change = command<Message>()({
    requirements: { saveRole },
    run: async ({ roleId, settle }, ctx) => {
      await ctx.saveRole(roleId);
      return (await settle?.()) === false ? failure(Refused()) : success();
    },
  });
  const onChange = inbox({ name: "roles", handler: change });
  const forget = scheduler({
    schedule: { every: { days: 1 } },
    requirements: { forgetReceived },
    run: async (_input, ctx) => {
      await ctx.forgetReceived(ctx.trigger.scheduledAt);
      return success();
    },
  });
  let receive!: InputInvoker<typeof onChange>;
  let tick!: InputInvoker<typeof forget>;
  const providers = [
    transaction,
    store,
    plug({
      port: saveRole,
      requirements: { transaction },
      bind:
        ({ transaction }) =>
        async (roleId) =>
          void (await save(transaction as T, roleId)),
    }),
    plug({ port: onChange, bind: ({ invoke }) => ((receive = invoke), { release() {} }) }),
    plug({ port: forget, bind: ({ invoke }) => ((tick = invoke), { release() {} }) }),
    ...(native === false
      ? []
      : [plug({ port: defaultUnitOfWork, requirements: { transaction }, bind: ({ transaction }) => transaction })]),
  ];
  const app = await runApplication(
    defineApplication({
      inputs: [onChange, forget],
      modules: [composeModule({ providers: providers.map((source) => ({ source })) })],
    }),
    { stopOn: [] },
  );
  return {
    deliver: (messageId: string, roleId: string, settle?: Settle) =>
      receive({ input: { roleId, ...(settle === undefined ? {} : { settle }) }, trigger: { messageId } }),
    forget: (before: number) => tick({ trigger: { scheduledAt: before } }),
    stop: () => app.stop(),
  };
}

/** What a database holds, seen from outside the application. */
export interface Kept {
  readonly roles: readonly string[];
  readonly receipts: readonly { readonly consumer: string; readonly messageId: string; readonly receivedAt: number }[];
}

/** The store's contract, on a database without roles and receipts. */
export async function storeContract<T extends UnitOfWorkImplementation>(
  options: ApplicationOptions<T>,
  kept: () => Promise<Kept>,
): Promise<void> {
  const handled = async () => {
    const { roles, receipts } = await kept();
    return {
      roles: roles.toSorted(),
      receipts: receipts.map(({ consumer, messageId }) => `${consumer}:${messageId}`).toSorted(),
    };
  };

  // Without a transaction nothing is recorded, and the message is not handled.
  const outside = await application({ ...options, native: false });
  try {
    await assert.rejects(
      outside.deliver("m1", "r1"),
      (failed) => InternalFlowError.is(failed) && /in the Unit of Work's transaction/.test(String(failed.cause)),
    );
    assert.deepEqual(await handled(), { roles: [], receipts: [] });
  } finally {
    await outside.stop();
  }

  const { deliver, forget, stop } = await application(options);
  try {
    // A failure keeps neither the work nor the receipt, so the message is handled when it comes again, and only then.
    await assert.rejects(
      deliver("m1", "r1", async () => false),
      Refused.is,
    );
    assert.deepEqual(await handled(), { roles: [], receipts: [] });
    const before = Date.now();
    await deliver("m1", "r1");
    await deliver("m1", "r1");
    assert.deepEqual(await handled(), { roles: ["r1"], receipts: ["roles:m1"] });
    const { receivedAt } = (await kept()).receipts[0]!;
    assert.ok(Math.abs(receivedAt - before) < 5_000, `received at ${receivedAt}`);

    await deliver("m2", "r2");
    assert.deepEqual(await handled(), { roles: ["r1", "r2"], receipts: ["roles:m1", "roles:m2"] });

    // Deliveries at the same time wait for each other: none fails, and the message that came twice is handled once.
    const slowly = async () => {
      await sleep(20);
      return true;
    };
    await Promise.all([deliver("m3", "r3", slowly), deliver("m3", "r3", slowly), deliver("m4", "r4", slowly)]);
    assert.deepEqual(await handled(), {
      roles: ["r1", "r2", "r3", "r4"],
      receipts: ["roles:m1", "roles:m2", "roles:m3", "roles:m4"],
    });

    // Receipts are forgotten by the moment they were recorded.
    await forget(receivedAt);
    assert.deepEqual((await handled()).receipts, ["roles:m1", "roles:m2", "roles:m3", "roles:m4"]);
    await forget(Date.now() + 60_000);
    assert.deepEqual(await handled(), { roles: ["r1", "r2", "r3", "r4"], receipts: [] });
  } finally {
    await stop();
  }
}
