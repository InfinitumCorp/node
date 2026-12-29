import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { OntologyStore, OntologyError } from "../src/ontology/store.ts";
import { LineageGraph } from "../src/ontology/lineage.ts";
import { openDomain, domainRegistry } from "../src/ontology/domain.ts";
import { closeAllNodeSqlite, nodeSqlite } from "../src/sqlite-node.ts";

const code = (c: string) => (e: unknown) => e instanceof OntologyError && e.code === c;

async function fresh() {
  let t = 1_000;
  const g = new LineageGraph(domainRegistry(), nodeSqlite(), () => ++t);
  await g.init();
  return g;
}

test("lineage: ids are validated against the registry", async () => {
  const g = await fresh();
  await assert.rejects(g.addNode("object:Nope"), code("unknown_lineage_ref"));
  await assert.rejects(g.addNode("field:Node.nope"), code("unknown_lineage_ref"));
  await assert.rejects(g.addNode("metric:uptime"), code("unknown_lineage_ref")); // not defined in a bare registry
  await assert.rejects(g.addNode("widget:x"), code("invalid_lineage_id"));
  await assert.rejects(g.addNode("source:bad id"), code("invalid_lineage_id"));
  const f = await g.addNode("field:Node.state", { meta: { owner: "ops" } });
  assert.equal(f.kind, "field");
  assert.equal(f.meta.parent, "object:Node");
  assert.equal(f.meta.owner, "ops");
  const l = await g.addNode("link:Node-peers_with-Node");
  assert.equal(l.kind, "link");
});

test("lineage: edges are a DAG with audit timestamps; self-edges and cycles refused", async () => {
  const g = await fresh();
  const e = await g.addEdge("source:d1.routers", "transform:ingest", { recordedBy: "etl" });
  assert.equal(e.recordedBy, "etl");
  assert.equal(e.relation, "feeds");
  assert.ok(e.createdAt > 1000);
  await g.addEdge("transform:ingest", "field:Node.state");
  await g.addEdge("field:Node.state", "consumer:dash");
  // idempotent
  const again = await g.addEdge("source:d1.routers", "transform:ingest");
  assert.equal(again.createdAt, e.createdAt);
  await assert.rejects(g.addEdge("consumer:dash", "source:d1.routers"), code("lineage_cycle"));
  await assert.rejects(g.addEdge("consumer:dash", "transform:ingest"), code("lineage_cycle"));
  await assert.rejects(g.addEdge("transform:ingest", "transform:ingest"), code("lineage_self_edge"));
  await assert.rejects(g.addEdge("transform:ingest", "consumer:x", { relation: "DROP TABLE" }), code("invalid_lineage_relation"));
  assert.ok(await g.removeEdge("field:Node.state", "consumer:dash"));
  assert.equal(await g.removeEdge("field:Node.state", "consumer:dash"), false);
  // now the reverse direction is allowed
  await g.addEdge("consumer:dash", "transform:ingest");
});

test("lineage: impact analysis and upstream provenance with paths and depth limits", async () => {
  const g = await fresh();
  await g.addEdge("source:a", "transform:t1");
  await g.addEdge("transform:t1", "field:Node.state");
  await g.addEdge("field:Node.state", "consumer:c1");
  await g.addEdge("consumer:c1", "agent:bot");
  await g.addEdge("source:b", "consumer:c1");
  const imp = await g.impact("source:a");
  assert.deepEqual(imp.entries.map((x) => [x.node.id, x.depth]), [
    ["transform:t1", 1], ["field:Node.state", 2], ["consumer:c1", 3], ["agent:bot", 4],
  ]);
  assert.deepEqual(imp.entries.at(-1)!.path, ["source:a", "transform:t1", "field:Node.state", "consumer:c1", "agent:bot"]);
  assert.deepEqual(imp.byKind.agent, ["agent:bot"]);
  assert.equal(imp.truncated, false);
  const shallow = await g.impact("source:a", { depth: 2 });
  assert.equal(shallow.total, 2);
  const up = await g.upstream("agent:bot");
  assert.deepEqual(up.byKind.source?.sort(), ["source:a", "source:b"]);
  await assert.rejects(g.impact("source:never"), code("unknown_lineage_node"));
});

