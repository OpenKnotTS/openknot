import type { Broadcast } from "./broadcast.ts";
import type { Publisher, PublisherBinding, PublisherDefinition } from "./publisher.ts";
import { isPublisher, isPublisherBinding, resolvePublisher } from "./publisher.ts";
import type { SubscriptionBinding, SubscriptionDefinition } from "./subscription.ts";
import { isSubscription, isSubscriptionBinding } from "./subscription.ts";
import type { Topic } from "./topic.ts";
import type { UnitOfWorkDefinition, UnitOfWorkBinding } from "./unit-of-work.ts";
import { isUnitOfWork, isUnitOfWorkBinding } from "./unit-of-work.ts";
import type {
  ModelReference,
  ModelWriter,
  ModelWriterBinding,
  Writer,
  WriterBinding,
  WriterDefinition,
  WriterFunction,
  WriterComposition,
} from "./writer.ts";
import { isWriter, isWriterBinding, isWriterComposition } from "./writer.ts";
import type { Reader, ReaderBinding, ReaderDefinition, ReaderFunction, ReaderComposition } from "@openknot-ts/behavior";
import { isReader, isReaderBinding, isReaderComposition } from "@openknot-ts/behavior";
import type { BindPort } from "@openknot-ts/wire/internal/marker";

export type OutputMember =
  | ReaderDefinition
  | WriterDefinition
  | PublisherDefinition
  | SubscriptionDefinition
  | UnitOfWorkDefinition;

export type OutputPort = OutputMember | ReaderComposition | WriterComposition;

type OutputComposition = ReaderComposition | WriterComposition;

export type OutputMembers<P> = P extends OutputComposition ? P["members"][keyof P["members"]] : P;

/** What a port binds: the implementation an output plug's bind() returns for it. */
export type OutputImplementation<P> = P extends { readonly [BindPort]: (implementation: infer I) => unknown }
  ? I
  : never;

/** One implementation, or one per member of a composition, with the members' names. */
export type OutputImplementations<P> = P extends OutputComposition
  ? { readonly [K in keyof P["members"]]: OutputImplementation<P["members"][K]> }
  : OutputImplementation<P>;

export type OutputBinding<P> =
  P extends Reader<infer F extends ReaderFunction>
    ? ReaderBinding<F>
    : P extends ModelWriter<infer M>
      ? ModelWriterBinding<M>
      : P extends Writer<infer F extends WriterFunction>
        ? WriterBinding<F>
        : P extends Publisher<infer Message>
          ? PublisherBinding<Message>
          : P extends UnitOfWorkDefinition
            ? UnitOfWorkBinding
            : P extends Topic<infer _K, infer _M, infer _G> | Broadcast<infer _N, infer _H>
              ? SubscriptionBinding<P>
              : never;

export type OutputBindings<P> = P extends OutputComposition
  ? { readonly [K in keyof P["members"]]: OutputBinding<P["members"][K]> }
  : OutputBinding<P>;

export type ImplementationOutputBinding =
  | ReaderBinding
  | WriterBinding
  | ModelWriterBinding<ModelReference>
  | PublisherBinding;

export type RuntimeOutputBinding = ImplementationOutputBinding | SubscriptionBinding | UnitOfWorkBinding;

/**
 * What a kind of output port is, whatever adapts it: its definitions, its bindings and what a binding refers to, and the
 * compositions that name its members. The adapters in `internal/wire` extend it with how they adapt it.
 */
export interface OutputKind<Member extends OutputMember = OutputMember, Binding extends object = RuntimeOutputBinding> {
  isDefinition(value: unknown): value is Member;
  isBinding(value: unknown): value is Binding;
  reference(binding: Binding): Member;
  isComposition?(value: unknown): value is OutputComposition;
}

const kind = <Member extends OutputMember, Binding extends object>(declared: OutputKind<Member, Binding>) => declared;

export const outputKinds = {
  unitOfWork: kind({ isDefinition: isUnitOfWork, isBinding: isUnitOfWorkBinding, reference: (b) => b.unitOfWork }),
  subscription: kind({ isDefinition: isSubscription, isBinding: isSubscriptionBinding, reference: (b) => b.port }),
  reader: kind({
    isDefinition: isReader,
    isBinding: isReaderBinding,
    reference: (b) => b.reader,
    isComposition: isReaderComposition,
  }),
  writer: kind({
    isDefinition: isWriter,
    isBinding: isWriterBinding,
    reference: (b) => b.writer,
    isComposition: isWriterComposition,
  }),
  publisher: kind({ isDefinition: isPublisher, isBinding: isPublisherBinding, reference: (b) => b.publisher }),
};

/** In the order a binding is told apart: one that is no other's is read as a publisher's. */
const kinds: readonly OutputKind[] = Object.values(outputKinds);

export function isOutputPort(value: unknown): value is OutputPort {
  return kinds.some((kind) => kind.isDefinition(value) || kind.isComposition?.(value) === true);
}

const isMember = (port: OutputPort): port is OutputMember => kinds.some((kind) => kind.isDefinition(port));

/** The members a composition names, or nothing for a port that is none. */
export function compositionMembers(port: OutputPort): Readonly<Record<string, OutputMember>> | undefined {
  return isMember(port) ? undefined : port.members;
}

export function normalizeOutputPorts(port: OutputPort): readonly OutputMember[] {
  return isMember(port) ? [port] : Object.values(port.members);
}

export function bindingReference(binding: RuntimeOutputBinding): OutputMember {
  return (kinds.find((kind) => kind.isBinding(binding)) ?? outputKinds.publisher).reference(binding);
}

export function resolveOutputBinding(binding: ImplementationOutputBinding): unknown {
  return isPublisherBinding(binding) ? resolvePublisher(binding) : binding.implementation;
}
