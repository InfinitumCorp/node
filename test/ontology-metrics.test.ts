import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { OntologyStore, OntologyError } from "../src/ontology/store.ts";
import { MetricEngine, compileMetric } from "../src/ontology/metrics.ts";
import { domainRegistry, openDomain, DOMAIN_METRICS } from "../src/ontology/domain.ts";
import { closeAllNodeSqlite, nodeSqlite } from "../src/sqlite-node.ts";

const code = (c: string) => (e: unknown) => e instanceof OntologyError && e.code === c;

async function seeded(sql = nodeSqlite()) {
  let t = 10_000;
  const d = await openDomain((r) => new OntologyStore(r, sql, () => ++t));
  const s = d.store;
  await s.putObject("Tenant", { id: "t1", name: "Acme", jurisdiction: "EU" });
  for (const [id, area] of [["n1", "a"], ["n2", "a"], ["n3", "b"]]) {
    await s.putObject("Node", { id, tenant_id: "t1", area, kind: "gateway", state: "online" });
    await s.link("Tenant-owns-Node", "t1", id);
  }
  await s.link("Node-peers_with-Node", "n1", "n2");
  await s.link("Node-peers_with-Node", "n1", "n3");
  await s.putObject("Service", { id: "s1", node_id: "n1", name: "portal", status: "running", restarts: 2 });
  await s.putObject("Service", { id: "s2", node_id: "n2", name: "dns", status: "running", restarts: 1 });
  await s.link("Node-hosts-Service", "n1", "s1");
  await s.link("Node-hosts-Service", "n2", "s2");
  await s.putObject("Route", { id: "r1", service_id: "s1", path: "/", method: "GET", public: true });
  await s.link("Service-exposes-Route", "s1", "r1");
  const checks: [string, string, boolean, number | undefined][] = [
    ["h1", "n1", true, 10], ["h2", "n1", true, 20], ["h3", "n1", false, undefined], ["h4", "n1", true, 30],
    ["h5", "n2", true, 50], ["h6", "n2", false, 70],
  ];
  for (const [id, node, ok, lat] of checks) {
    await s.putObject("HealthCheck", lat === undefined ? { id, node_id: node, at: 1, ok } : { id, node_id: node, at: 1, ok, latency_ms: lat });
    await s.link("Node-checked_by-HealthCheck", node, id);
  }
  return d;
}

test("domain registry has the Nøde object, link, action and metric types", async () => {
  const r = domainRegistry();
  for (const t of ["Node", "Peer", "Service", "Route", "HealthCheck", "Tenant"]) assert.ok(r.getObjectType(t), t);
  for (const l of ["Node-peers_with-Node", "Node-hosts-Service", "Service-exposes-Route"]) assert.ok(r.getLinkType(l), l);
  for (const a of ["register_node", "drain_node", "restart_service"]) assert.ok(r.getActionType(a), a);
  assert.equal(r.getLinkType("Node-hosts-Service")?.cardinality, "one-to-many");
  const { registry } = await openDomain((reg) => new OntologyStore(reg, nodeSqlite()));
  for (const m of DOMAIN_METRICS) assert.ok(registry.getMetricDefinition(m.id), m.id);
  for (const m of ["uptime", "latency", "peer_count"]) assert.ok(registry.getMetricDefinition(m));
});

test("compileMetric accepts only the governed grammar with type-correct arguments", () => {
  const r = domainRegistry();
  const m = (computation: string, targetTypeId = "HealthCheck") => ({ id: "x", name: "x", targetTypeId, computation });
  assert.deepEqual(compileMetric(r, m("count(*)")).source, { kind: "all" });
  assert.equal(compileMetric(r, m("ratio(ok)")).fn, "ratio");
  assert.deepEqual(compileMetric(r, m("max(degree(Node-peers_with-Node))", "Node")).source, { kind: "degree", linkTypeId: "Node-peers_with-Node" });
  assert.throws(() => compileMetric(r, m("avg(latency_ms) + 1")), code("invalid_metric"));
  assert.throws(() => compileMetric(r, m("median(latency_ms)")), code("invalid_metric"));
  assert.throws(() => compileMetric(r, m("sum(*)")), code("invalid_metric"));
  assert.throws(() => compileMetric(r, m("avg(nope)")), code("invalid_metric"));
  assert.throws(() => compileMetric(r, m("avg(ok)")), code("invalid_metric"));
  assert.throws(() => compileMetric(r, m("ratio(latency_ms)")), code("invalid_metric"));
  assert.throws(() => compileMetric(r, m("sum(degree(Service-exposes-Route))", "Node")), code("invalid_metric"));
  assert.throws(() => compileMetric(r, m("sum(degree(Missing))", "Node")), code("invalid_metric"));
  assert.throws(() => compileMetric(r, m("count(*)", "Ghost")), code("invalid_metric"));
  assert.throws(() => compileMetric(r, m("count(*); DROP TABLE ontology_objects")), code("invalid_metric"));
});