test("lineage: domain registry sync gives field-level impact through metrics to consumers and agents", async () => {
  const d = await openDomain((r) => new OntologyStore(r, nodeSqlite()));
  const g = d.lineage;
  // Field-level: a change to HealthCheck.ok hits uptime and its consumers, not latency.
  const ok = await g.impact("field:HealthCheck.ok");
  const ids = ok.entries.map((x) => x.node.id);
  assert.ok(ids.includes("metric:uptime"));
  assert.ok(ids.includes("consumer:api.reports.connectivity"));
  assert.ok(ids.includes("agent:ontology_agent"));
  assert.ok(!ids.includes("metric:latency"));
  // Object-level impact includes everything hanging off any of its fields.
  const hc = await g.impact("object:HealthCheck");
  assert.ok(hc.roots.includes("field:HealthCheck.latency_ms"));
  assert.ok(hc.byKind.metric!.includes("metric:latency"));
  assert.ok(hc.byKind.metric!.includes("metric:uptime"));
  // Link-derived metric and actions.
  const node = await g.impact("object:Node");
  assert.ok(node.byKind.link!.includes("link:Node-peers_with-Node"));
  assert.ok(node.byKind.metric!.includes("metric:peer_count"));
  assert.ok(node.byKind.metric!.includes("metric:node_count"));
  assert.deepEqual(node.byKind.action!.sort(), ["action:drain_node", "action:register_node"]);
  // Provenance of uptime reaches the raw product table.
  const up = await g.upstream("metric:uptime");
  assert.ok(up.byKind.source!.includes("source:d1.quality_samples"));
  assert.ok(up.byKind.transform!.includes("transform:telemetry_ingest"));
  // Sync is idempotent.
  const before = (await g.listNodes()).length;
  await g.syncFromRegistry();
  assert.equal((await g.listNodes()).length, before);
});

