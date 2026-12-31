import "@openknot-ts/flow/wire";
import { bindQueueListener, bindQueuePublisher } from "./queue.ts";
import type { InputResult, Listener, Publisher, Requirements } from "@openknot-ts/flow";

export { brokerConfig } from "./config.ts";
export { brokerStore } from "./store.ts";
export type { BrokerInstance, BrokerMember, BrokerStore } from "./store.ts";
export { broadcastPlug, SubscriptionLostError, topicPlug } from "./subscription.ts";
export type { BroadcastPlugOptions, TopicPlugOptions } from "./subscription.ts";

/** The queues of each topic: every queue receives every event of its topic. */
export type BrokerTopics = Readonly<Record<string, readonly string[]>>;

/**
 * Declares which queues each topic has. Its bindings accept only the declared names: a publisher stores an event in
 * every queue of its topic, and one instance runs each queue's listener for it.
 */
export function brokerQueues<const T extends BrokerTopics>(topics: T) {
  const declared = new Map(Object.entries(topics).map(([topic, queues]) => [topic, Object.freeze([...queues])]));
  const names = new Set([...declared.values()].flat());
  for (const [topic, queues] of declared) {
    if (queues.length === 0 || queues.some((queue) => typeof queue !== "string" || queue.length === 0)) {
      throw new TypeError(`Broker topic '${topic}' requires at least one queue name.`);
    }
    if (new Set(queues).size !== queues.length) {
      throw new TypeError(`Broker topic '${topic}' names a queue more than once.`);
    }
  }

  return Object.freeze({
    /**
     * Without a `key`, each queue runs the topic's events one after the other. With one, events of the same key keep
     * their order and those of different keys run beside each other.
     */
    queuePublisher<Message>(
      { topic, key }: { readonly topic: keyof T & string; readonly key?: (message: NoInfer<Message>) => string },
      port: Publisher<Message>,
    ) {
      const queues = declared.get(topic);
      if (queues === undefined) {
        throw new TypeError(`Broker topic '${topic}' is not declared.`);
      }
      return bindQueuePublisher(topic, queues, key, port);
    },
    queueListener<I, R extends Requirements, O extends InputResult>(
      { queue }: { readonly queue: T[keyof T][number] },
      port: Listener<I, R, O>,
    ) {
      if (!names.has(queue)) {
        throw new TypeError(`Broker queue '${queue}' is not declared.`);
      }
      return bindQueueListener(queue, port);
    },
  });
}
