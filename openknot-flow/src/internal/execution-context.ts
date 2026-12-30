import type { HookExecutionContext } from "../hook.ts";
import type { ExecutionFrame } from "./execution-runtime.ts";
import type { PropagationCarrier } from "@openknot-ts/tracing";
import { AsyncLocalStorage } from "node:async_hooks";

export interface ExecutionState extends HookExecutionContext {
  readonly propagation?: PropagationCarrier | undefined;
}

/**
 * Everything an execution reads from async context, as one immutable value: its scope's frame, the Unit of Work it
 * runs in and its own signal, actor and propagation. Changing any of them enters one new context.
 */
interface Context<Work extends { readonly context: ExecutionState }, Write extends object> {
  readonly frame?: ExecutionFrame | undefined;
  readonly work?: Work | undefined;
  readonly execution?: ExecutionState | undefined;
  /** The Unit of Work whose own work after its transaction the code runs in, as its hooks and effects do. */
  readonly settles?: Work | undefined;
  /** The write the code runs directly inside; an execution or a Unit of Work it starts runs inside none. */
  readonly write?: Write | undefined;
}

/**
 * One application's async carrier. Every native input starts an isolated execution. The Unit of Work it carries is
 * opaque to it, except for the execution state its work started under.
 */
export function createExecutionContext<
  Work extends { readonly context: ExecutionState },
  Write extends object = object,
>() {
  const contexts = new AsyncLocalStorage<Context<Work, Write>>();
  const work = (): Work | undefined => contexts.getStore()?.work;
  const execution = (): ExecutionState | undefined => contexts.getStore()?.execution;

  return {
    work,
    execution,
    snapshot: () => contexts.getStore(),
    /** The frame of the scope the current work runs in. */
    frame(): ExecutionFrame | undefined {
      return contexts.getStore()?.frame;
    },
    /**
     * Enters a scope's frame, as its root execution when the scope's signal is that execution's own. Every native
     * input starts an isolated execution, outside any Unit of Work.
     */
    enter<T>(frame: ExecutionFrame, state: ExecutionState | undefined, run: () => T): T {
      return contexts.run({ frame, work: undefined, execution: state }, run);
    },
    /** Runs work as an execution of the given frame, by default the current one. */
    withExecution<T>(state: ExecutionState, run: () => T, entered?: ExecutionFrame): T {
      const context = contexts.getStore();
      const frame = entered ?? context?.frame;
      const running = context?.execution;
      // Nested work that keeps its caller's frame, signal, actor and propagation needs no context of its own, unless
      // it runs inside a write, which it must not be joined to.
      if (
        running !== undefined &&
        context!.write === undefined &&
        context!.frame === frame &&
        running.signal === state.signal &&
        running.actor === state.actor &&
        running.propagation === state.propagation
      ) {
        return run();
      }
      return contexts.run({ ...context, frame, execution: state, write: undefined }, run);
    },
    /** Runs a Unit of Work's work with everything else the caller reads from context. */
    withWork<T>(current: Work, run: () => T): T {
      return contexts.run({ ...contexts.getStore(), work: current, write: undefined }, run);
    },
    /** Runs a Unit of Work's own work after its transaction, as another execution of the same frame. */
    withSettling<T>(state: ExecutionState, run: () => T): T {
      const context = contexts.getStore();
      return contexts.run({ ...context, execution: state, settles: context?.work }, run);
    },
    /** Runs a write's own code, which only the writes directly inside it can see it from. */
    withWrite<T>(current: Write, run: () => T, snapshot = contexts.getStore()): T {
      return contexts.run(
        {
          frame: snapshot?.frame,
          work: snapshot?.work,
          execution: snapshot?.execution,
          settles: snapshot?.settles,
          write: current,
        },
        run,
      );
    },
    propagation(): PropagationCarrier | undefined {
      return work()?.context.propagation ?? execution()?.propagation;
    },
    /**
     * The current execution's signal, which its port calls, publications and the executions it starts follow. Work
     * after a transaction ended runs under a signal that only the Unit of Work's completion ends.
     */
    executionSignal(): AbortSignal | undefined {
      return contexts.getStore()?.execution?.signal;
    },
  };
}
