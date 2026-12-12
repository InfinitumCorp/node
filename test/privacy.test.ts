import assert from "node:assert/strict";
import { test } from "node:test";
import { AREA, AREA_PRECISION, MIN_GROUP, geohash, geohashCenter, hourOf, percentile, roundCount, suppress } from "../src/privacy.ts";

test("geohash matches known reference cells", () => {
  assert.equal(geohash(57.64911, 10.40744, 11), "u4pruydqqvj");
  assert.equal(geohash(51.5074, -0.1278), "gcpvj");
  assert.equal(geohash(0, 0, 1), "s");
  assert.equal(geohash(-90, -180, 3), "000");
  assert.equal(geohash(90, 180, 3), "zzz");
  assert.equal(geohash(55.7558, 37.6173).length, AREA_PRECISION, "default precision is the public area precision");
  assert.match(geohash(55.7558, 37.6173), AREA);
});

test("geohash rejects out-of-range and non-finite coordinates", () => {
  for (const [lat, lng] of [[91, 0], [-91, 0], [0, 181], [0, -181], [NaN, 0], [0, Infinity]]) {
    assert.throws(() => geohash(lat!, lng!), RangeError);
  }
});

test("geohashCenter round-trips into the same cell and rejects bad input", () => {
  for (const [lat, lng] of [[51.5074, -0.1278], [55.7558, 37.6173], [-33.8688, 151.2093], [0.01, -0.01]]) {
    const h = geohash(lat!, lng!);
    const c = geohashCenter(h);
    assert.equal(geohash(c.lat, c.lng), h);
    assert.ok(Math.abs(c.lat - lat!) < 0.03 && Math.abs(c.lng - lng!) < 0.03, "centre is within the ~4.9 km cell");
  }
  assert.throws(() => geohashCenter("gcpva"), RangeError, "'a' is not in the geohash alphabet");
  assert.throws(() => geohashCenter("GCPVJ"), RangeError, "upper case is not accepted");
});

test("AREA accepts only coarse geohash prefixes", () => {
  assert.ok(AREA.test("g") && AREA.test("gcpvj"));
  assert.ok(!AREA.test(""), "empty");
  assert.ok(!AREA.test("gcpvjb"), "finer than precision 5 would leak location");
  assert.ok(!AREA.test("gcpva") && !AREA.test("gcpv%"), "non-alphabet chars (incl. LIKE wildcards)");
});

test("hourOf truncates to the start of the UTC hour", () => {
  const t = Date.UTC(2026, 11, 12, 21, 59, 59, 999);
  assert.equal(hourOf(t), Date.UTC(2026, 11, 12, 21));
  assert.equal(hourOf(Date.UTC(2026, 11, 12, 21)), Date.UTC(2026, 11, 12, 21), "already on the hour");
  assert.equal(hourOf(0), 0);
  assert.equal(hourOf(-1), -3_600_000, "floors before the epoch too");
});

test("roundCount rounds to the nearest 5", () => {
  assert.deepEqual([0, 2, 3, 7, 8, 10, 12, 13, 102].map(roundCount), [0, 0, 5, 5, 10, 10, 10, 15, 100]);
});

test("suppress drops small groups and only reports how many", () => {
  const groups = [{ key: "a", sessions: MIN_GROUP }, { key: "b", sessions: MIN_GROUP - 1 }, { key: "c", sessions: 50 }, { key: "d", sessions: 0 }];
  const { rows, suppressed } = suppress(groups);
  assert.deepEqual(rows.map((r) => r.key), ["a", "c"], "exactly MIN_GROUP is kept");
  assert.equal(suppressed, 2);
  assert.deepEqual(suppress([]), { rows: [], suppressed: 0 });
  assert.equal(suppress(groups, 51).suppressed, 4, "custom threshold");
});

test("percentile uses nearest rank and doesn't mutate input", () => {
  const v = [5, 1, 4, 2, 3];
  assert.equal(percentile(v, 50), 3);
  assert.equal(percentile(v, 90), 5);
  assert.equal(percentile(v, 0), 1);
  assert.equal(percentile(v, 100), 5);
  assert.deepEqual(v, [5, 1, 4, 2, 3], "input left unsorted");
  assert.equal(percentile([1, 2, 3, 4], 50), 2);
  assert.equal(percentile([10, 9, 100], 50), 10, "numeric, not lexicographic, sort");
  assert.equal(percentile([], 50), null);
});

test("percentile ignores non-finite samples and rejects bad p", () => {
  assert.equal(percentile([NaN, 3, Infinity, 1, -Infinity, 2], 50), 2);
  assert.equal(percentile([NaN], 50), null);
  for (const p of [NaN, -1, 101, Infinity]) assert.throws(() => percentile([1, 2], p), RangeError);
});
