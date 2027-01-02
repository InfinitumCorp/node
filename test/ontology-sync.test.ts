// Real-data sync (src/ontology/sync.ts): the product's own hotspots, routers and quality samples mirrored
// into ontology objects, and the admin sync tool on the HTTP/agent surface.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { createNodeHandler } from "../src/server.ts";
import { nodeSqlite } from "../src/sqlite-node.ts";
import { openStore, sha256 } from "../src/store.ts";
import { OntologyStore } from "../src/ontology/store.ts";
import { domainReadScope, openDomain } from "../src/ontology/domain.ts";
import { createOntologyApi, keyPrincipals } from "../src/ontology/api.ts";
import { syncProductData, tenantIdForOwner } from "../src/ontology/sync.ts";

const OWNER = "cid_owner_sync_1";
const OTHER = "cid_owner_sync_2";
const NOW = 1_795_000_000_000;
const HOUR = 3_600_000;

async function seedProduct() {
  const sql = nodeSqlite();
  const product = openStore(sql);
  const hs = await product.addHotspot(OWNER, { name: "Cafe", kind: "business", ssid: "CafeWiFi", lat: 55.75, lng: 37.62 }, NOW);
  await product.updateHotspot(hs.id, OWNER, { active: true }, NOW);
  const added = await product.addRouter(hs.id, OWNER, "gw-1", NOW);
  assert.ok(added);
  await product.routerSeen(added.router.id, { state: "sharing" }, NOW + 1000);
  assert.equal(await product.addQualitySample({ hotspot: hs.id, session: "guest-1", latencyMs: 25, ok: true }, NOW + 5000), true);
  assert.equal(await product.addQualitySample({ hotspot: hs.id, session: "guest-2", ok: false }, NOW + HOUR + 5000), true);
  // A hotspot without routers (venue Wi-Fi) for a second owner.
  const venue = await product.addHotspot(OTHER, { name: "Hall", kind: "home", ssid: "HallNet", lat: 56.0, lng: 38.0 }, NOW);
  await product.updateHotspot(venue.id, OTHER, { active: true }, NOW);
  return { sql, product, hs, router: added.router, key: added.key, venue };
}

test("sync: product rows become Tenant/Node/HealthCheck objects and links, without leaking keys or owner ids", async () => {
  const { sql, hs, router, key, venue } = await seedProduct();
  const domain = await openDomain((r) => new OntologyStore(r, sql, () => NOW + 10_000));
  const s = domain.store;

  const report = await syncProductData({ sql, store: s, now: NOW + 10_000 });
  assert.equal(report.tenants, 2);
  assert.equal(report.nodes, 3); // 2 hotspots (host) + 1 router (gateway)
  assert.equal(report.healthChecks, 2);
  assert.equal(report.links, 2 + 1 + 2); // tenant->hotspots/routers + checked_by
  assert.equal(report.pruned, 0);

  const tid = await tenantIdForOwner(OWNER);
  assert.match(tid, /^tn_[0-9a-f]{16}$/);
  assert.ok(!tid.includes(OWNER));
  assert.equal(await tenantIdForOwner(OWNER), tid, "stable pseudonym");
  assert.notEqual(await tenantIdForOwner(OTHER), tid);

  const host = await s.getObject("Node", hs.id);
  assert.equal(host?.data.kind, "host");
  assert.equal(host?.data.state, "online");
  assert.equal(host?.data.tenant_id, tid);
  assert.ok(String(host?.data.area).length <= 5);
  const gw = await s.getObject("Node", router.id);
  assert.equal(gw?.data.kind, "gateway");
  assert.equal(gw?.data.state, "online");
  assert.equal(gw?.data.registered_at, NOW);
  assert.equal((await s.getObject("Node", venue.id))?.data.tenant_id, await tenantIdForOwner(OTHER));
  assert.ok(await s.getObject("Tenant", tid));

  // Tenant -> Nodes and Node -> HealthChecks traversal.
  const owned = await s.neighbours("Tenant", tid, { linkTypeId: "Tenant-owns-Node" });
  assert.deepEqual(owned.map((n) => n.object.pk).sort(), [hs.id, router.id].sort());
  const checks = await s.neighbours("Node", hs.id, { linkTypeId: "Node-checked_by-HealthCheck" });
  assert.equal(checks.length, 2);
  const hcs = await s.search("HealthCheck", { where: { node_id: hs.id }, orderBy: "at" });
  assert.deepEqual(hcs.map((h) => h.data.ok), [true, false]);
  assert.equal(hcs[0].data.latency_ms, 25);
  assert.equal(hcs[1].data.latency_ms, undefined);

  // The router key and its hash are nowhere in the ontology.
  const dump = JSON.stringify({
    nodes: await s.search("Node", { limit: 1000 }), checks: hcs, tenants: await s.search("Tenant", { limit: 1000 }),
    links: await s.listLinks("Tenant-owns-Node"),
  });
  assert.ok(!dump.includes(key));
  assert.ok(!dump.includes(await sha256(key)));
  assert.ok(!dump.includes("key_hash"));
  assert.ok(!dump.includes(OWNER));
});

