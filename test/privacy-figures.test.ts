import { test } from "node:test";
import assert from "node:assert/strict";
import { MIN_GROUP, distanceKm, guestFloor, speedFigures } from "../src/privacy.ts";

const DAY = 86_400_000;
const sample = (session: string, hour: number, down: number, ok = 1) => ({ session, hour, down_mbps: down, ok });
const guests = (n: number, hour: number, down: (i: number) => number) =>
  Array.from({ length: n }, (_, i) => sample(`s${i}`, hour, down(i)));

test("distanceKm is zero for the same point and half the circumference between antipodes", () => {
  assert.equal(distanceKm(12, 34, 12, 34), 0);
  assert.ok(Math.abs(distanceKm(0, 0, 0, 180) - Math.PI * 6371) < 1e-6);
  assert.ok(Math.abs(distanceKm(51.5, -0.12, 48.85, 2.35) - 344) < 3, "London-Paris is about 344 km");
});

test("guestFloor counts the most distinct sessions on one UTC day, not across days", () => {
  assert.equal(guestFloor([]), 0);
  const s = [sample("a", 0, 1), sample("b", 0, 1), sample("a", 0, 1), sample("a", DAY, 1), sample("c", DAY, 1), sample("d", 2 * DAY, 1)];
  assert.equal(guestFloor(s), 2);
});

test("speedFigures withholds figures below MIN_GROUP guests on a day but still reports success rate", () => {
  const f = speedFigures(guests(MIN_GROUP - 1, 0, () => 50));
  assert.equal(f.medianDownMbps, null);
  assert.equal(f.successRate, 1);
});

test("speedFigures counts each session once: a heavy measurer can't set the median", () => {
  const many = Array.from({ length: 50 }, () => sample("heavy", 0, 1000));
  const f = speedFigures([...many, ...guests(MIN_GROUP, 0, () => 10).map((s, i) => ({ ...s, session: `g${i}` }))]);
  assert.equal(f.medianDownMbps, 10);
});

test("speedFigures averages success per session and is empty-safe", () => {
  assert.deepEqual(speedFigures([]), { medianDownMbps: null, medianUpMbps: null, p90LatencyMs: null, successRate: null });
  const f = speedFigures([sample("a", 0, 5, 1), sample("a", 0, 5, 0), sample("b", 0, 5, 1), sample("b", 0, 5, 1)]);
  assert.equal(f.successRate, 0.75);
});

test("speedFigures ignores samples whose ok is damaged instead of returning NaN", () => {
  const f = speedFigures([{ session: "a", ok: 1 }, { session: "a", ok: "x" }, { session: "b", ok: 0 }, { session: "c", ok: undefined }]);
  assert.equal(f.successRate, 0.5);
  assert.equal(speedFigures([{ session: "a", ok: null }]).successRate, null);
});

test("speedFigures: damaged readings don't count toward the guest floor", () => {
  const real = guests(MIN_GROUP - 1, 0, () => 10);
  const damaged = { session: "bad", hour: 0, down_mbps: "n/a", ok: 1 };
  assert.equal(speedFigures([...real, damaged]).medianDownMbps, null);
  assert.equal(speedFigures([...real, sample("ok", 0, 10)]).medianDownMbps, 10);
});
