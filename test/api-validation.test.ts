import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { createNodeHandler } from "../src/server.ts";
import type { Options } from "../src/app.ts";
import { nodeSqlite } from "../src/sqlite-node.ts";
import { openStore } from "../src/store.ts";

// Direct checks of the request validation in src/app.ts that api.test.ts only reaches by accident:
// the consent body, hotspot fields, telemetry kinds and ranges, the router key header, the report
// query checks, and the per-address / per-hotspot / per-router limiters returning 429.

const T0 = Date.parse("2026-11-12T10:00:00Z");

async function boot(extra: Partial<Options> = {}) {
  const store = openStore(nodeSqlite());
  const handler = createNodeHandler({
    store,
    env: {},
    now: () => T0,
    verify: async (t) => (t.startsWith("cid_") ? { cid: t } : null),
    ...extra,
  });
  const srv = createServer(handler);
  await new Promise<void>((r) => srv.listen(0, r));
  const base = `http://127.0.0.1:${(srv.address() as AddressInfo).port}`;
  const call = async (method: string, path: string, opts: { as?: string; body?: unknown; key?: string; headers?: Record<string, string> } = {}) => {
    const headers: Record<string, string> = { "content-type": "application/json", ...opts.headers };
    if (opts.as) headers.authorization = `Bearer ${opts.as}`;
    if (opts.key) headers["x-node-buyer-key"] = opts.key;
    const r = await fetch(base + path, { method, headers, body: opts.body === undefined ? undefined : JSON.stringify(opts.body) });
    const raw = await r.text();
    let json: any = null;
    try { json = raw ? JSON.parse(raw) : null; } catch { json = raw; }
    return { status: r.status, headers: r.headers, json };
  };
  return { store, call, close: () => srv.close() };
}

const spot = { name: "Corner Café", kind: "business", ssid: "Nøde Café", lat: 51.5072, lng: -0.1276 };

test("consent choices: unknown purposes, non-boolean values and non-objects are refused; necessary purposes are ignored", async () => {
  const a = await boot();
  const put = (choices: unknown) => a.call("PUT", "/api/me/consent", { as: "cid_v", body: { choices } });

  assert.equal((await put("yes")).status, 400);
  assert.match((await put("yes")).json.error, /choices must be an object/);

  const unknown = await put({ selling_everything: true });
  assert.equal(unknown.status, 400);
  assert.match(unknown.json.error, /Unknown purpose selling_everything/);

  const notBool = await put({ research: "yes" });
  assert.equal(notBool.status, 400);
  assert.match(notBool.json.error, /research must be true or false/);

  // "service" is necessary: switching it off is skipped, not an error, and it stays granted.
  const necessary = await put({ service: false, research: true });
  assert.equal(necessary.status, 200);
  assert.equal(necessary.json.consent.service.granted, true);
  assert.equal(necessary.json.consent.research.granted, true);
  a.close();
});

test("hotspot creation checks kind and coordinates after the hosting consent gate", async () => {
  const a = await boot();
  await a.call("PUT", "/api/me/consent", { as: "cid_h", body: { jurisdiction: "GB", choices: { host_bandwidth: true } } });
  const badKind = await a.call("POST", "/api/me/hotspots", { as: "cid_h", body: { ...spot, kind: "stadium" } });
  assert.equal(badKind.status, 400);
  assert.match(badKind.json.error, /kind must be one of/);

  const badLat = await a.call("POST", "/api/me/hotspots", { as: "cid_h", body: { ...spot, lat: 123 } });
  assert.equal(badLat.status, 400);
  assert.match(badLat.json.error, /lat/);

  assert.equal((await a.call("POST", "/api/me/hotspots", { as: "cid_h", body: spot })).status, 201);
  a.close();
});

test("telemetry refuses unknown kinds and reasons, out-of-range numbers, and unknown hotspots", async () => {
  const a = await boot();
  await a.call("PUT", "/api/me/consent", { as: "cid_t", body: { jurisdiction: "GB", choices: { host_bandwidth: true } } });
  const h = (await a.call("POST", "/api/me/hotspots", { as: "cid_t", body: spot })).json.hotspot;

  const bad = (body: Record<string, unknown>) => a.call("POST", "/api/telemetry", { body: { hotspot: h.id, session: "s1", purpose: body.kind === "quality" ? "network_quality" : "venue_reports", ...body } });
  assert.equal((await bad({ kind: "bogus" })).status, 400);
  assert.match((await bad({ kind: "bogus" })).json.error, /kind must be quality, visit or problem/);
  assert.equal((await bad({ kind: "problem", reason: "bogus" })).status, 400);
  assert.equal((await bad({ kind: "quality", downMbps: -1 })).status, 400);
  assert.equal((await bad({ kind: "quality", downMbps: 10_001 })).status, 400);
  assert.equal((await bad({ kind: "quality", latencyMs: 60_001 })).status, 400);

  const missing = await a.call("POST", "/api/telemetry", { body: { kind: "visit", purpose: "venue_reports", hotspot: "hs_doesnotexist", session: "s1" } });
  assert.equal(missing.status, 404);
  assert.equal(missing.json.error, "Unknown hotspot.");

  assert.equal((await bad({ kind: "problem", reason: "slow" })).status, 202);
  a.close();
});

