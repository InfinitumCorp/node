import assert from "node:assert/strict";
import { test } from "node:test";
import { nodeSqlite } from "../src/sqlite-node.ts";
import { MAX_HOTSPOTS_PER_OWNER, MAX_ROUTERS_PER_HOTSPOT, openStore, sha256 } from "../src/store.ts";
import { geohash, geohashCenter } from "../src/privacy.ts";

// Direct tests of src/store.ts. api.test.ts exercises these through HTTP; these pin the storage rules themselves.
const NOW = Date.UTC(2026, 11, 3, 12);
const fresh = () => {
  const sql = nodeSqlite();
  return { sql, store: openStore(sql) };
};
const spot = (over: Record<string, unknown> = {}) => ({ name: "Corner cafe", kind: "home" as const, ssid: "Node-Cafe", lat: 51.5072, lng: -0.1276, ...over });

test("a hotspot keeps only its ~150 m cell, never the exact address", async () => {
  const { sql, store } = fresh();
  const h = await store.addHotspot("cid_a", spot(), NOW);
  assert.equal(h.area, geohash(51.5072, -0.1276, 7));
  assert.deepEqual({ lat: h.lat, lng: h.lng }, geohashCenter(h.area), "the map shows the cell's centre");
  const stored = JSON.stringify(await sql.all("SELECT * FROM hotspots"));
  assert.ok(!stored.includes("51.5072") && !stored.includes("-0.1276"), "the exact coordinates are not in the table");
});

test("guest isolation is always on, at creation and on every update", async () => {
  const { store } = fresh();
  const h = await store.addHotspot("cid_a", spot({ limits: { guestIsolation: false, maxMbps: 5 } }), NOW);
  assert.equal(h.limits.guestIsolation, true);
  assert.equal(h.limits.maxMbps, 5, "other limits still apply");
  const u = await store.updateHotspot(h.id, "cid_a", { limits: { guestIsolation: false } as never }, NOW);
  assert.equal(u!.limits.guestIsolation, true);
});

test("an owner can hold up to the hotspot cap, and other owners are not counted against it", async () => {
  const { store } = fresh();
  for (let i = 0; i < MAX_HOTSPOTS_PER_OWNER; i++) await store.addHotspot("cid_a", spot({ name: `h${i}` }), NOW);
  await assert.rejects(store.addHotspot("cid_a", spot(), NOW), RangeError);
  assert.ok(await store.addHotspot("cid_b", spot(), NOW));
});

test("a router key is returned once, only its hash is stored, and it finds the router", async () => {
  const { sql, store } = fresh();
  const h = await store.addHotspot("cid_a", spot(), NOW);
  const paired = await store.addRouter(h.id, "cid_a", "Hall router", NOW);
  assert.match(paired!.key, /^nr_[A-Za-z0-9_-]{20,64}$/);
  const raw = JSON.stringify(await sql.all("SELECT * FROM routers"));
  assert.ok(!raw.includes(paired!.key), "the key itself is never stored");
  assert.ok(raw.includes(await sha256(paired!.key)), "its SHA-256 is");
  const found = await store.routerByKey(paired!.key);
  assert.equal(found!.router.id, paired!.router.id);
  assert.equal(found!.hotspot.id, h.id);
  assert.equal(await store.routerByKey("nr_short"), null, "malformed keys are refused before any lookup");
  const nearMiss = paired!.key.slice(0, -1) + (paired!.key.endsWith("A") ? "B" : "A");
  assert.equal(await store.routerByKey(nearMiss), null, "a near-miss key finds nothing");
});

test("only the hotspot's owner can pair a router to it, and a hotspot holds up to the router cap", async () => {
  const { store } = fresh();
  const h = await store.addHotspot("cid_a", spot(), NOW);
  assert.equal(await store.addRouter(h.id, "cid_b", "stranger", NOW), null);
  for (let i = 0; i < MAX_ROUTERS_PER_HOTSPOT; i++) await store.addRouter(h.id, "cid_a", `r${i}`, NOW);
  await assert.rejects(store.addRouter(h.id, "cid_a", "extra", NOW), RangeError);
});

