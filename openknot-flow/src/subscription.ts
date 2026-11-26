import type { Broadcast, BroadcastImplementation } from "./broadcast.ts";
import type { ExecutionOptions } from "./execution.ts";
import type { GuardOptions, Guards } from "./guard.ts";
import { guardedReferences, snapshotGuardOptions } from "./guard.ts";
import { integration } from "./internal/integration.ts";
import type { PublishOptions } from "./publisher.ts";
import type { Topic, TopicImplementation } from "./topic.ts";
import { holdsMethods, portFamily } from "@openknot-ts/behavior/internal/bindable";
import type { BindPort } from "@openknot-ts/wire/internal/marker";
import { InputMarker } from "@openknot-ts/wire/internal/marker";
import type { NoRequirements } from "@openknot-ts/wire/internal/requirements";

export const SubscriptionMarker = Symbol.for("@openknot-ts/flow/subscription");
export const SubscriptionBindingMarker = Symbol.for("@openknot-ts/flow/subscription-binding");

export interface SubscriptionDefinition {
  readonly [SubscriptionMarker]: true;
  readonly [InputMarker]: true;
  readonly kind: "topic" | "broadcast";
  readonly guards: Guards;
  readonly requirements: NoRequirements;
}

export type SubscriptionImplementation<P> =
  P extends Topic<infer K, infer M, infer _G>
    ? TopicImplementation<K, M>
    : P extends Broadcast<infer M, infer _G>
      ? BroadcastImplementation<M>
      : NativeSubscription;

export interface SubscriptionBinding<P extends SubscriptionDefinition = SubscriptionDefinition> {
  readonly [SubscriptionBindingMarker]: true;
  readonly port: P;
  readonly implementation: SubscriptionImplementation<P>;
}

export interface DeliveryOptions extends PublishOptions {}

/**
 * What a native subscription receives: its signal aborts when the caller cancels or the application begins stopping,
 * so an implementation ends the stream on it and no open stream holds shutdown.
 */
export interface SubscriptionOptions extends ExecutionOptions {
  readonly signal: AbortSignal;
}

/** Erased only inside integration; implementations retain their public signatures. */
export interface NativeSubscription {
  readonly publish: (...args: never[]) => void | PromiseLike<void>;
  readonly subscribe: (...args: never[]) => AsyncIterable<unknown> | PromiseLike<AsyncIterable<unknown>>;
}

export interface SubscriptionContract extends SubscriptionDefinition {
  [BindPort](implementation: NativeSubscription): SubscriptionBinding;
}

/** A subscription binds a native pair, which it keeps bound to the object that implements it. */
const subscriptions = portFamily<SubscriptionDefinition, SubscriptionBinding>({
  integration,
  marker: SubscriptionMarker,
  bindingMarker: SubscriptionBindingMarker,
  key: "port",
  rule: {
    marked: false,
    read: (implementation) => {
      if (typeof implementation !== "object" || implementation === null) {
        return undefined;
      }
      const { subscribe, publish } = implementation as Partial<NativeSubscription>;
      if (typeof subscribe !== "function" || typeof publish !== "function") {
        return undefined;
      }
      return Object.freeze({ subscribe: subscribe.bind(implementation), publish: publish.bind(implementation) });
    },
    after: (binding) => holdsMethods(binding, ["subscribe", "publish"]),
    message: (kind) => `A ${kind}'s implementation requires subscribe and publish functions`,
  },
});

export function subscriptionDefinition(
  kind: SubscriptionDefinition["kind"],
  options: GuardOptions<Guards | undefined>,
): SubscriptionContract {
  const { guards } = snapshotGuardOptions(options);
  const requirements = Object.freeze({});
  return subscriptions.create<SubscriptionContract>({
    kind,
    fields: { [InputMarker]: true, guards, requirements },
    references: guardedReferences({ guards, requirements }),
  });
}

export const isSubscription = subscriptions.isDefinition;

export const isSubscriptionBinding = subscriptions.isBinding;
