import assert from "node:assert/strict";
import { test } from "node:test";
import { limitsPatch } from "../src/app.ts";

// limitsPatch is the only gate on what a host can set for a hotspot's limits (the app's PATCH and POST routes use it).
// Each bound below is the one the code enforces; a value outside it must be refused with a 400 before the store sees it.

function refusedWith(v: unknown, message: RegExp) {
  assert.throws(() => limitsPatch(v), (e: unknown) => {
    assert.equal((e as { status?: number }).status, 400);
    assert.match((e as Error).message, message);
    return true;
  });
}

test("limitsPatch: nothing given means nothing changes", () => {
  assert.deepEqual(limitsPatch(undefined), {});
  assert.deepEqual(limitsPatch(null), {});
  assert.deepEqual(limitsPatch({}), {});
  // null on a single field means "not given", not "clear it".
  assert.deepEqual(limitsPatch({ maxMbps: null, hours: null }), {});
});

test("limitsPatch: a non-object is refused", () => {
  for (const v of ["10", 10, true]) refusedWith(v, /limits must be an object/);
});

test("limitsPatch: numbers are checked against their bounds, edges included", () => {
  assert.deepEqual(limitsPatch({ maxMbps: 1, dailyMb: 50, minBatteryPct: 20, maxTempC: 30 }), { maxMbps: 1, dailyMb: 50, minBatteryPct: 20, maxTempC: 30 });
  assert.deepEqual(limitsPatch({ maxMbps: 1000, dailyMb: 1_000_000, minBatteryPct: 100, maxTempC: 60 }), { maxMbps: 1000, dailyMb: 1_000_000, minBatteryPct: 100, maxTempC: 60 });
  refusedWith({ maxMbps: 0 }, /maxMbps must be a number from 1 to 1000/);
  refusedWith({ maxMbps: 1001 }, /maxMbps must be a number from 1 to 1000/);
  refusedWith({ dailyMb: 49 }, /dailyMb must be a number from 50 to 1000000/);
  refusedWith({ minBatteryPct: 101 }, /minBatteryPct must be a number from 20 to 100/);
  refusedWith({ maxTempC: 61 }, /maxTempC must be a number from 30 to 60/);
});

test("limitsPatch: numbers that are not finite numbers are refused", () => {
  for (const v of [NaN, Infinity, "", "ten", true, {}, [5]]) {
    refusedWith({ maxMbps: v }, /maxMbps must be a number from 1 to 1000/);
  }
});

test("limitsPatch: numeric strings from a form are accepted as numbers", () => {
  assert.deepEqual(limitsPatch({ maxMbps: "12.5", dailyMb: "2048" }), { maxMbps: 12.5, dailyMb: 2048 });
});

test("limitsPatch: hours are whole, unique and sorted", () => {
  assert.deepEqual(limitsPatch({ hours: [19, 8, 8, 7.9, "9"] }), { hours: [7, 8, 9, 19] });
  assert.deepEqual(limitsPatch({ hours: [] }), { hours: [] });
  assert.deepEqual(limitsPatch({ hours: [0, 23] }), { hours: [0, 23] });
});

test("limitsPatch: hours outside 0-23, a non-list, or more than 24 entries are refused", () => {
  refusedWith({ hours: [24] }, /hour must be a number from 0 to 23/);
  refusedWith({ hours: [-1] }, /hour must be a number from 0 to 23/);
  refusedWith({ hours: "8-19" }, /hours must be a list of hours 0-23/);
  refusedWith({ hours: new Array(25).fill(8) }, /hours must be a list of hours 0-23/);
});

test("limitsPatch: guest isolation can be left out or true, never false", () => {
  assert.deepEqual(limitsPatch({ guestIsolation: true }), {});
  refusedWith({ guestIsolation: false }, /Guests are always kept off the host's own network/);
});

test("limitsPatch: unknown fields are dropped, not copied into the stored limits", () => {
  assert.deepEqual(limitsPatch({ maxMbps: 5, owner: "x", pausedUntil: 1 }), { maxMbps: 5 });
});
