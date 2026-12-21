import { test } from "node:test";
import assert from "node:assert/strict";
import { nodeSqlite } from "../src/sqlite-node.ts";
import { openStore } from "../src/store.ts";
import { pruneExpiredSafely, sweepUnconsentedHotspots } from "../src/sweep.ts";

const T0 = Date.parse("2026-12-13T00:00:00Z");
const spot = (name: string) => ({ name, kind: "home" as const, ssid: "Node " + name, lat: 51.5, lng: -0.12 });

async function setup() {
  const store = openStore(nodeSqlite());
  // A host who consented; a host who never did (legacy row); a host who withdrew consent out of band.
  await store.ensureAccount("cid_ok", "GB", T0);
  await store.record("cid_ok", "host_bandwidth", true, "v1", T0);
  await store.ensureAccount("cid_never", "DE", T0);
  await store.ensureAccount("cid_withdrew", "US-CA", T0);
  await store.record("cid_withdrew", "host_bandwidth", true, "v1", T0);
  await store.record("cid_withdrew", "host_bandwidth", false, "v1", T0 + 1000);
  const ok = await store.addHotspot("cid_ok", spot("ok"), T0);
  const never1 = await store.addHotspot("cid_never", spot("n1"), T0);
  const never2 = await store.addHotspot("cid_never", spot("n2"), T0);
  const withdrew = await store.addHotspot("cid_withdrew", spot("w"), T0);
  const off = await store.addHotspot("cid_never", spot("off"), T0);
  // Force them active directly, as a legacy/restored database would have them.
  for (const [h, o] of [[ok, "cid_ok"], [never1, "cid_never"], [never2, "cid_never"], [withdrew, "cid_withdrew"]] as const)
    await store.updateHotspot(h.id, o, { active: true }, T0);
  return { store, ok, never1, never2, withdrew, off };
}

test("sweep switches off hotspots of hosts without host_bandwidth consent and keeps consented ones", async () => {
  const s = await setup();
  const r = await sweepUnconsentedHotspots(s.store, T0 + 5000);
  assert.deepEqual(r, { checked: 3, owners: 2, hotspots: 3 });
  assert.equal((await s.store.hotspot(s.ok.id))!.active, true);
  assert.equal((await s.store.hotspot(s.never1.id))!.active, false);
  assert.equal((await s.store.hotspot(s.never2.id))!.active, false);
  assert.equal((await s.store.hotspot(s.withdrew.id))!.active, false);
  assert.equal((await s.store.hotspot(s.off.id))!.active, false);
  // Nothing is deleted: the hotspots still exist and the ledger is untouched.
  assert.equal((await s.store.myHotspots("cid_never")).length, 3);
  assert.equal((await s.store.ledger("cid_withdrew")).length, 2);
});

test("sweep is idempotent and leaves only consented hotspots on the public map", async () => {
  const s = await setup();
  await sweepUnconsentedHotspots(s.store, T0 + 5000);
  assert.deepEqual(await sweepUnconsentedHotspots(s.store, T0 + 6000), { checked: 1, owners: 0, hotspots: 0 });
  assert.deepEqual((await s.store.activeHostingOwners()).map((o) => o.cid), ["cid_ok"]);
});

test("sweep clears pauses of switched-off hotspots and handles owners without an account row", async () => {
  const s = await setup();
  await s.store.updateHotspot(s.never1.id, "cid_never", { pausedUntil: T0 + 3_600_000 }, T0);
  assert.equal((await s.store.hotspot(s.never1.id))!.pausedUntil, T0 + 3_600_000);
  // An orphaned hotspot: active, but its owner's account row is gone.
  const orphan = await s.store.addHotspot("cid_ghost", spot("ghost"), T0);
  await s.store.updateHotspot(orphan.id, "cid_ghost", { active: true }, T0);
  assert.ok((await s.store.activeHostingOwners()).some((o) => o.cid === "cid_ghost" && o.jurisdiction === "OTHER"));
  const r = await sweepUnconsentedHotspots(s.store, T0 + 5000);
  assert.equal(r.hotspots, 4);
  const n1 = (await s.store.hotspot(s.never1.id))!;
  assert.equal(n1.active, false);
  assert.equal(n1.pausedUntil, null);
  assert.equal((await s.store.hotspot(orphan.id))!.active, false);
});

test("an empty database sweeps cleanly", async () => {
  assert.deepEqual(await sweepUnconsentedHotspots(openStore(nodeSqlite())), { checked: 0, owners: 0, hotspots: 0 });
});

test("pruneExpiredSafely calls store.pruneExpired with the given time and never throws", async () => {
  const { store } = await setup();
  const seen: number[] = [];
  await pruneExpiredSafely({ ...store, pruneExpired: async (n: number) => void seen.push(n) } as typeof store, 42);
  assert.deepEqual(seen, [42]);

  const logged: unknown[][] = [];
  const orig = console.error;
  console.error = (...a: unknown[]) => void logged.push(a);
  try {
    await pruneExpiredSafely({ ...store, pruneExpired: async () => { throw new Error("db down"); } } as typeof store, 1);
  } finally {
    console.error = orig;
  }
  assert.equal(logged.length, 1);
  assert.match(String(logged[0]![1]), /db down/);
});

test("sweep keeps going when one owner's check fails, then reports the failure", async () => {
  const s = await setup();
  const ledger = s.store.ledger.bind(s.store);
  const failing = { ...s.store, ledger: async (cid: string) => { if (cid === "cid_never") throw new Error("boom"); return ledger(cid); } } as typeof s.store;
  await assert.rejects(() => sweepUnconsentedHotspots(failing, T0 + 5000), (e: unknown) => e instanceof AggregateError && e.errors.length === 1);
  // The owner after the failing one was still switched off (activeHostingOwners order is not relied on).
  assert.equal((await s.store.hotspot(s.withdrew.id))!.active, false);
  assert.equal((await s.store.hotspot(s.ok.id))!.active, true);
});
