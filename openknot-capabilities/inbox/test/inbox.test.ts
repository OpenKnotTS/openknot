import type { Receipt } from "../src/index.ts";
import { forgetReceived, inbox, inboxWriters } from "../src/index.ts";
import { error, failure, success } from "@openknot-ts/behavior";
import type { InputInvoker, InputPortDefinition, Listener, ListenerTrigger } from "@openknot-ts/flow";
import { command, defaultUnitOfWork, InternalFlowError, query, unitOfWork, writer } from "@openknot-ts/flow";
import type {} from "@openknot-ts/flow/wire";
import type { Definition } from "@openknot-ts/wire";
import { composeModule, defineApplication, plug, runApplication } from "@openknot-ts/wire";
import assert from "node:assert/strict";
import { AsyncLocalStorage } from "node:async_hooks";
import { test } from "node:test";

interface RoleChanged {
  readonly roleId: string;
}

const Refused = error("Refused");
const notify = writer<(roleId: string) => Promise<void>>();

/** A store with transactions: what a Unit of Work writes is seen once it commits, and nothing of it otherwise. */
function memory() {
  const receipts = new Map<string, number>();
  const notified: string[] = [];
  const works = new AsyncLocalStorage<(() => void)[]>();
  const staged = () => {
    const work = works.getStore();
    assert.ok(work, "written in a transaction");
    return work;
  };
  const keyOf = ({ consumer, messageId }: Receipt) => `${consumer}:${messageId}`;
  const transaction = {
    async transaction<T>(run: () => Promise<T>): Promise<T> {
      const work: (() => void)[] = [];
      const value = await works.run(work, run);
      work.forEach((commit) => commit());
      return value;
    },
  };
  return {
    receipts,
    notified,
    plugs: [
      plug({ port: defaultUnitOfWork, bind: () => transaction }),
      plug({ port: notify, bind: () => async (roleId: string) => void staged().push(() => notified.push(roleId)) }),
      plug({
        port: inboxWriters,
        bind: () => ({
          async recordReceived(receipt) {
            const work = staged();
            if (receipts.has(keyOf(receipt))) {
              return false;
            }
            work.push(() => receipts.set(keyOf(receipt), Date.now()));
            return true;
          },
          async forgetReceived(before) {
            for (const [key, at] of receipts) {
              if (at < before) {
                receipts.delete(key);
              }
            }
          },
        }),
      }),
    ] as readonly Definition[],
    transaction,
  };
}

/** Starts the listeners on sources that only keep their invokers, and answers with one way to deliver to each. */
async function started(ports: readonly InputPortDefinition[], providers: readonly Definition[]) {
  const invokers = new Map<InputPortDefinition, InputInvoker<Listener<RoleChanged, {}, never>>>();
  const sources = ports.map((port) =>
    plug({
      port: port as Listener<RoleChanged, {}, never>,
      bind: ({ invoke }) => {
        invokers.set(port, invoke);
        return { release() {} };
      },
    }),
  );
  const app = await runApplication(
    defineApplication({
      inputs: [...ports],
      modules: [composeModule({ providers: [...providers, ...sources].map((source) => ({ source })) })],
    }),
    { stopOn: [] },
  );
  return {
    app,
    deliver: (port: InputPortDefinition, roleId: string, trigger: ListenerTrigger) =>
      invokers.get(port)!({ input: { roleId }, trigger }),
  };
}

const handler = command<RoleChanged>()({
  requirements: { notify },
  run: async ({ roleId }, ctx) => {
    await ctx.notify(roleId);
    return success();
  },
});

test("a message that comes again is handled once by each inbox", async () => {
  const { notified, receipts, plugs } = memory();
  const notifier = inbox({ name: "notifier", handler });
  const audit = inbox({ name: "audit", handler });
  const { app, deliver } = await started([notifier, audit], plugs);
  try {
    await deliver(notifier, "r1", { messageId: "m1", attempt: 1 });
    await deliver(notifier, "r1", { messageId: "m1", attempt: 2 });
    assert.deepEqual(notified, ["r1"]);

    await deliver(audit, "r1", { messageId: "m1" });
    assert.deepEqual(notified, ["r1", "r1"], "another inbox handles the same message");

    await deliver(notifier, "r1", { messageId: "m2" });
    assert.deepEqual(notified, ["r1", "r1", "r1"], "an equal message with an id of its own is another message");
    assert.deepEqual([...receipts.keys()], ["notifier:m1", "audit:m1", "notifier:m2"]);
  } finally {
    await app.stop();
  }
});

