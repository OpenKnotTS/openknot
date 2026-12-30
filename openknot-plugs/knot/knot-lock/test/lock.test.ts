import { knotLock } from "../src/index.ts";
import { inProcessLock } from "../src/wire.ts";
import type { Lock } from "@openknot-ts/lock";
import { lock } from "@openknot-ts/lock/wire";
import { defineApplication, providePlugs, runApplication } from "@openknot-ts/wire";
import assert from "node:assert/strict";
import { test } from "node:test";

test("a second caller does not wait and acquires after release", async () => {
  const lock = knotLock();
  let release: () => void = () => undefined;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  const first = lock.tryRun("rebuild", { leaseMs: 60_000 }, async () => {
    await held;
    return "first";
  });
  assert.deepEqual(await lock.tryRun("rebuild", { leaseMs: 60_000 }, async () => "second"), { acquired: false });
  release();
  assert.deepEqual(await first, { acquired: true, value: "first" });
  assert.deepEqual(await lock.tryRun("rebuild", { leaseMs: 60_000 }, async () => "third"), {
    acquired: true,
    value: "third",
  });
});

test("an expired lease lets another caller in and the old holder does not release it", async () => {
  let clock = 0;
  const lock = knotLock({ now: () => clock });
  let release: () => void = () => undefined;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  const tokens: number[] = [];
  const first = lock.tryRun("rebuild", { leaseMs: 10 }, async ({ token }) => {
    tokens.push(token);
    await held;
  });
  clock = 11;
  let releaseSecond: () => void = () => undefined;
  const second = lock.tryRun("rebuild", { leaseMs: 10 }, async ({ token }) => {
    tokens.push(token);
    await new Promise<void>((resolve) => {
      releaseSecond = resolve;
    });
  });
  release();
  await first;
  assert.deepEqual(await lock.tryRun("rebuild", { leaseMs: 10 }, async () => undefined), { acquired: false });
  releaseSecond();
  await second;
  assert.ok(tokens[1]! > tokens[0]!);
});

test("tokens keep increasing under any name, within one instant, a clock set back and a restart", async () => {
  let clock = 1_000;
  const tokens: number[] = [];
  const hold = (lock: Lock, name: string) =>
    lock.tryRun(name, { leaseMs: 10 }, async ({ token }) => void tokens.push(token));
  const before = knotLock({ now: () => clock });
  await hold(before, "first");
  await hold(before, "second");
  clock = 500;
  await hold(before, "first");
  clock = 2_000;
  await hold(knotLock({ now: () => clock }), "first");
  assert.deepEqual(tokens, [1_000, 1_001, 1_002, 2_000]);
});

test("inProcessLock binds the lock contract an application requires", async () => {
  const app = await runApplication(defineApplication({ modules: [providePlugs([inProcessLock])] }), { stopOn: [] });
  try {
    const result = await app.withScope((scope) =>
      scope.resolve(lock).tryRun("rebuild", { leaseMs: 1_000 }, async () => "ran"),
    );
    assert.deepEqual(result, { acquired: true, value: "ran" });
  } finally {
    await app.stop();
  }
});
