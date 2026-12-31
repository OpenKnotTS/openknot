import { error, failure, success } from "@openknot-ts/behavior";
import type { InputInvoker, UnitOfWorkImplementation } from "@openknot-ts/flow";
import { command, defaultUnitOfWork, scheduler, writer } from "@openknot-ts/flow";
import type {} from "@openknot-ts/flow/wire";
import type { inboxWriters } from "@openknot-ts/inbox";
import { forgetReceived, inbox } from "@openknot-ts/inbox";
import type { Plug, Provider, Requirements } from "@openknot-ts/wire";
import { composeModule, defineApplication, plug, runApplication } from "@openknot-ts/wire";

export const Refused = error("Refused");

type Settle = () => Promise<boolean>;

interface Message {
  readonly roleId: string;
  /** Called once the handler has written: whether it then succeeds. */
  readonly settle?: Settle;
}

interface ApplicationOptions<T extends UnitOfWorkImplementation> {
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
