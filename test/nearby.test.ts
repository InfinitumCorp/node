import { test } from "node:test";
import assert from "node:assert/strict";
import { createApp } from "../src/app.ts";
import { geohash, geohashNeighbourhood } from "../src/privacy.ts";
import { nodeSqlite } from "../src/sqlite-node.ts";
import { openStore } from "../src/store.ts";

// Size of a precision-5 geohash cell in degrees, the same in both directions.
const CELL = 180 / 4096;
// The cell boundary at or just below a coordinate.
const edge = (v: number, origin: number) => origin + Math.floor((v - origin) / CELL) * CELL;

test("finding Wi-Fi covers all eight neighbouring cells, wherever the guest stands in their own", async () => {
  const store = openStore(nodeSqlite());
  const app = createApp({ store, env: {} });
  const west = edge(-0.12, -180), south = edge(51.5, -90);
  const mid = { lat: south + CELL / 2, lng: west + CELL / 2 };

  // One hotspot in the middle of each of the nine cells.
  const cells: string[] = [];
  for (const dy of [-1, 0, 1]) for (const dx of [-1, 0, 1]) {
    const lat = mid.lat + dy * CELL, lng = mid.lng + dx * CELL;
    cells.push(geohash(lat, lng, 5));
    const h = await store.addHotspot(`cid_${dy}_${dx}`, { name: `${dy},${dx}`, kind: "business", ssid: "Nøde", lat, lng });
    await store.updateHotspot(h.id, `cid_${dy}_${dx}`, { active: true });
  }
  assert.equal(new Set(cells).size, 9);

  // The middle of the cell, then close to each edge and corner.
  const near = 0.001, far = CELL - 0.001;
  for (const y of [near, CELL / 2, far]) for (const x of [near, CELL / 2, far]) {
    const url = `http://localhost/api/hotspots?lat=${south + y}&lng=${west + x}`;
    const found = ((await (await app(new Request(url)))!.json()) as any).hotspots;
    assert.equal(found.length, 9, `from ${y.toFixed(3)},${x.toFixed(3)} inside the cell: ${found.map((h: any) => h.name).join(" ")}`);
  }
});

test("finding Wi-Fi looks across the 180th meridian", async () => {
  const store = openStore(nodeSqlite());
  const app = createApp({ store, env: {} });
  const h = await store.addHotspot("cid_w", { name: "West", kind: "business", ssid: "Nøde", lat: -16.8, lng: -179.999 });
  await store.updateHotspot(h.id, "cid_w", { active: true });
  const r = (await app(new Request("http://localhost/api/hotspots?lat=-16.8&lng=179.999")))!;
  assert.equal(((await r.json()) as any).hotspots.length, 1);
});

test("at a pole the neighbourhood stops at the pole", () => {
  for (const lat of [90, -90]) {
    const cells = geohashNeighbourhood(lat, 10);
    assert.equal(cells.length, 6);
    assert.ok(cells.includes(geohash(lat, 10, 5)));
  }
});

test("blank or whitespace-only coordinates are rejected, not read as 0,0", async () => {
  const app = createApp({ store: openStore(nodeSqlite()), env: {} });
  for (const q of ["lat=%20&lng=%20", "lat=&lng=1", "lat=%09&lng=10", "lat=51.5&lng=%20%20"]) {
    const r = (await app(new Request(`http://localhost/api/hotspots?${q}`)))!;
    assert.equal(r.status, 400, q);
  }
});
