import { UnitOfWorkError } from "../errors.ts";
import type { TraceOptions } from "../execution.ts";
import type { PublisherDefinition } from "../publisher.ts";
import type { SubscriptionDefinition } from "../subscription.ts";
import type { CommitContext } from "../unit-of-work.ts";
import { executionLifetime } from "./cancellation.ts";
import { observeExecution } from "./execution-logs.ts";
import type { ExecutionEnvironment } from "./execution-runtime.ts";
import { plugFailure } from "./safety.ts";
import { isTransactional } from "./transactional.ts";
import type { UnitOfWorkExecutor } from "./uow-runtime.ts";
import type { PropagationCarrier } from "@openknot-ts/tracing";
import { bindTrace, capturePropagation } from "@openknot-ts/tracing";

/** A unit can pass a Flow publication on under another port. */
const Publication = Symbol("publication");

interface PublicationContext {
  readonly signal?: AbortSignal | undefined;
  readonly propagation?: PropagationCarrier | undefined;
}

export type PublishingPort = PublisherDefinition | SubscriptionDefinition;

export type Publishing = { readonly publish: (...args: never[]) => Promise<void> };

export function optionsIndex(port: PublishingPort): number {
  return port.kind === "topic" ? 2 : 1;
}

/** Both publication boundaries admit a call before invoking its target. */
function admit(args: unknown[], index: number, uow: UnitOfWorkExecutor): void {
  (args[index] as TraceOptions | undefined)?.signal?.throwIfAborted();
  uow.executionSignal?.throwIfAborted();
}

/** One immutable resolved port: publish stages, publishNow explicitly sends immediately. */
function publication<T extends Publishing>(
  source: T,
  uow: UnitOfWorkExecutor,
  reference: PublishingPort,
  fallback?: () => PublicationContext,
): T {
  if (Publication in source) {
    return source;
  }
  const index = optionsIndex(reference);
  const messageIndex = index - 1;
  const transactional = isTransactional(source);

  async function publish(args: unknown[], immediate: boolean): Promise<void> {
    const input = (args[index] ?? {}) as TraceOptions;
    const supplied: TraceOptions = {
      ...input,
      ...(input.propagation === undefined ? {} : { propagation: Object.freeze({ ...input.propagation }) }),
      ...(input.traceAttributes === undefined ? {} : { traceAttributes: Object.freeze({ ...input.traceAttributes }) }),
    };
    admit(args, index, uow);

    const signal = uow.executionSignal;

    const factory =
      typeof args[messageIndex] === "function"
        ? (args[messageIndex] as (context: CommitContext) => unknown)
        : undefined;

    if (factory !== undefined && (immediate || uow.commitContext === undefined)) {
      throw UnitOfWorkError("Publication factories require an active Unit of Work and publish()");
    }

    const inherited = fallback?.();

    const options = publicationOptions(
      supplied,
      uow.defers(immediate),
      signal ?? inherited?.signal,
      uow.propagation ?? inherited?.propagation,
    );

    const forwarded = [...args];
    const originating = uow.commitContext;

    const send = bindTrace(uow.tracing, async () => {
      if (factory !== undefined) {
        const message = await factory(originating!);

        if (message === undefined) {
          return;
        }

        forwarded[messageIndex] = message;
      }

      // What the send records follows the execution that sends it. A send with none, as a publication outside any
      // execution, follows the signal it would inherit, under a lifetime of its own, so that its plug's failure and
      // its record share one key.
      const ambient = uow.executionSignal;
      const own = ambient === undefined ? executionLifetime(options.signal) : undefined;
      const key = ambient ?? own?.signal;

      try {
        await observeExecution(
          uow.tracing,
          uow.logs,
          { kind: "publish", reference, propagation: supplied.propagation, attributes: supplied.traceAttributes },
          async () => {
            const propagation = capturePropagation(uow.tracing) ?? options.propagation;
            forwarded[index] = Object.freeze({
              ...options,
              ...(uow.tracing === undefined ? {} : { tracing: uow.tracing }),
              ...(propagation === undefined ? {} : { propagation }),
            });
            try {
              await source.publish(...(forwarded as never[]));
            } catch (error) {
              throw plugFailure(error, key);
            }
          },
          key,
        );
      } finally {
        own?.end();
      }
    });

    await uow.publish(send, immediate, transactional);
  }

  return Object.freeze({
    ...source,
    [Publication]: true,
    publish: (...args: unknown[]) => publish(args, false),
    publishNow: (...args: unknown[]) => publish(args, true),
  }) as T;
}

/** The publication boundary a plug provides. */
export function plugPublication<T extends Publishing>(
  source: T,
  uow: UnitOfWorkExecutor,
  reference: PublishingPort,
  fallback?: () => PublicationContext,
): T {
  return publication(source, uow, reference, fallback);
}

/** A consumer wraps an unmanaged publication with its execution context. */
export function consumerPublication<T extends Publishing>(
  source: T,
  environment: ExecutionEnvironment,
  reference: PublishingPort,
): T {
  return publication(source, environment.uow, reference, () => ({
    signal: environment.signal,
    propagation: environment.propagation,
  }));
}

function publicationOptions(
  { signal: supplied, ...options }: TraceOptions,
  deferred: boolean,
  signal: AbortSignal | undefined,
  propagation: PropagationCarrier | undefined,
): TraceOptions {
  const cancellation = deferred ? undefined : (supplied ?? signal);

  return Object.freeze({
    ...options,
    ...(options.propagation !== undefined || propagation === undefined ? {} : { propagation }),
    ...(cancellation === undefined ? {} : { signal: cancellation }),
  });
}
