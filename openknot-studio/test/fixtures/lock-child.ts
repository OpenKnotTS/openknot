// A process that waits for a shared start time, and then holds the lock of a checkout for 100 ms, as a log says.
import { withWorkspaceLock } from "../../src/workspace-lock.ts";
import { appendFileSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";

const [root, log, at] = process.argv.slice(2);
await sleep(Math.max(0, Number(at) - Date.now()));
await withWorkspaceLock(root!, async () => {
  appendFileSync(log!, `S ${process.pid}\n`);
  await sleep(100);
  appendFileSync(log!, `E ${process.pid}\n`);
});