test("sync: idempotent, windowed and prunes stale health checks", async () => {
  const { sql, product, hs } = await seedProduct();
  const domain = await openDomain((r) => new OntologyStore(r, sql, () => NOW + 10_000));
  const s = domain.store;
  // An old sample outside the default 7-day window, and a stale HealthCheck left from an earlier run.
  assert.equal(await product.addQualitySample({ hotspot: hs.id, session: "guest-old", latencyMs: 99, ok: true }, NOW - 10 * 86_400_000), true);
  await s.putObject("HealthCheck", { id: "hc_stale", node_id: hs.id, at: NOW - 30 * 86_400_000, ok: true });

  const first = await syncProductData({ sql, store: s, now: NOW + 10_000 });
  assert.equal(first.healthChecks, 2, "sample outside the window is not mirrored");
  assert.equal(first.pruned, 1);
  assert.equal(await s.getObject("HealthCheck", "hc_stale"), undefined);
  const nodesAfterFirst = (await s.search("Node", { limit: 1000 })).length;
  const linksAfterFirst = (await s.listLinks("Node-checked_by-HealthCheck")).length;

  const second = await syncProductData({ sql, store: s, now: NOW + 20_000 });
  assert.equal(second.tenants, 2);
  assert.equal(second.nodes, 3);
  assert.equal(second.healthChecks, 2);
  assert.equal(second.pruned, 0);
  assert.equal((await s.search("Node", { limit: 1000 })).length, nodesAfterFirst);
  assert.equal((await s.listLinks("Node-checked_by-HealthCheck")).length, linksAfterFirst);
  assert.equal((await s.search("HealthCheck", { limit: 1000 })).length, 2);
});

test("sync: keeps a governed drain and reflects a paused hotspot as offline", async () => {
  const { sql, product, hs, router } = await seedProduct();
  const domain = await openDomain((r) => new OntologyStore(r, sql, () => NOW + 10_000));
  const s = domain.store;
  const admin = { id: "u:admin", roles: ["admin"] };
  await syncProductData({ sql, store: s, now: NOW + 10_000 });

  const drained = await domain.actions.invoke(admin, "drain_node", { id: router.id }, { dryRun: false });
  assert.equal(drained.outcome, "committed");
  await product.routerSeen(router.id, { state: "sharing" }, NOW + 20_000);
  await product.updateHotspot(hs.id, OWNER, { pausedUntil: NOW + 3 * HOUR }, NOW + 20_000);

  await syncProductData({ sql, store: s, now: NOW + 30_000 });
  assert.equal((await s.getObject("Node", router.id))?.data.state, "draining", "sync does not undo drain_node");
  assert.equal((await s.getObject("Node", hs.id))?.data.state, "offline", "paused hotspot is offline");
});