test("removing a hotspot stops its routers' keys, and only its owner can remove it", async () => {
  const { store } = fresh();
  const h = await store.addHotspot("cid_a", spot(), NOW);
  const r = await store.addRouter(h.id, "cid_a", "r", NOW);
  assert.equal(await store.removeHotspot(h.id, "cid_b"), false);
  assert.ok(await store.hotspot(h.id, "cid_a"), "still there after a refused removal");
  assert.equal(await store.removeHotspot(h.id, "cid_a"), true);
  assert.equal(await store.routerByKey(r!.key), null);
});

test("forgetting a person removes their data and leaves other people's untouched", async () => {
  const { sql, store } = fresh();
  const mine = await store.addHotspot("cid_a", spot(), NOW);
  const mineRouter = await store.addRouter(mine.id, "cid_a", "r", NOW);
  const theirs = await store.addHotspot("cid_b", spot({ name: "Other" }), NOW);
  await store.ensureAccount("cid_a", "GB", NOW);
  await store.ensureAccount("cid_b", "GB", NOW);
  await store.record("cid_a", "service", true, "p1", NOW);
  await store.record("cid_b", "service", true, "p1", NOW);

  await store.forget("cid_a");

  assert.equal(await store.hotspot(mine.id, "cid_a"), null);
  assert.equal(await store.routerByKey(mineRouter!.key), null);
  assert.deepEqual(await store.ledger("cid_a"), []);
  assert.equal(await sql.get("SELECT cid FROM accounts WHERE cid = ?", "cid_a"), undefined);
  assert.ok(await store.hotspot(theirs.id, "cid_b"), "another host's hotspot stays");
  assert.equal((await store.ledger("cid_b")).length, 1, "another person's ledger stays");
});

test("the export has no router keys or key hashes", async () => {
  const { store } = fresh();
  const h = await store.addHotspot("cid_a", spot(), NOW);
  const r = await store.addRouter(h.id, "cid_a", "r", NOW);
  await store.ensureAccount("cid_a", "GB", NOW);
  const raw = JSON.stringify(await store.export("cid_a"));
  assert.equal(raw.includes(r!.key), false);
  assert.equal(raw.includes(await sha256(r!.key)), false);
  assert.equal((await store.export("cid_a")).routers.length, 1, "the router itself is listed");
});

test("ensureAccount defaults the jurisdiction to OTHER and updates it when given", async () => {
  const { store } = fresh();
  assert.equal((await store.ensureAccount("cid_a", undefined, NOW)).jurisdiction, "OTHER");
  assert.equal((await store.ensureAccount("cid_a", "GB", NOW)).jurisdiction, "GB");
});

test("public discovery lists only active, unpaused hotspots, and marks live routers as verified", async () => {
  const { store } = fresh();
  const cell = geohash(51.5072, -0.1276, 4);
  const open = await store.addHotspot("cid_a", spot({ name: "Open" }), NOW);
  await store.updateHotspot(open.id, "cid_a", { active: true }, NOW);
  const live = await store.addHotspot("cid_a", spot({ name: "Live" }), NOW);
  await store.updateHotspot(live.id, "cid_a", { active: true }, NOW);
  const lr = await store.addRouter(live.id, "cid_a", "r", NOW);
  await store.routerSeen(lr!.router.id, { state: "sharing" }, NOW);
  const stale = await store.addHotspot("cid_a", spot({ name: "Stale" }), NOW);
  await store.updateHotspot(stale.id, "cid_a", { active: true }, NOW);
  await store.addRouter(stale.id, "cid_a", "never-seen", NOW);
  const paused = await store.addHotspot("cid_a", spot({ name: "Paused" }), NOW);
  await store.updateHotspot(paused.id, "cid_a", { active: true, pausedUntil: NOW + 3_600_000 }, NOW);
  await store.addHotspot("cid_a", spot({ name: "Inactive" }), NOW);

  const found = await store.nearby([cell], NOW);
  assert.deepEqual(found.map((h) => [h.name, h.verified]).sort(), [["Live", true], ["Open", false]]);
  assert.deepEqual(await store.nearby([geohash(-33.8688, 151.2093, 4)], NOW), [], "other cells are not searched");
});

