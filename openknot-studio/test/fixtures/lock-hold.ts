// A process that takes the lock of a checkout and does not let go, until it is killed.
import { withWorkspaceLock } from "../../src/workspace-lock.ts";
import { setTimeout as sleep } from "node:timers/promises";

await withWorkspaceLock(process.argv[2]!, async () => {
  console.log("held");
  await sleep(60_000);
});