test("a message whose command fails is not recorded, and is handled when it comes again", async () => {
  const { notified, receipts, plugs } = memory();
  let refusals = 1;
  const refusing = command<RoleChanged>()({
    requirements: { notify },
    run: async ({ roleId }, ctx) => {
      await ctx.notify(roleId);
      return refusals-- > 0 ? failure(Refused()) : success();
    },
  });
  const notifier = inbox({ name: "notifier", handler: refusing });
  const { app, deliver } = await started([notifier], plugs);
  try {
    await assert.rejects(deliver(notifier, "r1", { messageId: "m1" }), Refused.is);
    assert.deepEqual([[...receipts.keys()], notified], [[], []]);

    await deliver(notifier, "r1", { messageId: "m1" });
    assert.deepEqual([[...receipts.keys()], notified], [["notifier:m1"], ["r1"]]);
  } finally {
    await app.stop();
  }
});

test("a delivery without a messageId fails and handles nothing", async () => {
  const { notified, plugs } = memory();
  const notifier = inbox({ name: "notifier", handler });
  const { app, deliver } = await started([notifier], plugs);
  try {
    // An empty id would make every message that carries it the same one.
    for (const trigger of [{}, { messageId: "" }]) {
      await assert.rejects(
        deliver(notifier, "r1", trigger),
        (failed) => InternalFlowError.is(failed) && /'notifier' requires the messageId/.test(String(failed.cause)),
      );
    }
    assert.deepEqual(notified, []);
  } finally {
    await app.stop();
  }
});

test("the command's input is made of the message and its delivery", async () => {
  const { plugs } = memory();
  const charged: unknown[] = [];
  const charge = command<{ readonly roleId: string; readonly idempotencyKey: string }>()({
    run: (input) => {
      charged.push(input);
      return success();
    },
  });
  const billing = inbox({
    name: "billing",
    handler: charge,
    input: ({ roleId }: RoleChanged, { messageId }) => ({ roleId, idempotencyKey: messageId }),
  });
  const { app, deliver } = await started([billing], plugs);
  try {
    await deliver(billing, "r1", { messageId: "m1" });
    assert.deepEqual(charged, [{ roleId: "r1", idempotencyKey: "m1" }]);
  } finally {
    await app.stop();
  }
});

test("the receipt joins the Unit of Work that the command declares", async () => {
  const { notified, receipts, plugs, transaction } = memory();
  const audited = unitOfWork();
  const own = command<RoleChanged>()({
    requirements: { notify },
    unitOfWork: audited,
    run: async ({ roleId }, ctx) => {
      await ctx.notify(roleId);
      return success();
    },
  });
  const notifier = inbox({ name: "notifier", handler: own });
  const { app, deliver } = await started([notifier], [...plugs, plug({ port: audited, bind: () => transaction })]);
  try {
    await deliver(notifier, "r1", { messageId: "m1" });
    assert.deepEqual([[...receipts.keys()], notified], [["notifier:m1"], ["r1"]]);
  } finally {
    await app.stop();
  }
});

test("forgotten receipts are handled again", async () => {
  const { notified, plugs } = memory();
  const notifier = inbox({ name: "notifier", handler });
  const { app, deliver } = await started([notifier], plugs);
  try {
    await deliver(notifier, "r1", { messageId: "m1" });
    await app.withScope((scope) => scope.resolve(forgetReceived)(Date.now() + 1));
    await deliver(notifier, "r1", { messageId: "m1" });
    assert.deepEqual(notified, ["r1", "r1"]);
  } finally {
    await app.stop();
  }
});

test("two inboxes of one name fail the startup", async () => {
  const { plugs } = memory();
  const ports = [inbox({ name: "notifier", handler }), inbox({ name: "notifier", handler })];
  await assert.rejects(started(ports, plugs), /'notifier' is declared more than once/);
});

test("an inbox needs a name and a command", () => {
  assert.throws(() => inbox({ name: " ", handler }), /requires a name/);
  const read = query<RoleChanged>()({ run: () => success() });
  // @ts-expect-error A query cannot record what it received.
  assert.throws(() => inbox({ name: "notifier", handler: read }), /must be a command/);
});