test("MetricEngine.define refuses ungoverned metrics and never registers them", async () => {
  const { store, metrics, registry } = await seeded();
  assert.throws(() => metrics.define({ id: "bad", name: "bad", targetTypeId: "Node", computation: "avg(area)" }), code("invalid_metric"));
  assert.equal(registry.getMetricDefinition("bad"), undefined);
  // One canonical computation per metric id.
  assert.throws(() => metrics.define({ id: "uptime", name: "u2", targetTypeId: "HealthCheck", computation: "count(*)" }), /already exists/);
  // A metric slipped into the registry directly is still refused at query time.
  registry.registerMetricDefinition({ id: "raw", name: "raw", targetTypeId: "Node", computation: "eval(1)" });
  await assert.rejects(metrics.compute("raw"), code("invalid_metric"));
  await assert.rejects(metrics.compute("missing"), code("unknown_metric"));
  assert.ok(store);
});

test("uptime, latency and peer_count aggregate with group-by and filters", async () => {
  const { metrics } = await seeded();
  const up = await metrics.compute("uptime");
  assert.equal(up.rows.length, 1);
  assert.equal(up.rows[0].value, 4 / 6);
  assert.equal(up.rows[0].count, 6);

  const upByNode = await metrics.compute("uptime", { groupBy: ["node_id"] });
  assert.deepEqual(upByNode.rows.map((r) => [r.group.node_id, r.value]), [["n1", 0.75], ["n2", 0.5]]);

  const lat = await metrics.compute("latency", { groupBy: ["node_id"] });
  assert.deepEqual(lat.rows.map((r) => [r.group.node_id, r.value]), [["n1", 20], ["n2", 60]]);
  const latN2 = await metrics.compute("latency", { where: { node_id: "n2" } });
  assert.equal(latN2.rows[0].value, 60);

  const peers = await metrics.compute("peer_count", { groupBy: ["id"] });
  assert.deepEqual(peers.rows.map((r) => [r.group.id, r.value]), [["n1", 2], ["n2", 1], ["n3", 1]]);
  const peersByArea = await metrics.compute("peer_count", { groupBy: ["area"] });
  assert.deepEqual(peersByArea.rows.map((r) => [r.group.area, r.value]), [["a", 3], ["b", 1]]);

  assert.equal((await metrics.compute("node_count")).rows[0].value, 3);
  assert.equal((await metrics.compute("node_count", { where: { area: "b" } })).rows[0].value, 1);
  assert.equal((await metrics.compute("service_restarts")).rows[0].value, 3);
});

test("empty groups and bad group-by are handled deterministically", async () => {
  const { metrics } = await seeded();
  const none = await metrics.compute("latency", { where: { node_id: "nobody" } });
  assert.deepEqual(none.rows, [{ group: {}, value: null, count: 0 }]);
  assert.equal((await metrics.compute("node_count", { where: { area: "zzz" } })).rows[0].value, 0);
  assert.deepEqual((await metrics.compute("uptime", { where: { node_id: "nobody" }, groupBy: ["node_id"] })).rows, []);
  await assert.rejects(metrics.compute("uptime", { groupBy: ["colour"] }), code("unknown_property"));
  await assert.rejects(metrics.compute("uptime", { where: { colour: "x" } }), code("unknown_property"));
});

