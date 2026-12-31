import { broker, route } from "./broker.ts";
import { error } from "@openknot-ts/behavior";
import type { Broadcast, DeliveryOptions, Guards, Topic } from "@openknot-ts/flow";
import { inMemoryTopic } from "@openknot-ts/knot-pubsub";
import type { Plug } from "@openknot-ts/wire";
import { plug, resource } from "@openknot-ts/wire";

export const SubscriptionLostError = error("SubscriptionLostError", () => ({
  message: "The other instances had taken this one for dead, so messages published meanwhile were missed",
}));
export type SubscriptionLostError = ReturnType<typeof SubscriptionLostError>;

interface DeliverySettings {
  /** Maximum queued messages per subscription. Defaults to 64. */
  readonly capacity?: number;
}

export interface TopicPlugOptions<Key> extends DeliverySettings {
  /** The key's channel between the instances: equal channels share a route. */
  readonly channel: (key: Key) => string;
}

export interface BroadcastPlugOptions extends DeliverySettings {
  readonly channel: string;
}

function channelDelivery<Key, Message>({ channel, capacity }: TopicPlugOptions<Key>) {
  return resource({
    requirements: { broker },
    async initialize({ broker }) {
      const local = await inMemoryTopic<Key, Message>({
        events: broker.events,
        event: (key) => route(channel(key)),
        ...(capacity === undefined ? {} : { capacity }),
      });
      const stop = broker.onMissed(() => local.value.interrupt(SubscriptionLostError()));
      return {
        value: Object.freeze({
          publish(key: Key, message: Message, { signal }: DeliveryOptions = {}): void {
            signal?.throwIfAborted();
            broker.publish(channel(key), message);
          },
          subscribe: local.value.subscribe,
        }),
        release(options) {
          stop();
          return local.release(options);
        },
      };
    },
  });
}

type Delivery = ReturnType<typeof channelDelivery<unknown, unknown>>;

export type SubscriptionPlug<P extends object> = Plug<P, { readonly delivery: Delivery }>;

/** Delivers a topic's messages to the subscribers of their key on every instance. */
export function topicPlug<Key, Message, G extends Guards>(
  options: TopicPlugOptions<NoInfer<Key>>,
  port: Topic<Key, Message, G>,
): SubscriptionPlug<Topic<Key, Message, G>>;

export function topicPlug(options: TopicPlugOptions<unknown>, port: Topic<unknown, unknown>) {
  const delivery = channelDelivery<unknown, unknown>(options);
  return plug({ port, requirements: { delivery }, bind: ({ delivery }) => delivery });
}

/** Delivers a broadcast's messages to its subscribers on every instance. */
export function broadcastPlug<Message, G extends Guards>(
  options: BroadcastPlugOptions,
  port: Broadcast<Message, G>,
): SubscriptionPlug<Broadcast<Message, G>>;

export function broadcastPlug(options: BroadcastPlugOptions, port: Broadcast<unknown>) {
  const { channel, ...settings } = options;
  const delivery = channelDelivery<void, unknown>({ ...settings, channel: () => channel });
  return plug({
    port,
    requirements: { delivery },
    bind: ({ delivery }) => ({
      publish: (message: unknown, execution?: DeliveryOptions) => delivery.publish(undefined, message, execution),
      subscribe: (execution?: DeliveryOptions) => delivery.subscribe(undefined, execution),
    }),
  });
}
