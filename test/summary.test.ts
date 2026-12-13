import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { createNodeHandler } from "../src/server.ts";
import { nodeSqlite } from "../src/sqlite-node.ts";
import { PROBLEM_FLOOR, openStore } from "../src/store.ts";
import { firstOfLastDays } from "../src/privacy.ts";

// Problem reports are kept per UTC day, so "the last 7 days" is today plus the 6 days before it.
// Guest data on the summary is the router-days whose last report falls within the past 168 hours.

const H = 3_600_000;
const DAY = 86_400_000;
const D0 = Date.parse("2026-12-01T00:00:00Z");

async function boot() {
  const store = openStore(nodeSqlite());
  await store.ensureAccount("cid_h", "GB", D0);
  const add = (name: string) => store.addHotspot("cid_h", { name, kind: "home", ssid: name, lat: 51.5, lng: -0.12 }, D0);
  const one = await add("One");
  const two = await add("Two");
  let clock = D0;
  const srv = createServer(createNodeHandler({ store, env: {}, now: () => clock, verify: async (t) => (t.startsWith("cid_") ? { cid: t } : null) }));
  await new Promise<void>((r) => srv.listen(0, r));
  const base = `http://127.0.0.1:${(srv.address() as AddressInfo).port}`;
  const get = async (path: string) => {
    const r = await fetch(base + path, { headers: { authorization: "Bearer cid_h" } });
    assert.equal(r.status, 200);
    return (await r.json()) as any;
  };
  return { store, one, two, get, close: () => srv.close(), set: (ms: number) => (clock = ms) };
}

test("firstOfLastDays is the start of the earliest of N calendar days, today included", () => {
  for (const now of [D0, D0 + 1, D0 + 12 * H, D0 + DAY - 1]) {
    assert.equal(firstOfLastDays(now), D0 - 6 * DAY);
    assert.equal(firstOfLastDays(now, 1), D0);
  }
});

test("problem reports count for 7 calendar days, not 8, on the hotspot card and the summary", async () => {
  const a = await boot();
  for (const s of ["x", "y"]) await a.store.addProblem(a.one.id, s, "slow", D0 + 23 * H);
  const seen = async () => ({
    card: (await a.get(`/api/me/hotspots/${a.one.id}/problems`)).problems.slow,
    summary: (await a.get("/api/me/summary")).problems,
  });
  a.set(D0 + 7 * DAY - 1); // 7th day, last millisecond
  assert.deepEqual(await seen(), { card: 2, summary: 2 });
  a.set(D0 + 7 * DAY); // 8th day
  assert.deepEqual(await seen(), { card: 0, summary: 0 });
  a.close();
});

test("the summary adds problems across hotspots, applying the floor to each hotspot and reason", async () => {
  const a = await boot();
  assert.equal(PROBLEM_FLOOR, 2);
  // One "slow" at each hotspot: neither reaches the floor on its own.
  await a.store.addProblem(a.one.id, "x", "slow", D0);
  await a.store.addProblem(a.two.id, "x", "slow", D0);
  assert.equal((await a.get("/api/me/summary")).problems, 0);
  // Two days of one report each add up to the floor.
  await a.store.addProblem(a.one.id, "x", "slow", D0 + DAY);
  for (const s of ["x", "y", "z"]) await a.store.addProblem(a.two.id, s, "no_internet", D0 + DAY);
  a.set(D0 + DAY);
  assert.equal((await a.get("/api/me/summary")).problems, 5);
  a.close();
});

test("the summary's guest data covers router-days last reported within 168 hours", async () => {
  const a = await boot();
  const paired = (await a.store.addRouter(a.one.id, "cid_h", "r1", D0))!;
  await a.store.routerSeen(paired.router.id, { state: "sharing", usedMb: 300 }, D0);
  a.set(D0 + 7 * DAY);
  assert.equal((await a.get("/api/me/summary")).sharedMb, 300);
  a.set(D0 + 7 * DAY + 1);
  const s = await a.get("/api/me/summary");
  assert.equal(s.sharedMb, 0);
  assert.equal(s.liveRouters, 0);
  a.close();
});
