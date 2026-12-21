import { test } from "node:test";
import assert from "node:assert/strict";
import { limitsPatch } from "../src/app.ts";

const status = (fn: () => unknown) => { try { fn(); } catch (e) { return (e as { status?: number }).status; } return undefined; };

test("limitsPatch: null/undefined is an empty patch; non-objects are rejected", () => {
  assert.deepEqual(limitsPatch(undefined), {});
  assert.deepEqual(limitsPatch(null), {});
  assert.equal(status(() => limitsPatch("x")), 400);
  assert.equal(status(() => limitsPatch(5)), 400);
});

test("limitsPatch: only provided fields are returned, numeric strings accepted", () => {
  assert.deepEqual(limitsPatch({ maxMbps: "20", dailyMb: 100 }), { maxMbps: 20, dailyMb: 100 });
  assert.deepEqual(limitsPatch({ minBatteryPct: null }), {});
});

test("limitsPatch: range bounds are enforced on both ends", () => {
  for (const l of [{ maxMbps: 0 }, { maxMbps: 1001 }, { dailyMb: 49 }, { minBatteryPct: 19 }, { minBatteryPct: 101 }, { maxTempC: 29 }, { maxTempC: 61 }, { maxMbps: " " }, { maxMbps: NaN }]) {
    assert.equal(status(() => limitsPatch(l)), 400, JSON.stringify(l));
  }
  assert.deepEqual(limitsPatch({ maxTempC: 30, minBatteryPct: 100 }), { maxTempC: 30, minBatteryPct: 100 });
});

test("limitsPatch: hours are floored, de-duplicated, sorted and bounded", () => {
  assert.deepEqual(limitsPatch({ hours: [9, 7, 7.9, 23] }), { hours: [7, 9, 23] });
  assert.equal(status(() => limitsPatch({ hours: [24] })), 400);
  assert.equal(status(() => limitsPatch({ hours: "7" })), 400);
  assert.equal(status(() => limitsPatch({ hours: Array(25).fill(1) })), 400);
});

test("limitsPatch: guest isolation can never be turned off", () => {
  assert.equal(status(() => limitsPatch({ guestIsolation: false })), 400);
  assert.deepEqual(limitsPatch({ guestIsolation: true }), {});
});