test("api: only an admin can sync, and synced rows honour the tenant read scope", async () => {
  const { sql, product, hs, router } = await seedProduct();
  const domain = await openDomain((r) => new OntologyStore(r, sql, () => NOW + 10_000));
  const KEYS = { admin: "sync-admin-key-1", own: "sync-own-key-1", other: "sync-other-key-1" };
  const tid = await tenantIdForOwner(OWNER);
  const config = {
    [await sha256(KEYS.admin)]: { id: "u:admin", roles: ["admin"] },
    [await sha256(KEYS.own)]: { id: "u:own", roles: ["viewer"], attrs: { tenant_id: tid } },
    [await sha256(KEYS.other)]: { id: "u:other", roles: ["viewer"], attrs: { tenant_id: "tn_0000000000000000" } },
  };
  const ontology = createOntologyApi({ domain, principal: keyPrincipals(JSON.stringify(config)), readScope: domainReadScope });
  const handler = createNodeHandler({ store: product, env: {}, ontology, verify: async () => null });
  const srv = createServer(handler);
  await new Promise<void>((r) => srv.listen(0, r));
  const base = `http://127.0.0.1:${(srv.address() as AddressInfo).port}`;
  const call = async (method: string, path: string, key?: string, body?: unknown) => {
    const headers: Record<string, string> = { "content-type": "application/json" };
    if (key) headers["x-node-ontology-key"] = key;
    const r = await fetch(base + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
    const text = await r.text();
    return { status: r.status, json: (text ? JSON.parse(text) : null) as any };
  };
  try {
    assert.equal((await call("POST", "/api/ontology/sync", KEYS.own, {})).status, 403);
    assert.equal((await call("POST", "/api/ontology/sync", undefined, {})).status, 401);

    const toolsOwn = await call("GET", "/api/ontology/tools", KEYS.own);
    assert.ok(!toolsOwn.json.tools.some((t: { name: string }) => t.name === "ontology_sync_product"));
    const toolsAdmin = await call("GET", "/api/ontology/tools", KEYS.admin);
    const syncTool = toolsAdmin.json.tools.find((t: { name: string }) => t.name === "ontology_sync_product");
    assert.ok(syncTool);
    assert.equal(syncTool.annotations.readOnlyHint, false);

    const synced = await call("POST", "/api/ontology/sync", KEYS.admin, { sinceDays: 7 });
    assert.equal(synced.status, 200);
    assert.equal(synced.json.nodes, 3);
    assert.equal(synced.json.healthChecks, 2);
    assert.equal((await call("POST", "/api/ontology/sync", KEYS.admin, { sinceDays: 0 })).status, 400);

    const ownNodes = await call("POST", "/api/ontology/objects/Node/search", KEYS.own, {});
    assert.deepEqual(ownNodes.json.objects.map((o: { pk: string }) => o.pk).sort(), [hs.id, router.id].sort());
    const otherNodes = await call("POST", "/api/ontology/objects/Node/search", KEYS.other, {});
    assert.equal(otherNodes.json.objects.length, 0);
    assert.equal((await call("GET", `/api/ontology/objects/Node/${router.id}`, KEYS.other)).status, 404);
    const metric = await call("POST", "/api/ontology/metrics/node_count", KEYS.own, {});
    assert.equal(metric.json.rows[0].value, 2);
    const uptime = await call("POST", "/api/ontology/metrics/uptime", KEYS.own, {});
    assert.equal(uptime.json.rows[0].value, 0.5);
    const byKind = await call("POST", "/api/ontology/metrics/node_count", KEYS.own, { groupBy: ["kind"] });
    assert.equal(byKind.status, 200);
    const kinds = Object.fromEntries(byKind.json.rows.map((r: any) => [r.group.kind, r.value]));
    assert.deepEqual(kinds, { host: 1, gateway: 1 });
    const otherKind = await call("POST", "/api/ontology/metrics/node_count", KEYS.other, { groupBy: ["kind"] });
    assert.deepEqual(otherKind.json.rows.filter((r: any) => r.value > 0), []);
  } finally {
    srv.close();
  }
});

test("api: ontology_summary is admin-only and reports counts and a verified audit chain", async () => {
  const { sql, product, router } = await seedProduct();
  const domain = await openDomain((r) => new OntologyStore(r, sql, () => NOW + 10_000));
  const KEYS = { admin: "sum-admin-key-1", viewer: "sum-viewer-key-1" };
  const config = {
    [await sha256(KEYS.admin)]: { id: "u:admin", roles: ["admin"] },
    [await sha256(KEYS.viewer)]: { id: "u:viewer", roles: ["viewer"] },
  };
  const ontology = createOntologyApi({ domain, principal: keyPrincipals(JSON.stringify(config)), readScope: domainReadScope });
  const srv = createServer(createNodeHandler({ store: product, env: {}, ontology, verify: async () => null }));
  await new Promise<void>((r) => srv.listen(0, r));
  const base = `http://127.0.0.1:${(srv.address() as AddressInfo).port}`;
  const get = async (key?: string) => {
    const r = await fetch(`${base}/api/ontology/summary`, { headers: key ? { "x-node-ontology-key": key } : {} });
    return { status: r.status, json: (await r.json()) as any };
  };
  try {
    assert.equal((await get()).status, 401);
    assert.equal((await get(KEYS.viewer)).status, 403);
    await syncProductData({ sql, store: domain.store, now: NOW + 10_000 });
    const drained = await domain.actions.invoke({ id: "u:admin", roles: ["admin"] }, "drain_node", { id: router.id }, { dryRun: false });
    assert.equal(drained.outcome, "committed");
    const r = await get(KEYS.admin);
    assert.equal(r.status, 200);
    assert.equal(r.json.objects.Node, 3);
    assert.equal(r.json.objects.HealthCheck, 2);
    assert.equal(r.json.objects.Peer, 0);
    assert.equal(r.json.links["Node-checked_by-HealthCheck"], 2);
    assert.equal(r.json.audit.entries, 1);
    assert.equal(r.json.audit.lastSeq, 1);
    assert.equal(r.json.audit.chain.ok, true);
  } finally {
    srv.close();
  }
});

test("sync: since is clamped to the max window and a non-finite since falls back to the default", async () => {
  const { sql } = await seedProduct();
  const store = (await openDomain((r) => new OntologyStore(r, sql, () => NOW + HOUR))).store;
  const DAY = 86_400_000;
  const far = await syncProductData({ sql, store, now: NOW + HOUR, since: 0 });
  assert.equal(far.since, NOW + HOUR - 90 * DAY);
  const nan = await syncProductData({ sql, store, now: NOW + HOUR, since: Number.NaN });
  assert.equal(nan.since, NOW + HOUR - 7 * DAY);
  const future = await syncProductData({ sql, store, now: NOW + HOUR, since: NOW + 10 * DAY });
  assert.equal(future.since, NOW + HOUR);
});

test("sync: maxSamples caps mirrored samples to the latest ones and pruning handles more than one page of stale checks", async () => {
  const { sql, hs } = await seedProduct();
  const domain = await openDomain((r) => new OntologyStore(r, sql, () => NOW + 10_000));
  const s = domain.store;
  for (let i = 0; i < 1105; i++) {
    await s.putObject("HealthCheck", { id: `hc_old_${i}`, node_id: hs.id, at: NOW - 30 * 86_400_000 + i, ok: true });
  }
  const report = await syncProductData({ sql, store: s, now: NOW + 10_000, maxSamples: 1 });
  assert.equal(report.healthChecks, 1, "only the latest sample is mirrored");
  assert.equal(report.pruned, 1105, "every stale check is pruned across pages");
  assert.equal((await s.search("HealthCheck", { limit: 2000 })).length, 1);
});
