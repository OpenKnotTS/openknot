import type { Requirements } from "../definitions.ts";
import { isPublisher } from "../publisher.ts";
import { isSubscription } from "../subscription.ts";
import { isModelWriter, isWriter, modelWriterMethods } from "../writer.ts";
import type { ModelReference, ModelWriter } from "../writer.ts";
import type { ExecutionEnvironment } from "./execution-runtime.ts";
import type { Publishing, PublishingPort } from "./publication.ts";
import { consumerPublication } from "./publication.ts";
import { plugFailure } from "./safety.ts";
import type { UnitOfWorkExecutor } from "./uow-runtime.ts";
import type { Call } from "./write-recording.ts";
import { invariants, wrapCalls } from "./write-recording.ts";
import { InternalBehaviorError, isOperation, isReader } from "@openknot-ts/behavior";
import { isOptionalDependency } from "@openknot-ts/wire";
import { mapFailure } from "@openknot-ts/wire/internal/synchronous";

type Model = ModelWriter<ModelReference>;
type Boundary = (value: unknown, environment: ExecutionEnvironment) => unknown;
type PortCall = { readonly key: string; readonly bind: Boundary };

/** A cancelled execution starts no more work; a settling Unit of Work is never interrupted. */
function checkpoint(uow: UnitOfWorkExecutor): AbortSignal | undefined {
  const signal = uow.executionSignal;
  signal?.throwIfAborted();
  return signal;
}

/** Failures, including thenable rejections, belong to the plug; a foreign Flow error becomes internal. */
function mapped(call: Call, uow: UnitOfWorkExecutor, operation: boolean): Call {
  return (...args: never[]) => {
    const signal = checkpoint(uow);
    // An operation belongs to this execution, so its own InternalBehaviorError passes through.
    const failed = (error: unknown) =>
      operation && signal?.aborted !== true && InternalBehaviorError.is(error) ? error : plugFailure(error, signal);
    return mapFailure(() => call(...args), failed);
  };
}

/** Writes classify failures and cancellation in the execution that called them; the cancellation checkpoint comes first. */
function written(
  call: Call,
  reference: object,
  uow: UnitOfWorkExecutor,
  check?: (args: readonly unknown[]) => void,
): Call {
  return (...args: never[]) => {
    checkpoint(uow);
    check?.(args);
    return uow.write(() => call(...args), args, reference);
  };
}

/** Each policy declares its boundary once, independently of the consumer or binding. */
const policies = {
  reader: (): Boundary => (value, environment) =>
    wrapCalls(value, undefined, (call) => mapped(call, environment.uow, false)),
  operation: (): Boundary => (value, environment) =>
    wrapCalls(value, undefined, (call) => mapped(call, environment.uow, true)),
  writer:
    (reference: object): Boundary =>
    (value, environment) =>
      wrapCalls(value, undefined, (call) => written(call, reference, environment.uow)),
  model:
    (reference: Model): Boundary =>
    (value, environment) =>
      wrapCalls(value, modelWriterMethods, (call, name) =>
        written(call, reference, environment.uow, invariants(reference, name)),
      ),
  // A publication stages in a Unit of Work; otherwise it inherits the execution's signal and trace.
  publication:
    (reference: PublishingPort): Boundary =>
    (value, environment) =>
      consumerPublication(value as Publishing, environment, reference),
};

/** A port is an execution boundary whatever consumes it and however it is bound. */
export function portKeys(requirements: Requirements): readonly PortCall[] {
  return Object.freeze(
    Object.entries(requirements).flatMap(([key, required]): PortCall[] => {
      const reference = isOptionalDependency(required) ? required.reference : required;
      const bind =
        isPublisher(reference) || isSubscription(reference)
          ? policies.publication(reference)
          : isModelWriter(reference)
            ? policies.model(reference)
            : isWriter(reference)
              ? policies.writer(reference)
              : isOperation(reference)
                ? policies.operation()
                : isReader(reference)
                  ? policies.reader()
                  : undefined;
      return bind === undefined ? [] : [{ key, bind }];
    }),
  );
}

/** An absent optional port stays absent. */
export function addCheckpoints(
  values: Record<string, unknown>,
  ports: readonly PortCall[],
  environment: ExecutionEnvironment,
): void {
  for (const { key, bind } of ports) {
    const value = values[key];
    if (value !== undefined) {
      values[key] = bind(value, environment);
    }
  }
}