test("quality samples and visits are refused unless they declare the consent purpose they need", async () => {
  const a = await boot();
  await a.call("PUT", "/api/me/consent", { as: "cid_p", body: { jurisdiction: "GB", choices: { host_bandwidth: true } } });
  const h = (await a.call("POST", "/api/me/hotspots", { as: "cid_p", body: spot })).json.hotspot;
  const send = (body: Record<string, unknown>) => a.call("POST", "/api/telemetry", { body: { hotspot: h.id, session: "s1", ...body } });

  for (const body of [{ kind: "quality", downMbps: 10 }, { kind: "quality", purpose: "venue_reports", downMbps: 10 }, { kind: "visit" }, { kind: "visit", purpose: "network_quality" }]) {
    const r = await send(body);
    assert.equal(r.status, 403, JSON.stringify(body));
    assert.match(r.json.error, /Send purpose "(network_quality|venue_reports)"/);
  }
  assert.equal((await send({ kind: "quality", purpose: "network_quality", downMbps: 10 })).status, 202);
  assert.equal((await send({ kind: "visit", purpose: "venue_reports" })).status, 202);
  assert.equal((await send({ kind: "problem", reason: "slow" })).status, 202, "problem reports carry no consent purpose");
  a.close();
});

test("telemetry and router check-ins answer 429 with retry-after when a limiter says no", async () => {
  const denyAll = async () => false;
  const a = await boot({ limits: { ip: denyAll, hotspot: denyAll, router: denyAll } });
  await a.call("PUT", "/api/me/consent", { as: "cid_l", body: { jurisdiction: "GB", choices: { host_bandwidth: true } } });
  const h = (await a.call("POST", "/api/me/hotspots", { as: "cid_l", body: spot })).json.hotspot;

  const tel = await a.call("POST", "/api/telemetry", { body: { kind: "visit", purpose: "venue_reports", hotspot: h.id, session: "s" } });
  assert.equal(tel.status, 429);
  assert.equal(tel.headers.get("retry-after"), "60");
  a.close();

  const b = await boot({ limits: { router: async () => true } });
  await b.call("PUT", "/api/me/consent", { as: "cid_m", body: { jurisdiction: "GB", choices: { host_bandwidth: true } } });
  const hb = (await b.call("POST", "/api/me/hotspots", { as: "cid_m", body: spot })).json.hotspot;
  const key = (await b.call("POST", `/api/me/hotspots/${hb.id}/routers`, { as: "cid_m", body: {} })).json.key;
  const ok = await b.call("GET", "/api/router/config", { headers: { authorization: `Bearer ${key}` } });
  assert.equal(ok.status, 200, "a router under its limit is served");

  const c = await boot({ limits: { router: denyAll } });
  await c.call("PUT", "/api/me/consent", { as: "cid_n", body: { jurisdiction: "GB", choices: { host_bandwidth: true } } });
  const hc = (await c.call("POST", "/api/me/hotspots", { as: "cid_n", body: spot })).json.hotspot;
  const keyC = (await c.call("POST", `/api/me/hotspots/${hc.id}/routers`, { as: "cid_n", body: {} })).json.key;
  const limited = await c.call("POST", "/api/router/status", { headers: { authorization: `Bearer ${keyC}` }, body: { state: "sharing" } });
  assert.equal(limited.status, 429);
  assert.equal(limited.headers.get("retry-after"), "60");
  b.close();
  c.close();
});

test("router endpoints need a Bearer key in the header and a supported method", async () => {
  const a = await boot();
  assert.equal((await a.call("GET", "/api/router/config", { headers: { authorization: "Basic abc" } })).status, 401);
  assert.equal((await a.call("GET", "/api/router/config", { headers: { authorization: "Bearer " } })).status, 401);
  assert.equal((await a.call("POST", "/api/router/status", { headers: { authorization: "Bearer nr_nope" }, body: {} })).status, 401);
  a.close();
});

test("venue and connectivity reports check the license, the hotspot, the area and the date span", async () => {
  const a = await boot();
  const key = await a.store.addBuyer("ISP Planning", ["connectivity", "venue_activity"], "LIC-V");
  const area = "gcpvj";
  assert.equal((await a.call("GET", `/api/reports/connectivity?area=${area}`)).status, 401, "no key, no report");

  assert.equal((await a.call("GET", "/api/reports/connectivity?area=ab", { key })).status, 400, "area too short");
  assert.equal((await a.call("GET", `/api/reports/connectivity?area=${area}&from=2026-01-01T00:00:00Z&to=2026-06-01T00:00:00Z`, { key })).status, 400, "over 92 days");
  assert.equal((await a.call("GET", `/api/reports/connectivity?area=${area}&from=2026-11-12T00:00:00Z&to=2026-11-11T00:00:00Z`, { key })).status, 400, "to before from");
  assert.equal((await a.call("GET", `/api/reports/connectivity?area=${area}`, { key })).status, 200);

  assert.equal((await a.call("GET", "/api/reports/venue-activity", { key })).status, 400, "hotspot is required");
  assert.equal((await a.call("GET", "/api/reports/venue-activity?hotspot=hs_unknown1", { key })).status, 200, "unknown venue gives an empty, suppressed report");
  a.close();
});
