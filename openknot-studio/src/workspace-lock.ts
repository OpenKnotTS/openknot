import { texts } from "./texts/index.ts";
import { createHash } from "node:crypto";
import { realpath } from "node:fs/promises";
import { createServer } from "node:net";
import type { Server } from "node:net";
import { setTimeout as sleep } from "node:timers/promises";

/**
 * Where the lock of a checkout is: an address that one process at a time can listen on, which the system takes back when
 * the process ends, however it ends. On Linux it is in the abstract namespace of Unix sockets, which has no file, and on
 * Windows it is a named pipe. Other systems have no such address in Node: a socket file stays when its process is
 * killed, and what is left cannot be told from a lock that is held without a second lock that has the same problem. So
 * there the lock is refused, and the checkout is not worked on, rather than held by two processes.
 */
function address(name: string) {
  switch (process.platform) {
    case "linux":
      return `\0${name}`;
    case "win32":
      return `\\\\.\\pipe\\${name}`;
    default:
      throw new Error(texts.dryRun.lockUnsupported(process.platform));
  }
}

/** Listen on an address, and tell whether it was free: another process is listening on it when it is not. */
function listen(path: string): Promise<Server | undefined> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once("error", (error: NodeJS.ErrnoException) => {
      if (error.code === "EADDRINUSE") {
        resolve(undefined);
      } else {
        reject(error);
      }
    });
    server.listen({ path }, () => resolve(server));
  });
}

/**
 * Run with the lock of a checkout, which every process that works on it shares. A waiting process tries again, a little
 * later each time, until the process that holds the lock has finished or has gone.
 */
export async function withWorkspaceLock<T>(root: string, run: () => Promise<T>): Promise<T> {
  const path = address(
    `openknot-studio-${createHash("sha256")
      .update(await realpath(root))
      .digest("hex")
      .slice(0, 24)}`,
  );
  let held = await listen(path);
  for (let attempt = 0; !held; attempt++) {
    await sleep(Math.min(2 ** attempt, 50) + Math.random() * 5);
    held = await listen(path);
  }
  try {
    return await run();
  } finally {
    const server = held;
    await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
  }
}
