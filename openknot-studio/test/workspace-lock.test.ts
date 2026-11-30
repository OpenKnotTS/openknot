import { withWorkspaceLock } from "../src/workspace-lock.ts";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { TestContext } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";

const child = fileURLToPath(new URL("./fixtures/lock-child.ts", import.meta.url));
const hold = fileURLToPath(new URL("./fixtures/lock-hold.ts", import.meta.url));
const supported = process.platform === "linux" || process.platform === "win32";

/** A checkout. */
async function checkout(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), "studio-lock-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

/** Where the files were that an earlier lock was made of: a lock and the lock for taking it away. */
const leftovers = (root: string): [string, string] => {
  const lock = join(
    tmpdir(),
    `openknot-studio-${createHash("sha256").update(realpathSync(root)).digest("hex").slice(0, 24)}.lock`,
  );
  return [lock, `${lock}.takeover`];
};

/** The processes of a round that took the lock one after another, as their log says. */
async function round(root: string, count: number, name: string, ahead = 600) {
  const log = join(root, name);
  writeFileSync(log, "");
  const at = String(Date.now() + ahead);
  await Promise.all(
    Array.from(
      { length: count },
      () =>
        new Promise((done) => spawn(process.execPath, [child, root, log, at], { stdio: "inherit" }).on("exit", done)),
    ),
  );
  let inside = 0;
  let most = 0;
  let started = 0;
  for (const line of readFileSync(log, "utf8").split("\n").filter(Boolean)) {
    inside += line.startsWith("S") ? 1 : -1;
    started += line.startsWith("S") ? 1 : 0;
    most = Math.max(most, inside);
  }
  return { started, most };
}

test("a lock is waited for while its holder runs, and taken when it is done", { skip: !supported }, async (t) => {
  const root = await checkout(t);
  const events: string[] = [];
  const first = withWorkspaceLock(root, async () => {
    events.push("first");
    await sleep(300);
    events.push("first done");
  });
  await sleep(50);
  const second = withWorkspaceLock(root, async () => {
    events.push("second");
  });
  await Promise.all([first, second]);
  assert.deepEqual(events, ["first", "first done", "second"]);
  // What is returned, and what is thrown, are the holder's own, and the lock is let go of either way.
  assert.equal(await withWorkspaceLock(root, async () => 7), 7);
  await assert.rejects(
    withWorkspaceLock(root, async () => {
      throw new Error("failed");
    }),
    /failed/,
  );
  assert.equal(await withWorkspaceLock(root, async () => "free"), "free");
});

test("a holder that is killed lets go of the lock at once", { skip: !supported }, async (t) => {
  const root = await checkout(t);
  const holder = spawn(process.execPath, [hold, root], { stdio: ["ignore", "pipe", "inherit"] });
  t.after(() => holder.kill("SIGKILL"));
  await new Promise<void>((done) => holder.stdout.once("data", () => done()));
  let acquired = false;
  const waiting = withWorkspaceLock(root, async () => {
    acquired = true;
  });
  await sleep(200);
  assert.equal(acquired, false);
  const killed = Date.now();
  holder.kill("SIGKILL");
  await waiting;
  assert.equal(acquired, true);
  assert.ok(Date.now() - killed < 2000);
});

test("what an earlier lock left in the temporary folder never blocks", { skip: !supported }, async (t) => {
  const root = await checkout(t);
  const dead = spawnSync(process.execPath, ["-e", "0"]).pid;
  const [lock, takeover] = leftovers(root);
  t.after(() => {
    rmSync(lock, { force: true });
    rmSync(takeover, { force: true });
  });
  for (const text of ["", "{", "not a lock", String(dead), JSON.stringify({ pid: dead, token: "dead" })]) {
    writeFileSync(lock, text);
    writeFileSync(takeover, text);
    const outcome = await Promise.race([
      withWorkspaceLock(root, async () => "acquired"),
      sleep(3000).then(() => "waiting"),
    ]);
    assert.equal(outcome, "acquired", JSON.stringify(text));
  }
});

test(
  "processes that wait for a lock take it one at a time, whatever an earlier lock left",
  { skip: !supported },
  async (t) => {
    const root = await checkout(t);
    const dead = spawnSync(process.execPath, ["-e", "0"]).pid;
    const [lock, takeover] = leftovers(root);
    t.after(() => {
      rmSync(lock, { force: true });
      rmSync(takeover, { force: true });
    });
    for (let at = 0; at < 8; at++) {
      writeFileSync(lock, JSON.stringify({ pid: dead, token: "main-dead" }));
      writeFileSync(takeover, JSON.stringify({ pid: dead, token: "takeover-dead" }));
      const { started, most } = await round(root, 6, `log-${at}`);
      assert.equal(started, 6, `round ${at}`);
      assert.equal(most, 1, `round ${at}`);
    }
  },
);

test("a system that has no lock that it releases is refused, and the checkout is not worked on", async (t) => {
  const root = await checkout(t);
  const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
  Object.defineProperty(process, "platform", { value: "darwin" });
  t.after(() => Object.defineProperty(process, "platform", platform));
  let ran = false;
  await assert.rejects(
    withWorkspaceLock(root, async () => {
      ran = true;
    }),
    /not worked on from darwin/,
  );
  assert.equal(ran, false);
});