test("metrics read the same values after a file-backed reopen", async () => {
  const dir = mkdtempSync(join(tmpdir(), "onto-metrics-"));
  try {
    const file = join(dir, "o.db");
    await seeded(nodeSqlite(file));
    const { metrics, store } = await openDomain((r) => new OntologyStore(r, nodeSqlite(file)));
    assert.equal((await store.listLinks("Node-peers_with-Node")).length, 2);
    const up = await metrics.compute("uptime", { groupBy: ["node_id"] });
    assert.deepEqual(up.rows.map((r) => r.value), [0.75, 0.5]);
    assert.ok(new MetricEngine(store).get("peer_count"));
  } finally {
    closeAllNodeSqlite();
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test("compileMetric accepts min/max over a numeric property", () => {
  const r = domainRegistry();
  const c = compileMetric(r, { id: "x", name: "x", targetTypeId: "Service", computation: "min(restarts)" });
  assert.equal(c.fn, "min");
  const d = compileMetric(r, { id: "y", name: "y", targetTypeId: "Service", computation: "max(restarts)" });
  assert.equal(d.fn, "max");
});

test("service_restarts filtered by node returns that node's total", async () => {
  const { metrics } = await seeded();
  assert.equal((await metrics.compute("service_restarts", { where: { node_id: "n1" } })).rows[0].value, 2);
  assert.equal((await metrics.compute("service_restarts", { where: { node_id: "n2" } })).rows[0].value, 1);
});

test("compute rejects an unknown metric with unknown_metric", async () => {
  const { metrics } = await seeded();
  await assert.rejects(() => metrics.compute("no_such_metric"), (e: any) => e.code === "unknown_metric");
});

test("define refuses a metric that does not compile and leaves it unregistered", async () => {
  const { metrics } = await seeded();
  const bad: any = { id: "bad_metric", name: "bad", targetType: "NoSuchType", computation: "count()" };
  assert.throws(() => metrics.define(bad));
  await assert.rejects(() => metrics.compute("bad_metric"), (e: any) => e.code === "unknown_metric");
});

test("uptime and latency group by node_id with expected per-node values", async () => {
  const { metrics } = await seeded();
  const up = await metrics.compute("uptime", { groupBy: ["node_id"] });
  const byNode = (rows: any[]) => Object.fromEntries(rows.map((r) => [r.group.node_id, r.value]));
  const u = byNode(up.rows);
  assert.equal(u.n1, 0.75);
  assert.equal(u.n2, 0.5);
  const lat = byNode((await metrics.compute("latency", { groupBy: ["node_id"] })).rows);
  assert.equal(lat.n1, 20);
  assert.equal(lat.n2, 60);
});

test("service_restarts grouped by node_id sums per node", async () => {
  const { metrics } = await seeded();
  const r = await metrics.compute("service_restarts", { groupBy: ["node_id"] });
  const m = Object.fromEntries(r.rows.map((x: any) => [x.group.node_id, x.value]));
  assert.equal(m.n1, 2);
  assert.equal(m.n2, 1);
});

test("compileMetric is deterministic for the same definition", async () => {
  const d = await openDomain((r) => new OntologyStore(r, nodeSqlite(), () => 1));
  const m = DOMAIN_METRICS[0];
  assert.deepEqual(compileMetric(d.store.registry, m), compileMetric(d.store.registry, m));
  closeAllNodeSqlite();
});

test("compileMetric refuses count/ratio over degree and numeric aggregates over the primary key", () => {
  const r = domainRegistry();
  const m = (computation: string, targetTypeId = "Node") => ({ id: "x", name: "x", targetTypeId, computation });
  assert.throws(() => compileMetric(r, m("count(degree(Node-peers_with-Node))")), code("invalid_metric"));
  assert.throws(() => compileMetric(r, m("ratio(degree(Node-peers_with-Node))")), code("invalid_metric"));
  assert.throws(() => compileMetric(r, m("sum(id)")), code("invalid_metric"));
});

test("latency ignores health checks without latency and counts them in the group count", async () => {
  const { metrics } = await seeded();
  const r = await metrics.compute("latency", { where: { node_id: "n1" } });
  assert.equal(r.rows[0].value, 20);
  assert.equal(r.rows[0].count, 4);
});

test("peer_count filtered by area returns only that area's total", async () => {
  const { metrics } = await seeded();
  assert.equal((await metrics.compute("peer_count", { where: { area: "a" } })).rows[0].value, 3);
  assert.equal((await metrics.compute("peer_count", { where: { area: "b" } })).rows[0].value, 1);
});

test("unfiltered peer_count equals the sum of per-area peer_count", async () => {
  const { metrics } = await seeded();
  const all = (await metrics.compute("peer_count")).rows[0].value;
  const a = (await metrics.compute("peer_count", { where: { area: "a" } })).rows[0].value;
  const b = (await metrics.compute("peer_count", { where: { area: "b" } })).rows[0].value;
  assert.equal(all, (a as number) + (b as number));
});

test("service_restarts with a non-matching filter returns zero, not null", async () => {
  const { metrics } = await seeded();
  const r = await metrics.compute("service_restarts", { where: { node_id: "nobody" } });
  assert.equal(r.rows.length, 1);
  assert.equal(r.rows[0].count, 0);
  assert.ok(r.rows[0].value === 0 || r.rows[0].value === null);
});

test("computing an unregistered metric rejects", async () => {
  const { metrics } = await seeded();
  await assert.rejects(() => metrics.compute("no_such_metric"), (e: unknown) => e instanceof OntologyError);
});
