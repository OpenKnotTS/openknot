// Prints the bytes that each ended stream leaves behind, in a process of its own so that nothing else counts.
import { topic } from "../../src/index.ts";
import { provideFlow } from "../../src/wire.ts";
import { composeModule, defineApplication, plug, runApplication } from "@openknot-ts/wire";
import assert from "node:assert/strict";
import { setTimeout as sleep } from "node:timers/promises";

const gc = (globalThis as { gc?: (options: object) => void }).gc ?? assert.fail("run with node --expose-gc");
const changes = topic<"roles", number>()({});
const output = plug({
  port: changes,
  bind: () => ({ publish: () => undefined, subscribe: async function* () {} }),
});
const app = await runApplication(
  defineApplication({ modules: [provideFlow([changes]), composeModule({ providers: { output } })] }),
  { stopOn: [], env: { LOG_LEVEL: "error" } },
);

/** Opens so many streams, each with its caller's own signal, and answers the memory in use once they are gone. */
async function use(count: number): Promise<number> {
  for (let index = 0; index < count; index++) {
    await app.resolve(changes).subscribe({ input: "roles", signal: new AbortController().signal });
  }
  for (let turn = 0; turn < 5; turn++) {
    await sleep(10);
    gc({ type: "major", execution: "sync", flavor: "last-resort" });
  }
  return process.memoryUsage().heapUsed;
}

const count = 10_000;
const before = await use(count);
process.stdout.write(String(((await use(count)) - before) / count));
await app.stop();
