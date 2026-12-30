import { collect } from "./modules.ts";

/** What happens to a running application, in order: it starts, becomes ready or fails, stops and has stopped. */
export type LifecycleEvent =
  /** The graph and the configuration are valid; resources open next. */
  | { readonly type: "starting" }
  /** Startup tasks are done and the application serves; the duration counts from the runApplication() call. */
  | { readonly type: "ready"; readonly durationMs: number }
  /** Startup failed and unwinds; runApplication() rejects with this error. */
  | { readonly type: "failed"; readonly error: unknown }
  /** A stop began, with the reason of the signal that asked for it; stop() gives none. */
  | { readonly type: "stopping"; readonly reason?: unknown }
  /** Everything has closed; the error holds every step that failed while closing. */
  | { readonly type: "stopped"; readonly durationMs: number; readonly error?: AggregateError };

/** Called synchronously; what it throws fails the startup or joins the shutdown's errors. */
export type LifecycleObserver = (event: LifecycleEvent) => void;

/**
 * Every lifecycle observer the application's selected modules list. The resources they need open before the others and
 * close after them, so an observer sees the whole lifecycle; they cannot need what brings work in, such as a server.
 */
export const lifecycleObservers = collect.contract<LifecycleObserver>();
