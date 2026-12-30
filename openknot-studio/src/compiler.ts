import type { ChildProcess } from "node:child_process";
import { subscribe, unsubscribe } from "node:diagnostics_channel";
import { API } from "typescript/unstable/sync";

/**
 * Start a compiler, with whether its process still runs and how to end it. The compiler does not say when it has ended (the system may
 * end it for its memory), and it goes on writing to pipes that Node has closed, so Node is asked for the process that it starts.
 */
export function startCompiler(options?: ConstructorParameters<typeof API>[0]): {
  api: API;
  running: () => boolean;
  /** End the compiler, whose snapshots are disposed. Node waits for its process, which is a moment. */
  close: () => void;
} {
  let child!: ChildProcess;
  const started = (message: unknown) => {
    child = (message as { process: ChildProcess }).process;
  };
  subscribe("child_process", started);
  try {
    const api = new API(options);
    const running = () => child.exitCode === null && child.signalCode === null;
    return {
      api,
      running,
      close() {
        if (!running()) {
          api.close();
          return;
        }
        // The end of its input ends the compiler. `api.close()` also signals the process, and one that is signalled before it
        // reads again reports that as an error on our stderr, so it is called when there is no process left to signal.
        child.once("exit", () => api.close());
        child.ref();
        child.stdout!.destroy();
        child.stdin!.destroy();
      },
    };
  } finally {
    unsubscribe("child_process", started);
  }
}
