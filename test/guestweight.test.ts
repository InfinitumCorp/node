import assert from "node:assert/strict";
import { test } from "node:test";
import { nodeSqlite } from "../src/sqlite-node.ts";
import { openStore } from "../src/store.ts";

// Speed reports describe guests, not samples: nobody's repeated or lone measurement becomes "the median".
const NOW = Date.parse("2026-12-13T12:30:00Z");
const FROM = NOW - 86_400_000, TO = NOW + 3_600_000;

async function setup() {
  const store = openStore(nodeSqlite(":memory:"));
  const h = await store.addHotspot("host", { name: "Cafe", kind: "business", ssid: "Nøde", lat: 55.75, lng: 37.62 }, NOW);
  const add = (session: string, s: { downMbps?: number; upMbps?: number; latencyMs?: number; ok?: boolean }) =>
    store.addQualitySample({ hotspot: h.id, session, ok: true, ...s }, NOW);
  const reports = async () => ({
    host: await store.hotspotQuality(h.id, FROM, TO),
    buyer: (await store.connectivityReport(h.area.slice(0, 5), FROM, TO)).rows,
  });
  return { add, reports };
}

test("a guest who measures often counts once in the host and buyer figures", async () => {
  const { add, reports } = await setup();
  for (let i = 0; i < 9; i++) await add(`guest-${i}`, { downMbps: 20, upMbps: 5, latencyMs: 30 });
  for (let i = 0; i < 100; i++) await add("loud", { downMbps: 900, upMbps: 400, latencyMs: 2000, ok: false });
  const { host, buyer } = await reports();
  assert.ok(host.enough);
  assert.equal(host.medianDownMbps, 20);
  assert.equal(host.p90LatencyMs, 30);
  assert.equal(host.successRate, 0.9);
  assert.equal(buyer[0]!.medianDownMbps, 20);
  assert.equal(buyer[0]!.medianUpMbps, 5);
  assert.equal(buyer[0]!.p90LatencyMs, 30);
  assert.equal(buyer[0]!.successRate, 0.9);
});

test("a figure fewer than 10 guests measured is withheld, not published from one reading", async () => {
  const { add, reports } = await setup();
  await add("only-one-with-speed", { downMbps: 123.4, upMbps: 56.7 });
  for (let i = 0; i < 9; i++) await add(`guest-${i}`, { latencyMs: 40 });
  await add("guest-9", { latencyMs: 40 });
  const { host, buyer } = await reports();
  assert.ok(host.enough);
  assert.equal(host.medianDownMbps, null);
  assert.equal(host.p90LatencyMs, 40);
  assert.equal(buyer[0]!.medianDownMbps, null);
  assert.equal(buyer[0]!.medianUpMbps, null);
  assert.equal(buyer[0]!.p90LatencyMs, 40);
  assert.equal(buyer[0]!.successRate, 1);
});

// Session ids rotate every UTC day, so one person has a new one each day: ten ids over a week aren't ten guests.
test("two guests coming back for five days don't unlock the host's 7-day card", async () => {
  const store = openStore(nodeSqlite(":memory:"));
  const h = await store.addHotspot("host", { name: "Cafe", kind: "business", ssid: "Nøde", lat: 55.75, lng: 37.62 }, NOW);
  const add = (session: string, at: number, downMbps?: number) => store.addQualitySample({ hotspot: h.id, session, ok: true, latencyMs: 30, downMbps }, at);
  const card = () => store.hotspotQuality(h.id, NOW - 6 * 86_400_000, NOW + 3_600_000);
  for (let d = 0; d < 5; d++) for (const guest of ["a", "b"]) await add(`${guest}-day-${d}`, NOW - d * 86_400_000, 20);
  assert.equal((await card()).enough, false);

  // Ten guests on one day unlock it; a figure only two of them measured, on any number of days, stays withheld.
  for (let i = 0; i < 10; i++) await add(`today-${i}`, NOW);
  const q = await card();
  assert.ok(q.enough);
  assert.equal(q.p90LatencyMs, 30);
  assert.equal(q.medianDownMbps, null);
});
