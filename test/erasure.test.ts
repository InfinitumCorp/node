import { test } from "node:test";
import assert from "node:assert/strict";
import { nodeSqlite } from "../src/sqlite-node.ts";
import { openStore } from "../src/store.ts";

const DAY = 86_400_000;
const NOW = Date.parse("2026-12-13T12:00:00Z");

/** A person with something in every table that can be tied to them. */
async function person(store: ReturnType<typeof openStore>, cid: string) {
  await store.ensureAccount(cid, "EU", NOW);
  await store.record(cid, "host_bandwidth", true, "test", NOW);
  const h = await store.addHotspot(cid, { name: "Cafe", kind: "business", ssid: "Node", lat: 55.75, lng: 37.61 }, NOW);
  await store.updateHotspot(h.id, cid, { active: true, note: "Ask at the bar" }, NOW);
  await store.updateHotspot(h.id, cid, { pausedUntil: NOW + DAY }, NOW);
  const { router } = (await store.addRouter(h.id, cid, "Window", NOW))!;
  // Ten router-days, a day apart. The figure falls from report to report, so each one starts a new day.
  for (let i = 9; i >= 0; i--) await store.routerSeen(router.id, { state: "sharing", usedMb: 100 + i }, NOW - i * DAY);
  await store.addProblem(h.id, `guest-${cid}`, "slow", NOW);
  await store.addVenueSession(h.id, `guest-${cid}`, NOW);
  await store.addQualitySample({ hotspot: h.id, session: `guest-${cid}`, downMbps: 5, ok: true }, NOW);
  return { cid, hotspot: h.id, router: router.id };
}

async function setup() {
  const sql = nodeSqlite(":memory:");
  const store = openStore(sql);
  await store.init();
  const a = await person(store, "cid_a");
  const b = await person(store, "cid_b");
  return { sql, store, a, b };
}

/** Rows per table that mention any of `ids` in any column. Reads the schema, so new tables are covered. */
async function mentions(sql: ReturnType<typeof nodeSqlite>, ids: string[]) {
  const out: Record<string, number> = {};
  for (const t of await sql.all<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name")) {
    const n = (await sql.all(`SELECT * FROM ${t.name}`)).filter((r) => Object.values(r).some((v) => ids.includes(String(v)))).length;
    if (n) out[t.name] = n;
  }
  return out;
}

test("the data export carries every stored router-day; the app's router list stays at a week", async () => {
  const { store, a } = await setup();
  const shown = (await store.routers(a.hotspot, a.cid))[0]!.days!;
  assert.equal(shown.length, 7);
  const data = await store.export(a.cid);
  assert.deepEqual(data.routers[0]!.days!.map((d) => d.usedMb), [100, 101, 102, 103, 104, 105, 106, 107, 108, 109]);
  assert.ok(!JSON.stringify(data).includes("cid_b"));
});

test("erasing a person leaves only anonymous speed samples, and nothing of anyone else is touched", async () => {
  const { sql, store, a, b } = await setup();
  const ids = (p: typeof a) => [p.cid, p.hotspot, p.router];
  const before = await mentions(sql, ids(b));
  for (const t of ["accounts", "consent_ledger", "hotspots", "routers", "router_days", "hotspot_pauses", "hotspot_notes", "problem_seen", "problem_reports", "venue_sessions", "quality_samples"]) {
    assert.ok(before[t], `the fixture fills ${t}`);
  }
  await store.forget(a.cid);
  assert.deepEqual(await mentions(sql, ids(a)), { quality_samples: 1 });
  assert.deepEqual(await mentions(sql, ids(b)), before);
});

test("removing one hotspot drops everything tied to it but keeps the account and its consents", async () => {
  const { sql, store, a, b } = await setup();
  const before = await mentions(sql, [b.cid, b.hotspot, b.router]);
  assert.equal(await store.removeHotspot(a.hotspot, b.cid), false, "only the owner can");
  assert.equal(await store.removeHotspot(a.hotspot, a.cid), true);
  assert.deepEqual(await mentions(sql, [a.hotspot, a.router]), { quality_samples: 1 });
  assert.deepEqual(await mentions(sql, [a.cid]), { accounts: 1, consent_ledger: 1 });
  assert.deepEqual(await mentions(sql, [b.cid, b.hotspot, b.router]), before);
});