test("lineage: persists across reopen of a file-backed SQLite database", async () => {
  const dir = mkdtempSync(join(tmpdir(), "onto-lineage-"));
  try {
    const file = join(dir, "o.db");
    const g1 = new LineageGraph(domainRegistry(), nodeSqlite(file));
    await g1.init();
    await g1.addEdge("source:x", "field:Service.restarts", { relation: "derives", recordedBy: "test" });
    const g2 = new LineageGraph(domainRegistry(), nodeSqlite(file));
    await g2.init();
    const up = await g2.upstream("field:Service.restarts");
    assert.deepEqual(up.entries.map((e) => e.node.id), ["source:x"]);
    const [edge] = await g2.edges("source:x", "down");
    assert.equal(edge.relation, "derives");
    assert.equal(edge.recordedBy, "test");
  } finally {
    closeAllNodeSqlite();
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test("lineage: removing a never-added edge is a no-op and leaves edges intact", async () => {
  const g = await fresh();
  await g.addEdge("source:d1.routers", "transform:ingest");
  assert.equal(await g.removeEdge("transform:ingest", "source:d1.routers"), false);
  const again = await g.addEdge("source:d1.routers", "transform:ingest");
  assert.equal(again.relation, "feeds");
});

test("lineage: impact of a leaf consumer is empty and upstream of a source is empty", async () => {
  const g = await fresh();
  await g.addEdge("source:a", "transform:t1");
  await g.addEdge("transform:t1", "consumer:c1");
  const leaf = await g.impact("consumer:c1");
  assert.equal(leaf.total, 0);
  assert.deepEqual(leaf.entries, []);
  const up = await g.upstream("source:a");
  assert.equal(up.total, 0);
});

test("lineage: diamond graph lists each downstream node once", async () => {
  const g = await fresh();
  await g.addEdge("source:a", "transform:l");
  await g.addEdge("source:a", "transform:r");
  await g.addEdge("transform:l", "consumer:c");
  await g.addEdge("transform:r", "consumer:c");
  const rep = await g.impact("source:a");
  const ids = rep.entries.map((e) => e.node.id).sort();
  assert.deepEqual(ids, ["consumer:c", "transform:l", "transform:r"]);
  assert.equal(rep.total, 3);
});

test("lineage: self edges, cycles and bad relations are rejected", async () => {
  const g = await fresh();
  await g.addNode("source:a");
  await g.addNode("source:b");
  await g.addNode("source:c");
  await assert.rejects(g.addEdge("source:a", "source:a"), code("lineage_self_edge"));
  await g.addEdge("source:a", "source:b");
  await g.addEdge("source:b", "source:c");
  await assert.rejects(g.addEdge("source:c", "source:a"), code("lineage_cycle"));
  await assert.rejects(g.addEdge("source:a", "source:c", { relation: "Bad Relation!" }), code("invalid_lineage_relation"));
});

test("lineage: listNodes filters by kind and getNode returns undefined for unknown ids", async () => {
  const g = await fresh();
  await g.addEdge("source:a", "transform:t");
  await g.addEdge("transform:t", "consumer:c");
  const sources = await g.listNodes("source");
  assert.deepEqual(sources.map((n) => n.id), ["source:a"]);
  assert.equal((await g.listNodes()).length, 3);
  assert.equal(await g.getNode("source:missing"), undefined);
});

test("lineage: removeEdge deletes an edge, reports false when absent, and updates impact", async () => {
  const g = await fresh();
  await g.addEdge("source:a", "transform:t");
  await g.addEdge("transform:t", "consumer:c");
  assert.equal((await g.impact("source:a")).total, 2);
  assert.equal(await g.removeEdge("transform:t", "consumer:c"), true);
  assert.equal(await g.removeEdge("transform:t", "consumer:c"), false);
  assert.equal((await g.impact("source:a")).total, 1);
});

test("lineage: edges() returns downstream and upstream edges per direction", async () => {
  const g = await fresh();
  await g.addEdge("source:a", "transform:t");
  await g.addEdge("transform:t", "consumer:c");
  const down = await g.edges("transform:t", "down");
  const up = await g.edges("transform:t", "up");
  assert.equal(down.length, 1);
  assert.equal(down[0].to, "consumer:c");
  assert.equal(up.length, 1);
  assert.equal(up[0].from, "source:a");
});

test("lineage: impact depth limit applies and cycles are refused", async () => {
  const g = await fresh();
  await g.addEdge("source:a", "transform:t");
  await g.addEdge("transform:t", "consumer:c");
  await assert.rejects(() => g.addEdge("consumer:c", "source:a"), (e: any) => e.code === "lineage_cycle");
  const full = await g.impact("source:a");
  const byId = Object.fromEntries(full.entries.map((e) => [e.node.id, e.depth]));
  assert.equal(byId["transform:t"], 1);
  assert.equal(byId["consumer:c"], 2);
  const shallow = await g.impact("source:a", { depth: 1 });
  assert.deepEqual(shallow.entries.map((e) => e.node.id), ["transform:t"]);
});

test("lineage: kindOf returns the id prefix kind", async () => {
  const { kindOf } = await import("../src/ontology/lineage.ts");
  assert.equal(kindOf("source:hotspots"), "source");
  assert.equal(kindOf("consumer:dashboard"), "consumer");
  assert.equal(kindOf("agent:ops"), "agent");
});

test("lineage: re-adding a node is idempotent and does not duplicate it", async () => {
  const g = await fresh();
  await g.addNode("source:probe");
  await g.addNode("source:probe");
  assert.equal((await g.listNodes("source")).filter((n) => n.id === "source:probe").length, 1);
});

test("lineage: upstream of an unrecorded node is rejected and upstream follows edges", async () => {
  const g = await fresh();
  await assert.rejects(g.upstream("source:ghost"), code("unknown_lineage_node"));
  await g.addNode("source:feed");
  await g.addNode("transform:clean");
  await g.addEdge("source:feed", "transform:clean");
  const up = await g.upstream("transform:clean");
  assert.ok(JSON.stringify(up).includes("source:feed"));
});

test("lineage: impact of an unrecorded node is rejected", async () => {
  const g = await fresh();
  await assert.rejects(g.impact("source:ghost"), code("unknown_lineage_node"));
});

test("lineage: removeEdge removes an existing edge once and stops impact flowing", async () => {
  const g = await fresh();
  await g.addNode("source:a");
  await g.addNode("transform:b");
  await g.addEdge("source:a", "transform:b");
  assert.equal(await g.removeEdge("source:a", "transform:b"), true);
  assert.equal(await g.removeEdge("source:a", "transform:b"), false);
  assert.ok(!JSON.stringify(await g.impact("source:a")).includes("transform:b"));
});

test("lineage: a second graph on the same SQL sees persisted nodes and edges", async () => {
  const sql = nodeSqlite();
  const a = new LineageGraph(domainRegistry(), sql, () => 5_000);
  await a.init();
  await a.addNode("source:p");
  await a.addNode("transform:q");
  await a.addEdge("source:p", "transform:q");
  const b = new LineageGraph(domainRegistry(), sql, () => 6_000);
  await b.init();
  assert.ok(await b.getNode("source:p"));
  assert.ok(JSON.stringify(await b.impact("source:p")).includes("transform:q"));
});

test("lineage: listNodes filters by kind and re-adding merges meta while keeping createdAt", async () => {
  const g = await fresh();
  const first = await g.addNode("source:s1", { meta: { system: "d1" } });
  await g.addNode("source:s2");
  await g.addNode("consumer:c1");
  assert.deepEqual((await g.listNodes("source")).map((n) => n.id), ["source:s1", "source:s2"]);
  assert.deepEqual((await g.listNodes("consumer")).map((n) => n.id), ["consumer:c1"]);
  assert.equal((await g.listNodes()).length, 3);
  const again = await g.addNode("source:s1", { meta: { owner: "ops" } });
  assert.equal(again.createdAt, first.createdAt);
  assert.ok(again.updatedAt > first.updatedAt);
  assert.deepEqual(again.meta, { system: "d1", owner: "ops" });
});
