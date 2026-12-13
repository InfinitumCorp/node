import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { createNodeHandler } from "../src/server.ts";
import { nodeSqlite } from "../src/sqlite-node.ts";
import { openStore } from "../src/store.ts";
import { hourOf, lastDaysWindow } from "../src/privacy.ts";

// Report windows: every store report covers the hourly buckets in [hourOf(from), to);
// host views use lastDaysWindow(now), i.e. exactly 168 whole hours ending with the hour in progress.

const H = 3_600_000;
const DAY = 86_400_000;
const T0 = Date.parse("2026-12-10T10:00:00Z"); // exactly on the hour

async function venue() {
  const store = openStore(nodeSqlite());
  await store.ensureAccount("cid_v", "GB", T0);
  const h = await store.addHotspot("cid_v", { name: "Cafe", kind: "business", ssid: "Node Cafe", lat: 51.5, lng: -0.12 }, T0);
  return { store, h };
}

test("lastDaysWindow covers exactly N*24 whole hours, ending with the current hour", () => {
  for (const now of [T0, T0 + 1, T0 + 30 * 60_000, T0 + H - 1]) {
    const { from, to } = lastDaysWindow(now);
    assert.equal(to, T0 + H, "ends at the close of the hour in progress");
    assert.equal(from, to - 7 * DAY);
    assert.equal(hourOf(from), from, "starts on an hour, so no extra partial bucket");
    assert.equal((to - from) / H, 168);
  }
  assert.equal(lastDaysWindow(T0, 1).to - lastDaysWindow(T0, 1).from, DAY);
});

test("hotspotQuality and venueReport agree: half-open [hourOf(from), to)", async () => {
  const { store, h } = await venue();
  for (let i = 0; i < 10; i++) {
    await store.addQualitySample({ hotspot: h.id, session: `g${i}`, downMbps: 20, latencyMs: 30, ok: true }, T0 + 5 * 60_000);
    await store.addVenueSession(h.id, `g${i}`, T0 + 5 * 60_000);
  }
  // A window ending exactly where the bucket starts excludes it, in both reports.
  assert.equal((await store.hotspotQuality(h.id, T0 - DAY, T0)).enough, false, "bucket starting at `to` is outside");
  assert.deepEqual(await store.venueReport(h.id, T0 - DAY, T0), { rows: [], suppressed: 0 });
  // One millisecond later it is inside, in both.
  const q = await store.hotspotQuality(h.id, T0 - DAY, T0 + 1);
  assert.equal(q.enough, true);
  assert.equal((await store.venueReport(h.id, T0 - DAY, T0 + 1)).rows.length, 1);
  // A mid-hour `from` still takes the whole bucket it falls in.
  assert.equal((await store.hotspotQuality(h.id, T0 + 59 * 60_000, T0 + H)).enough, true);
  assert.deepEqual((await store.venueReport(h.id, T0 + 59 * 60_000, T0 + H)).rows, [{ hour: new Date(T0).toISOString(), sessions: 10 }]);
  // Starting after the bucket leaves it out.
  assert.equal((await store.hotspotQuality(h.id, T0 + H, T0 + 2 * H)).enough, false);
  assert.equal((await store.venueReport(h.id, T0 + H, T0 + 2 * H)).rows.length, 0);
});

async function boot() {
  const { store, h } = await venue();
  let clock = T0;
  const srv = createServer(createNodeHandler({ store, env: {}, now: () => clock, verify: async (t) => (t.startsWith("cid_") ? { cid: t } : null) }));
  await new Promise<void>((r) => srv.listen(0, r));
  const base = `http://127.0.0.1:${(srv.address() as AddressInfo).port}`;
  const call = async (method: string, path: string, opts: { as?: string; body?: unknown; key?: string } = {}) => {
    const headers: Record<string, string> = { "content-type": "application/json" };
    if (opts.as) headers.authorization = `Bearer ${opts.as}`;
    if (opts.key) headers["x-node-buyer-key"] = opts.key;
    const r = await fetch(base + path, { method, headers, body: opts.body === undefined ? undefined : JSON.stringify(opts.body) });
    const raw = await r.text();
    return { status: r.status, json: (raw ? JSON.parse(raw) : null) as any };
  };
  return { store, h, call, close: () => srv.close(), set: (ms: number) => (clock = ms) };
}

test("a host's 7-day views include guests from the very hour in progress and drop the 8th day", async () => {
  const a = await boot();
  // Guests arrive at exactly 10:00:00.000 and the host looks at that same instant.
  for (let i = 0; i < 10; i++) {
    assert.equal((await a.call("POST", "/api/telemetry", { body: { kind: "visit", hotspot: a.h.id, session: `g${i}` } })).status, 202);
    await a.call("POST", "/api/telemetry", { body: { kind: "quality", hotspot: a.h.id, session: `g${i}`, ok: true, downMbps: 12 } });
  }
  const activity = () => a.call("GET", `/api/me/hotspots/${a.h.id}/activity`, { as: "cid_v" });
  const quality = () => a.call("GET", `/api/me/hotspots/${a.h.id}/quality`, { as: "cid_v" });
  assert.deepEqual((await activity()).json.rows, [{ hour: new Date(T0).toISOString(), sessions: 10 }]);
  assert.equal((await quality()).json.enough, true);
  // 7 days later, on the hour: that bucket is now the 169th hour back and no longer counts.
  a.set(T0 + 7 * DAY - 1);
  assert.equal((await activity()).json.rows.length, 1, "still the 168th hour");
  assert.equal((await quality()).json.enough, true);
  a.set(T0 + 7 * DAY);
  assert.deepEqual((await activity()).json, { rows: [], suppressed: 0 });
  assert.equal((await quality()).json.enough, false);
  a.close();
});

test("venue-activity rejects empty, inverted and over-long ranges like connectivity does", async () => {
  const a = await boot();
  const key = await a.store.addBuyer("Venue Co", ["venue_activity"], "LIC-V");
  const get = (q: string) => a.call("GET", `/api/reports/venue-activity?hotspot=${a.h.id}${q}`, { key });
  assert.equal((await get("&from=2026-12-02T00:00:00Z&to=2026-12-01T00:00:00Z")).status, 400, "inverted");
  assert.equal((await get("&from=2026-12-01T00:00:00Z&to=2026-12-01T00:00:00Z")).status, 400, "empty");
  assert.equal((await get("&from=2026-01-01T00:00:00Z&to=2026-12-01T00:00:00Z")).status, 400, "over 92 days");
  assert.equal((await get("&from=2026-09-01T00:00:00Z&to=2026-12-01T00:00:00Z")).status, 200, "92 days is fine");
  assert.equal((await get("")).status, 200, "defaults to the last 7 days");
  a.close();
});
