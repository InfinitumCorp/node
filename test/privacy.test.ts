import assert from "node:assert/strict";
import { test } from "node:test";
import {
  AREA, AREA_PRECISION, MIN_GROUP, geohash, geohashCenter, hourOf, percentile, roundCount, suppress,
} from "../src/privacy.ts";
import { JURISDICTIONS, currentConsent, isPurpose, jurisdiction, type LedgerEntry } from "../src/consent.ts";

test("geohash matches the published reference vectors", () => {
  // Reference values from the geohash.org / Wikipedia examples.
  assert.equal(geohash(57.64911, 10.40744, 11), "u4pruydqqvj");
  assert.equal(geohash(42.6, -5.6, 5), "ezs42");
  assert.equal(geohash(0, 0, 1), "s");
});

test("places are stored at the public precision by default", () => {
  assert.equal(AREA_PRECISION, 5);
  assert.equal(geohash(51.5072, -0.1276).length, 5);
  assert.match(geohash(51.5072, -0.1276), AREA);
});

test("geohash rejects coordinates out of range or not finite", () => {
  for (const [lat, lng] of [[91, 0], [-91, 0], [0, 181], [0, -181], [NaN, 0], [0, Infinity]] as const) {
    assert.throws(() => geohash(lat, lng), RangeError, `${lat},${lng}`);
  }
});

test("geohashCenter lands inside the cell it came from and rejects non-geohash text", () => {
  const h = geohash(-33.8688, 151.2093, 5);
  const c = geohashCenter(h);
  assert.equal(geohash(c.lat, c.lng, 5), h);
  assert.throws(() => geohashCenter("ezs4a"), RangeError); // "a" is not in the geohash alphabet
});

test("AREA accepts only lowercase geohash characters, up to 5 of them", () => {
  assert.ok(AREA.test("ezs42"));
  assert.ok(!AREA.test(""));
  assert.ok(!AREA.test("ezs42x"));
  assert.ok(!AREA.test("EZS42"));
  assert.ok(!AREA.test("ezsa2")); // a is not in the alphabet
});

test("times are coarsened to the start of their UTC hour", () => {
  const h5 = 5 * 3_600_000;
  assert.equal(hourOf(h5), h5);
  assert.equal(hourOf(h5 + 1), h5);
  assert.equal(hourOf(h5 + 3_599_999), h5);
  assert.equal(hourOf(h5 + 3_600_000), h5 + 3_600_000);
});

test("reported counts round to the nearest 5", () => {
  assert.equal(roundCount(0), 0);
  assert.equal(roundCount(7), 5);
  assert.equal(roundCount(8), 10);
  assert.equal(roundCount(12), 10);
});

test("groups under MIN_GROUP sessions are dropped and only counted", () => {
  assert.equal(MIN_GROUP, 10);
  const groups = [{ key: "a", sessions: 9 }, { key: "b", sessions: 10 }, { key: "c", sessions: 50 }];
  const r = suppress(groups);
  assert.deepEqual(r.rows.map((g) => g.key), ["b", "c"]);
  assert.equal(r.suppressed, 1);
  assert.deepEqual(suppress([], 10), { rows: [], suppressed: 0 });
});

test("percentile picks nearest-rank values and null for no samples", () => {
  const v = [9, 1, 5, 3, 7, 2, 8, 4, 6, 10];
  assert.equal(percentile(v, 50), 5);
  assert.equal(percentile(v, 90), 9);
  assert.equal(percentile(v, 100), 10);
  assert.equal(percentile(v, 0), 1);
  assert.equal(percentile([], 50), null);
  assert.deepEqual(v, [9, 1, 5, 3, 7, 2, 8, 4, 6, 10], "input is not reordered");
});

test("latest ledger entry per purpose wins, regardless of array order", () => {
  const eu = jurisdiction("EU");
  const entries: LedgerEntry[] = [
    { purpose: "research", granted: false, policy: "2026-11-12", at: 300 },
    { purpose: "research", granted: true, policy: "2026-11-12", at: 100 },
    { purpose: "venue_reports", granted: true, policy: "2026-11-12", at: 200 },
  ];
  const now = currentConsent(entries, eu);
  assert.deepEqual(now.research, { granted: false, source: "choice" });
  assert.deepEqual(now.venue_reports, { granted: true, source: "choice" });
  assert.deepEqual(now.network_quality, { granted: false, source: "default" });
});

test("the service purpose is always granted and never recorded as a choice", () => {
  for (const j of JURISDICTIONS) {
    const now = currentConsent([{ purpose: "service", granted: false, policy: "x", at: 1 }], j);
    assert.deepEqual(now.service, { granted: true, source: "necessary" }, j.code);
  }
});

test("unknown jurisdictions get the strictest defaults", () => {
  assert.equal(jurisdiction("mars").code, "OTHER");
  assert.equal(jurisdiction(undefined).code, "OTHER");
  assert.equal(jurisdiction("us-ca").code, "US-CA");
  const other = currentConsent([], jurisdiction("mars"));
  assert.equal(other.host_bandwidth.granted, false);
});

test("isPurpose only accepts the known purpose ids", () => {
  assert.ok(isPurpose("host_bandwidth"));
  assert.ok(!isPurpose("autocapture"));
  assert.ok(!isPurpose(undefined));
});
