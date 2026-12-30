import type { PropagationCarrier, TraceCorrelation, TraceSpan, Tracing } from "@openknot-ts/tracing";
import { trace } from "@openknot-ts/tracing/wire";
import { unit } from "@openknot-ts/wire";
import { AsyncLocalStorage } from "node:async_hooks";
import { randomBytes } from "node:crypto";

interface ActiveSpan {
  readonly ids: TraceCorrelation;
  /** W3C trace flags: a trace that began elsewhere keeps the sampling decision made there. */
  readonly flags: string;
}

/** W3C Trace Context `version-traceId-parentId-flags`; IDs of zeros are invalid. */
const traceparent = /^(?!ff)[\da-f]{2}-(?!0{32})([\da-f]{32})-(?!0{16})([\da-f]{16})-([\da-f]{2})(?:-|$)/;

function remote(carrier: PropagationCarrier | undefined): ActiveSpan | undefined {
  const [, traceId, spanId, flags] = traceparent.exec(carrier?.traceparent ?? "") ?? [];
  return traceId === undefined || spanId === undefined || flags === undefined
    ? undefined
    : { ids: { traceId, spanId }, flags };
}

/**
 * Gives every execution a `traceId` and each of its steps a `spanId`, which `logger` adds to its records. The trace
 * continues the one a request or message carries in `traceparent`, and publications carry it on. Nothing is recorded
 * or exported.
 */
export const logTrace = unit({
  provides: trace,
  factory: (): Tracing => {
    const spans = new AsyncLocalStorage<ActiveSpan | undefined>();

    return Object.freeze({
      propagationFields: Object.freeze(["traceparent"]),
      run<T>({ propagation, root }: TraceSpan, work: () => Promise<T>): Promise<T> {
        const parent = remote(propagation) ?? (root === true ? undefined : spans.getStore());
        const ids = Object.freeze({
          traceId: parent?.ids.traceId ?? randomBytes(16).toString("hex"),
          spanId: randomBytes(8).toString("hex"),
        });
        return spans.run({ ids, flags: parent?.flags ?? "00" }, work);
      },
      correlation: () => spans.getStore()?.ids,
      capture(): PropagationCarrier | undefined {
        const active = spans.getStore();
        return active === undefined
          ? undefined
          : Object.freeze({ traceparent: `00-${active.ids.traceId}-${active.ids.spanId}-${active.flags}` });
      },
      bind<T>(work: () => Promise<T>): () => Promise<T> {
        const active = spans.getStore();
        return () => spans.run(active, work);
      },
    });
  },
});
