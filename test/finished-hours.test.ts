import assert from "node:assert/strict";
import { test } from "node:test";
import { createApp } from "../src/app.ts";
import { geohash } from "../src/privacy.ts";
import { nodeSqlite } from "../src/sqlite-node.ts";
import { openStore } from "../src/store.ts";

// Licensed reports cover finished hours only. An hour still in progress changes with every guest, so
// asking twice would show what the one who arrived in between did.
const H = 3_600_000;
const T0 = Date.parse("2026-12-10T10:00:00Z");

test("buyer reports leave out the hour in progress until it has ended", async () => {
  const store = openStore(nodeSqlite(":memory:"));
  const h = await store.addHotspot("host", { name: "Cafe", kind: "business", ssid: "Nøde", lat: 51.5, lng: -0.12 }, T0);
  for (let i = 0; i < 10; i++) {
    await store.addQualitySample({ hotspot: h.id, session: `g${i}`, downMbps: 20, latencyMs: 30, ok: true }, T0 + 60_000);
    await store.addVenueSession(h.id, `g${i}`, T0 + 60_000);
  }
  const key = await store.addBuyer("Buyer", ["connectivity", "venue_activity"], "LIC", T0);
  let clock = T0;
  const handle = createApp({ store, now: () => clock, verify: async () => null });
  const get = async (path: string) => {
    const r = (await handle(new Request(`http://localhost${path}`, { headers: { "x-node-buyer-key": key } })))!;
    assert.equal(r.status, 200);
    return (await r.json()) as { rows: unknown[]; suppressed: number };
  };
  const paths = [
    `/api/reports/connectivity?area=${geohash(51.5, -0.12, 4)}`,
    `/api/reports/venue-activity?hotspot=${h.id}`,
  ];
  // Asking for a later `to` doesn't get around it.
  const queries = ["", "&from=2026-12-10T00:00:00Z&to=2026-12-11T00:00:00Z", "&from=2026-12-10T10:00:00Z&to=2026-12-10T10:30:00Z"];

  for (clock of [T0 + 60_000, T0 + H - 1]) {
    for (const p of paths) for (const q of queries.slice(0, 2)) {
      const r = await get(p + q);
      assert.deepEqual([r.rows, r.suppressed], [[], 0], `${p}${q} during the hour`);
    }
  }
  clock = T0 + H;
  for (const p of paths) for (const q of queries) assert.equal((await get(p + q)).rows.length, 1, `${p}${q} once the hour is over`);
});
