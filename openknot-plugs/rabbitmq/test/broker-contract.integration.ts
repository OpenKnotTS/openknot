import { rabbitTopology } from "../src/index.ts";
import { observer } from "./broker.ts";
import { brokerProxy } from "./proxy.ts";
import { publisher } from "@openknot-ts/flow";
import type { BrokerTestDelivery, BrokerTestMessage } from "@openknot-ts/flow/testing";
import { brokerTests } from "@openknot-ts/flow/testing";
import { EventEmitter, on } from "node:events";

brokerTests("RabbitMQ", async (t) => {
  const { connection, queue, cleanup, env } = await observer(t);
  const proxy = await brokerProxy(t, env.RABBITMQ_URL);
  const exchange = `${queue}.contract`;
  await connection.queueDeclare({ queue, durable: true });
  cleanup(() => connection.exchangeDelete({ exchange }));
  cleanup(() => connection.queueDelete({ queue }));

  const { rabbitPublisher } = rabbitTopology({
    exchanges: [{ exchange, type: "topic" }],
    queues: [{ queue }],
    routes: [
      { exchange, routingKey: "taken" },
      { exchange, routingKey: "unbound" },
    ],
    queueBindings: [{ exchange, queue, routingKey: "taken" }],
  });
  const deliveries = new EventEmitter<{ delivery: [BrokerTestDelivery] }>();
  const arrived = on(deliveries, "delivery");
  const consumer = connection.createConsumer({ queue, queueOptions: { durable: true } }, ({ body, messageId }) => {
    deliveries.emit("delivery", { message: body, messageId });
  });
  cleanup(() => consumer.close());

  return {
    plug: rabbitPublisher({ exchange, routingKey: "taken" }, publisher<BrokerTestMessage>()),
    refused: rabbitPublisher({ exchange, routingKey: "unbound" }, publisher<BrokerTestMessage>()),
    env: { ...env, RABBITMQ_URL: proxy.url },
    receive: async () => ((await arrived.next()).value as [BrokerTestDelivery])[0],
    cut: () => proxy.outage(),
    restore: () => proxy.restore(),
  };
});