test("the public view of a hotspot has no owner, location or limits", async () => {
  const { store } = fresh();
  const h = await store.addHotspot("cid_a", spot({ name: "Public" }), NOW);
  await store.updateHotspot(h.id, "cid_a", { active: true, note: "Ring the bell" }, NOW);
  const pub = await store.publicHotspot(h.id, NOW);
  assert.deepEqual(Object.keys(pub!).sort(), ["hours", "id", "kind", "name", "note", "pausedUntil", "ssid", "status", "verified"]);
  assert.equal(pub!.note, "Ring the bell");
  assert.equal(pub!.status, "sharing", "no routers paired: listed on the host's word");
  await store.addRouter(h.id, "cid_a", "never-seen", NOW);
  assert.equal((await store.publicHotspot(h.id, NOW))!.status, "quiet", "a paired router that is not live makes it quiet");
});

test("the retention sweep removes old rows even when nothing new is written", async () => {
  const { sql, store } = fresh();
  const DAY = 86_400_000;
  const h = await store.addHotspot("cid_a", spot(), NOW);
  await store.sweepRetention(NOW); // creates the tables; nothing to remove yet
  const old = NOW - 101 * DAY, recent = NOW - 1 * DAY;
  for (const hour of [old, recent]) {
    await sql.run("INSERT INTO quality_samples (hotspot, area, hour, session, down_mbps, up_mbps, latency_ms, ok) VALUES (?, ?, ?, ?, 1, 1, 1, 1)", h.id, "u4pruc", hour, `s${hour}`);
  }
  await sql.run("INSERT INTO problem_reports (hotspot, day, reason, n) VALUES (?, ?, ?, 1)", h.id, NOW - 40 * DAY, "slow");
  await sql.run("INSERT INTO problem_reports (hotspot, day, reason, n) VALUES (?, ?, ?, 1)", h.id, NOW - 10 * DAY, "slow");
  await sql.run("INSERT INTO router_days (router, started_at, last_at, used_mb) VALUES (?, ?, ?, 5)", "r_idle", NOW - 60 * DAY, NOW - 50 * DAY);
  await sql.run("INSERT INTO router_days (router, started_at, last_at, used_mb) VALUES (?, ?, ?, 5)", "r_open", NOW - 60 * DAY, NOW - 1 * DAY);

  await store.sweepRetention(NOW);

  const samples = (await sql.all("SELECT hour FROM quality_samples")).map((r) => Number(r.hour));
  assert.deepEqual(samples, [recent], "a measurement past 100 days is gone; a recent one stays");
  const reports = (await sql.all("SELECT day FROM problem_reports")).map((r) => Number(r.day));
  assert.deepEqual(reports, [NOW - 10 * DAY], "a report from before the 35-day window is gone");
  const routers = (await sql.all("SELECT router FROM router_days")).map((r) => r.router);
  assert.deepEqual(routers, ["r_open"], "a router idle for 35 days is gone; one still counting is kept");
});

test("guest quality samples keep a 5-character area and a hashed session, never the raw session", async () => {
  const { sql, store } = fresh();
  const h = await store.addHotspot("cid_a", spot(), NOW);
  assert.equal(await store.addQualitySample({ hotspot: "hs_missing", session: "s", ok: true }, NOW), false);
  assert.equal(await store.addQualitySample({ hotspot: h.id, session: "device-secret-1", downMbps: 20, ok: true }, NOW), true);
  const rows = await sql.all("SELECT area, session FROM quality_samples");
  assert.equal(rows[0].area, h.area.slice(0, 5));
  assert.equal(rows[0].session, await sha256("device-secret-1"));
  assert.ok(!JSON.stringify(rows).includes("device-secret-1"));
});

test("venue sessions are recorded only for business hotspots, and hashed", async () => {
  const { sql, store } = fresh();
  const home = await store.addHotspot("cid_a", spot({ kind: "home" }), NOW);
  const cafe = await store.addHotspot("cid_a", spot({ kind: "business", name: "Cafe" }), NOW);
  assert.equal(await store.addVenueSession(home.id, "guest-1", NOW), false);
  assert.equal(await store.addVenueSession(cafe.id, "guest-1", NOW), true);
  const raw = JSON.stringify(await sql.all("SELECT * FROM venue_sessions"));
  assert.ok(!raw.includes("guest-1"));
  assert.ok(raw.includes(await sha256("guest-1")));
});
