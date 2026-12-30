import type { TraceOptions } from "./execution.ts";
import { integration } from "./internal/integration.ts";
import { isTransactional, markTransactional } from "./internal/transactional.ts";
import type { CommitContext } from "./unit-of-work.ts";
import type { ImplementationBinding } from "@openknot-ts/behavior/internal/bindable";
import { callable, hasMethods, portFamily } from "@openknot-ts/behavior/internal/bindable";
import type { Tracing } from "@openknot-ts/tracing";
import type { ConnectionWatch } from "@openknot-ts/wire";
import type { BindPort } from "@openknot-ts/wire/internal/marker";

export const PublisherMarker = Symbol.for("@openknot-ts/flow/publisher");
export const PublisherBindingMarker = Symbol.for("@openknot-ts/flow/publisher-binding");

export interface PublishOptions extends TraceOptions {
  /** Flow supplies its container's optional integration at delivery; native bindings consume it. */
  readonly tracing?: Tracing | undefined;
  /** A stable identity for the message, which native bindings forward so consumers can recognise a redelivery. */
  readonly messageId?: string | undefined;
}

export type Publish<Message> = (message: Message, options: PublishOptions) => void | PromiseLike<void>;

export interface BrokerSendOptions extends PublishOptions {
  /** The caller's id, such as the outbox's record id, or else a new one; consumers receive it with the message. */
  readonly messageId: string;
}

/**
 * What a plug's bind() returns for a publisher over a message broker, in place of a function. Whoever sends through it
 * may forget a message once `send` resolved, as the outbox does.
 */
export interface Broker<Message> {
  /** Resolves once the broker has taken the message. Rejects when it has not, or when nobody can tell. */
  send(message: Message, options: BrokerSendOptions): Promise<void>;
  /** The connection the messages are sent on; undefined for a broker without a lasting one, as over HTTP. */
  readonly connection: ConnectionWatch | undefined;
}

export interface PublisherDefinition {
  readonly [PublisherMarker]: true;
  readonly kind: "publisher";
}

export interface Publisher<Message> extends PublisherDefinition {
  [BindPort](implementation: Publish<Message> | Broker<Message>): PublisherBinding<Message>;
}

export interface PublisherBinding<Message = never> extends ImplementationBinding<Publish<Message>> {
  readonly [PublisherBindingMarker]: true;
  readonly publisher: Publisher<Message>;
}

export type PublicationFactory<Message> = (
  context: CommitContext,
) => Message | undefined | PromiseLike<Message | undefined>;

export interface ResolvedPublisher<Message> {
  publish(message: Message | PublicationFactory<Message>, options?: PublishOptions): Promise<void>;
  publishNow(message: Message, options?: PublishOptions): Promise<void>;
}

export function isBroker(value: unknown): value is Broker<never> {
  return (
    hasMethods(value, ["send"]) &&
    "connection" in value &&
    (value.connection === undefined || hasMethods(value.connection, ["watch"]))
  );
}

/** A broker's send as a publisher's function: every message has an id. */
function sending(broker: Broker<never>): Publish<never> {
  return (message, options) =>
    broker.send(message, Object.freeze({ ...options, messageId: options.messageId ?? crypto.randomUUID() }));
}

const publishers = portFamily<PublisherDefinition, PublisherBinding>({
  integration,
  marker: PublisherMarker,
  bindingMarker: PublisherBindingMarker,
  key: "publisher",
  rule: {
    ...callable,
    read: (implementation) => (isBroker(implementation) ? sending(implementation) : callable.read(implementation)),
    message: (kind) => `A ${kind}'s implementation must be a function, or a broker with send() and its connection.`,
  },
});

/** Output messaging contract. Broker identity and delivery policies belong to its plug. */
export function publisher<Message>(): Publisher<Message> {
  return publishers.create<Publisher<Message>>({ kind: "publisher" });
}

export const isPublisher = publishers.isDefinition;

export const isPublisherBinding = publishers.isBinding;

/** Native binding view. UoW staging and factories are added by the execution integration. */
export function resolvePublisher<Message>(binding: PublisherBinding<Message>): {
  readonly publish: (message: Message, options?: PublishOptions) => Promise<void>;
} {
  const resolved = Object.freeze({
    async publish(message: Message, options: PublishOptions = {}): Promise<void> {
      options.signal?.throwIfAborted();
      await binding.implementation(message, options);
    },
  });
  if (isTransactional(binding.implementation)) {
    markTransactional(resolved);
  }
  return resolved;
}
