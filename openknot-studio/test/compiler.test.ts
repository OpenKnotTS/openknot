import { startCompiler } from "../src/compiler.ts";
import assert from "node:assert/strict";
import { ChildProcess } from "node:child_process";
import { subscribe, unsubscribe } from "node:diagnostics_channel";
import { once } from "node:events";
import { test } from "node:test";
import type { TestContext } from "node:test";
import { fileURLToPath } from "node:url";

const config = fileURLToPath(new URL("../tsconfig.json", import.meta.url));

/** A compiler that has answered, its process, and the signals that the process is sent while it runs. */
function answeredCompiler(t: TestContext) {
  const processes: ChildProcess[] = [];
  const started = (message: unknown) => processes.push((message as { process: ChildProcess }).process);
  subscribe("child_process", started);
  t.after(() => unsubscribe("child_process", started));
  const compiler = startCompiler();
  const [child] = processes;
  const signals: unknown[] = [];
  const { kill } = ChildProcess.prototype;
  t.mock.method(ChildProcess.prototype, "kill", function (this: ChildProcess, signal?: NodeJS.Signals) {
    if (this.exitCode === null && this.signalCode === null) {
      signals.push(signal ?? "SIGTERM");
    }
    return kill.call(this, signal);
  });
  compiler.api.parseConfigFile(config);
  return { compiler, child: child!, signals };
}

test("a compiler that is closed ends by itself, without a signal", async (t) => {
  const { compiler, child, signals } = answeredCompiler(t);
  assert.equal(compiler.running(), true);

  compiler.close();

  assert.deepEqual(await once(child, "exit"), [0, null]);
  assert.deepEqual(signals, []);
  assert.equal(compiler.running(), false);
});

test("a compiler whose process has ended is closed at once", async (t) => {
  const { compiler, child } = answeredCompiler(t);
  child.kill("SIGKILL");
  await once(child, "exit");
  assert.equal(compiler.running(), false);

  compiler.close();

  assert.throws(() => compiler.api.parseConfigFile(config), /closed/);
});
