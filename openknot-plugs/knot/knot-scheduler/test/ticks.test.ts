import { ticksOf } from "../src/ticks.ts";
import assert from "node:assert/strict";
import { test } from "node:test";

const at = (moment: string) => Date.parse(moment);
const iso = (moment: number | undefined) => (moment === undefined ? undefined : new Date(moment).toISOString());

test("the ticks of an interval are the same on every instance, whenever it started", () => {
  const { latest, next } = ticksOf({ every: { minutes: 5 } });
  assert.equal(iso(latest(at("2027-01-01T12:07:31.250Z"))), "2027-01-01T12:05:00.000Z");
  assert.equal(iso(next(at("2027-01-01T12:07:31.250Z"))), "2027-01-01T12:10:00.000Z");
  assert.equal(iso(latest(at("2027-01-01T12:05:00Z"))), "2027-01-01T12:05:00.000Z");
  assert.equal(iso(next(at("2027-01-01T12:05:00Z"))), "2027-01-01T12:10:00.000Z");
});

test("a cron tick is the latest one from its own moment on", () => {
  const { latest, next } = ticksOf({ cron: "0 3 * * *", timeZone: "Europe/Athens" });
  assert.equal(iso(latest(at("2027-01-01T00:59:59.999Z"))), "2026-12-31T01:00:00.000Z");
  assert.equal(iso(latest(at("2027-01-01T01:00:00Z"))), "2027-01-01T01:00:00.000Z");
  assert.equal(iso(next(at("2027-01-01T01:00:00Z"))), "2027-01-02T01:00:00.000Z");
});

test("a daily cron has one tick on the days when the clock changes", () => {
  const { latest, next } = ticksOf({ cron: "30 3 * * *", timeZone: "Europe/Athens" });
  for (const [from, days] of [
    // 03:30 does not exist on March 28, and exists twice on October 31.
    ["2027-03-26T12:00:00Z", ["2027-03-27", "2027-03-28", "2027-03-29"]],
    ["2027-10-29T12:00:00Z", ["2027-10-30", "2027-10-31", "2027-11-01"]],
  ] as const) {
    let moment = at(from);
    for (const day of days) {
      const tick = next(moment);
      assert.ok(tick !== undefined);
      assert.equal(new Date(tick).toLocaleDateString("sv", { timeZone: "Europe/Athens" }), day);
      assert.equal(latest(tick), tick);
      assert.equal(latest(tick + 1), tick);
      moment = tick;
    }
  }
});

test("a cron expression that is invalid or has no ticks is refused where it is declared", () => {
  assert.throws(() => ticksOf({ cron: "every day", timeZone: "UTC" }), TypeError);
  assert.throws(() => ticksOf({ cron: "0 0 30 2 *", timeZone: "UTC" }), /has no ticks/);
});
