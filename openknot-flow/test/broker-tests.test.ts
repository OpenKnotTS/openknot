import { publisher } from "../src/index.ts";
import type { BrokerTestDelivery, BrokerTestMessage } from "../src/testing.ts";
import { brokerTests } from "../src/testing.ts";
import type {} from "../src/wire.ts";
import type { ConnectionWatch } from "@openknot-ts/wire";
import { plug } from "@openknot-ts/wire";
import { EventEmitter, on } from "node:events";

/** The least a broker does to keep its promises: the shared tests must accept it. */
brokerTests("a broker in memory", async () => {
  const deliveries = new EventEmitter<{ delivery: [BrokerTestDelivery] }>();
  const arrived = on(deliveries, "delivery");
  const watchers = new Set<Parameters<ConnectionWatch["watch"]>[0]>();
  let up = true;
  const connection: ConnectionWatch = {
    watch(handlers) {
      watchers.add(handlers);
      return () => void watchers.delete(handlers);
    },
  };
  const over = (takes: boolean) =>
    plug({
      port: publisher<BrokerTestMessage>(),
      bind: () => ({
        connection,
        async send(message, { messageId }) {
          if (!up || !takes) {
            throw new Error(up ? "refused" : "not connected");
          }
          deliveries.emit("delivery", { message, messageId });
        },
      }),
    });
  return {
    plug: over(true),
    refused: over(false),
    receive: async () => ((await arrived.next()).value as [BrokerTestDelivery])[0],
    cut() {
      up = false;
      watchers.forEach((each) => each.lost());
    },
    restore() {
      up = true;
      watchers.forEach((each) => each.restored());
    },
  };
});
