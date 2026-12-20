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

const KEYS = { admin: "k-admin-0001", opA: "k-op-a-0001", opB: "k-op-b-0001", agentA: "k-agent-a-01", viewerA: "k-view-a-001" };

async function boot() {
  let t = 50_000;
  const domain = await openDomain((r) => new OntologyStore(r, nodeSqlite(), () => ++t));
  const s = domain.store;
  await s.putObject("Tenant", { id: "tA", name: "Tenant A" });
  await s.putObject("Tenant", { id: "tB", name: "Tenant B" });
  await s.putObject("Node", { id: "n1", tenant_id: "tA", kind: "gateway", state: "online", area: "gcpvj" });
  await s.putObject("Node", { id: "n2", tenant_id: "tA", kind: "host", state: "online", area: "gcpvj" });
  await s.putObject("Node", { id: "n9", tenant_id: "tB", kind: "host", state: "online", area: "ucfv0" });
  await s.link("Tenant-owns-Node", "tA", "n1");
  await s.link("Tenant-owns-Node", "tA", "n2");
  await s.link("Tenant-owns-Node", "tB", "n9");
  await s.link("Node-peers_with-Node", "n1", "n2");
  await s.link("Node-peers_with-Node", "n2", "n9");
  await s.putObject("Service", { id: "s1", node_id: "n1", name: "portal", status: "stopped", restarts: 1 });
  await s.putObject("Service", { id: "s9", node_id: "n9", name: "portal", status: "stopped", restarts: 5 });
  await s.link("Node-hosts-Service", "n1", "s1");
  await s.link("Node-hosts-Service", "n9", "s9");
  await s.putObject("Route", { id: "r1", service_id: "s1", path: "/", public: true });
  await s.link("Service-exposes-Route", "s1", "r1");
  let hc = 0;
  for (const [node, ok, ms] of [["n1", true, 20], ["n1", false, 40], ["n2", true, 10], ["n9", true, 90], ["n9", true, 110]] as const) {
    await s.putObject("HealthCheck", { id: `h${++hc}`, node_id: node, at: 1000 + hc, ok, latency_ms: ms });
  }

  const config: Record<string, unknown> = {
    [await sha256(KEYS.admin)]: { id: "u:admin", roles: ["admin"] },
    [await sha256(KEYS.opA)]: { id: "u:opA", roles: ["operator"], attrs: { tenant_id: "tA" } },
    [await sha256(KEYS.opB)]: { id: "u:opB", roles: ["operator"], attrs: { tenant_id: "tB" } },
    [await sha256(KEYS.agentA)]: { id: "agent:ops", roles: ["agent"], attrs: { tenant_id: "tA" } },
    [await sha256(KEYS.viewerA)]: { id: "u:viewA", roles: ["viewer"], attrs: { tenant_id: "tA" } },
  };
  const ontology = createOntologyApi({ domain, principal: keyPrincipals(JSON.stringify(config)), readScope: domainReadScope });
  const handler = createNodeHandler({ store: openStore(nodeSqlite()), env: {}, ontology, verify: async () => null });
  const srv = createServer(handler);
  await new Promise<void>((r) => srv.listen(0, r));
  const base = `http://127.0.0.1:${(srv.address() as AddressInfo).port}`;
  const call = async (method: string, path: string, as?: keyof typeof KEYS, body?: unknown, rawBody?: string) => {
    const headers: Record<string, string> = { "content-type": "application/json" };
    if (as) headers["x-node-ontology-key"] = KEYS[as];
    const r = await fetch(base + path, { method, headers, body: rawBody ?? (body === undefined ? undefined : JSON.stringify(body)) });
    const text = await r.text();
    return { status: r.status, json: (text ? JSON.parse(text) : null) as any };
  };
  return { domain, call, close: () => srv.close() };
}

test("ontology api: every route needs a known key, sent in a header", async () => {
  const a = await boot();
  assert.equal((await a.call("GET", "/api/ontology/schema")).status, 401);
  const r = await a.call("GET", "/api/ontology/schema", undefined, undefined);
  assert.match(r.json.error, /ontology key/);
  // A key in the URL is not a credential.
  assert.equal((await a.call("GET", `/api/ontology/schema?key=${KEYS.admin}`)).status, 401);
  a.close();
});

test("ontology api: without an ontology configured the routes do not exist", async () => {
  const handler = createNodeHandler({ store: openStore(nodeSqlite()), env: {}, verify: async () => null });
  const srv = createServer(handler);
  await new Promise<void>((r) => srv.listen(0, r));
  const r = await fetch(`http://127.0.0.1:${(srv.address() as AddressInfo).port}/api/ontology/schema`);
  assert.equal(r.status, 404);
  srv.close();
});

test("ontology api: schema lists the seeded Nøde domain and which actions the caller may run", async () => {
  const a = await boot();
  const r = await a.call("GET", "/api/ontology/schema", "agentA");
  assert.equal(r.status, 200);
  assert.deepEqual(r.json.objectTypes.map((t: any) => t.id).sort(), ["HealthCheck", "Node", "Peer", "Route", "Service", "Tenant"]);
  assert.ok(r.json.linkTypes.some((l: any) => l.id === "Node-peers_with-Node" && l.cardinality === "many-to-many"));
  const allowed = Object.fromEntries(r.json.actions.map((x: any) => [x.id, x.allowed]));
  assert.deepEqual(allowed, { register_node: false, drain_node: false, restart_service: true });
  a.close();
});

test("ontology api: search and get are confined to the caller's tenant; admin sees everything", async () => {
  const a = await boot();
  let r = await a.call("POST", "/api/ontology/objects/Node/search", "opA", {});
  assert.deepEqual(r.json.objects.map((o: any) => o.pk), ["n1", "n2"]);
  r = await a.call("POST", "/api/ontology/objects/Node/search", "admin", { where: { kind: "host" } });
  assert.deepEqual(r.json.objects.map((o: any) => o.pk), ["n2", "n9"]);
  // A filter naming another tenant's row narrows to nothing rather than widening the scope.
  r = await a.call("POST", "/api/ontology/objects/Node/search", "opA", { where: { id: { in: ["n1", "n9"] } } });
  assert.deepEqual(r.json.objects.map((o: any) => o.pk), ["n1"]);
  r = await a.call("POST", "/api/ontology/objects/Node/search", "opA", { where: { id: "n9" } });
  assert.deepEqual(r.json.objects, []);
  r = await a.call("POST", "/api/ontology/objects/Node/search", "opA", { where: { id: { ne: "n1" } } });
  assert.equal(r.status, 400);
  // Child types follow their node's tenant.
  r = await a.call("POST", "/api/ontology/objects/Route/search", "opB", {});
  assert.deepEqual(r.json.objects, []);
  r = await a.call("POST", "/api/ontology/objects/Route/search", "opA", {});
  assert.deepEqual(r.json.objects.map((o: any) => o.pk), ["r1"]);
  // Another tenant's row looks exactly like a missing one.
  assert.equal((await a.call("GET", "/api/ontology/objects/Node/n9", "opA")).status, 404);
  assert.equal((await a.call("GET", "/api/ontology/objects/Node/nope", "opA")).status, 404);
  assert.equal((await a.call("GET", "/api/ontology/objects/Node/n9", "admin")).json.object.data.tenant_id, "tB");
  assert.equal((await a.call("GET", "/api/ontology/objects/Nope/n1", "admin")).status, 404);
  assert.equal((await a.call("POST", "/api/ontology/objects/Node/search", "admin", { where: { colour: "x" } })).status, 400);
  assert.equal((await a.call("POST", "/api/ontology/objects/Node/search", "admin", { limit: 5000 })).status, 400);
  assert.equal((await a.call("POST", "/api/ontology/objects/Node/search", "admin", undefined, "[1,2]")).status, 400);
  a.close();
});

test("ontology api: traversal hides rows of other tenants (neighbours, reachable, path)", async () => {
  const a = await boot();
  let r = await a.call("GET", "/api/ontology/objects/Node/n2/neighbours?link=Node-peers_with-Node", "opA");
  assert.deepEqual(r.json.neighbours.map((n: any) => n.object.pk), ["n1"]);
  r = await a.call("GET", "/api/ontology/objects/Node/n2/neighbours?link=Node-peers_with-Node", "admin");
  assert.deepEqual(r.json.neighbours.map((n: any) => n.object.pk).sort(), ["n1", "n9"]);
  r = await a.call("GET", "/api/ontology/objects/Node/n1/reachable?depth=3", "opA");
  const pks = r.json.reachable.map((x: any) => x.pk);
  assert.ok(pks.includes("r1") && pks.includes("tA"));
  assert.ok(!pks.includes("n9") && !pks.includes("s9") && !pks.includes("tB"));
  assert.equal((await a.call("GET", "/api/ontology/objects/Node/n1/reachable?depth=9", "opA")).status, 400);
  assert.equal((await a.call("GET", "/api/ontology/objects/Node/n1/neighbours?direction=up", "opA")).status, 400);
  r = await a.call("POST", "/api/ontology/path", "admin", { from: { typeId: "Route", pk: "r1" }, to: { typeId: "Node", pk: "n9" }, maxDepth: 6 });
  assert.deepEqual(r.json.path.map((s: any) => s.pk), ["r1", "s1", "n1", "n2", "n9"]);
  assert.equal((await a.call("POST", "/api/ontology/path", "opA", { from: { typeId: "Route", pk: "r1" }, to: { typeId: "Node", pk: "n9" } })).status, 404);
  r = await a.call("POST", "/api/ontology/path", "opA", { from: { typeId: "Route", pk: "r1" }, to: { typeId: "Node", pk: "n2" } });
  assert.deepEqual(r.json.path.map((s: any) => s.pk), ["r1", "s1", "n1", "n2"]);
  a.close();
});

test("ontology api: governed metrics with group-by, scoped to the tenant", async () => {
  const a = await boot();
  let r = await a.call("POST", "/api/ontology/metrics/uptime", "admin", { groupBy: ["node_id"] });
  assert.equal(r.status, 200);
  assert.equal(r.json.computation, "ratio(ok)");
  assert.deepEqual(r.json.rows.map((x: any) => [x.group.node_id, x.value]), [["n1", 0.5], ["n2", 1], ["n9", 1]]);
  r = await a.call("POST", "/api/ontology/metrics/latency", "opA", {});
  assert.equal(r.json.rows[0].value, (20 + 40 + 10) / 3);
  r = await a.call("POST", "/api/ontology/metrics/service_restarts", "opB", {});
  assert.equal(r.json.rows[0].value, 5);
  r = await a.call("POST", "/api/ontology/metrics/peer_count", "admin", { groupBy: ["id"] });
  assert.deepEqual(r.json.rows.map((x: any) => [x.group.id, x.value]), [["n1", 1], ["n2", 2], ["n9", 1]]);
  assert.equal((await a.call("POST", "/api/ontology/metrics/made_up", "admin", {})).status, 404);
  assert.equal((await a.call("POST", "/api/ontology/metrics/uptime", "admin", { groupBy: ["nope"] })).status, 400);
  a.close();
});

test("ontology api: lineage impact and provenance", async () => {
  const a = await boot();
  let r = await a.call("GET", "/api/ontology/lineage/impact?id=field:HealthCheck.ok", "opA");
  assert.equal(r.status, 200);
  const ids = r.json.entries.map((e: any) => e.node.id);
  assert.ok(ids.includes("metric:uptime"));
  assert.ok(ids.includes("consumer:api.reports.connectivity"));
  r = await a.call("GET", "/api/ontology/lineage/upstream?id=metric:uptime", "opA");
  assert.ok(r.json.entries.some((e: any) => e.node.id === "source:d1.quality_samples"));
  assert.equal((await a.call("GET", "/api/ontology/lineage/impact?id=field:Nope.x", "opA")).status, 404);
  a.close();
});

test("ontology api: actions over HTTP: dry-run, commit, policy denial, preconditions, audit", async () => {
  const a = await boot();
  let r = await a.call("POST", "/api/ontology/actions/restart_service", "agentA", { params: { id: "s1" }, dryRun: true });
  assert.equal(r.status, 200);
  assert.equal(r.json.outcome, "dry_run");
  assert.equal(r.json.plan[0].after.restarts, 2);
  assert.equal((await a.domain.store.getObject("Service", "s1"))!.data.restarts, 1, "dry-run wrote nothing");
  r = await a.call("POST", "/api/ontology/actions/restart_service", "agentA", { params: { id: "s1" } });
  assert.equal(r.json.outcome, "committed");
  assert.equal((await a.domain.store.getObject("Service", "s1"))!.data.restarts, 2);
  r = await a.call("POST", "/api/ontology/actions/restart_service", "agentA", { params: { id: "s9" } });
  assert.equal(r.status, 403);
  r = await a.call("POST", "/api/ontology/actions/drain_node", "agentA", { params: { id: "n1" } });
  assert.equal(r.status, 403);
  r = await a.call("POST", "/api/ontology/actions/register_node", "opA", { params: { id: "n3", tenant_id: "tA" } });
  assert.equal(r.status, 400);
  r = await a.call("POST", "/api/ontology/actions/register_node", "opA", { params: { id: "n1", tenant_id: "tA", kind: "host" } });
  assert.equal(r.status, 409);
  assert.equal((await a.call("POST", "/api/ontology/actions/drain_node", "opA", { params: { id: "n1" }, dryRun: "yes" })).status, 400);
  r = await a.call("POST", "/api/ontology/actions/drain_node", "opA", { params: { id: "n1", reason: "maintenance" } });
  assert.equal(r.json.outcome, "committed");

  // Only admin reads the audit log; it recorded every attempt and its chain verifies.
  assert.equal((await a.call("GET", "/api/ontology/audit", "opA")).status, 403);
  assert.equal((await a.call("GET", "/api/ontology/audit/verify", "agentA")).status, 403);
  r = await a.call("GET", "/api/ontology/audit?limit=100", "admin");
  assert.deepEqual(r.json.entries.map((e: any) => e.outcome),
    ["dry_run", "committed", "denied", "denied", "invalid", "precondition_failed", "committed"]);
  r = await a.call("GET", "/api/ontology/audit?action=drain_node", "admin");
  assert.equal(r.json.entries.length, 2);
  r = await a.call("GET", "/api/ontology/audit/verify", "admin");
  assert.deepEqual(r.json, { ok: true, count: 7 });
  a.close();
});

test("ontology api: MCP-style tools list and call reach the same governed operations", async () => {
  const a = await boot();
  let r = await a.call("GET", "/api/ontology/tools", "agentA");
  const names = r.json.tools.map((t: any) => t.name);
  assert.ok(names.includes("ontology_search") && names.includes("ontology_metric") && names.includes("action_restart_service"));
  assert.ok(!names.includes("action_drain_node") && !names.includes("ontology_audit"));
  const restart = r.json.tools.find((t: any) => t.name === "action_restart_service");
  assert.deepEqual(restart.inputSchema.required, ["id"]);
  assert.equal(restart.inputSchema.properties.dryRun.type, "boolean");
  assert.equal(restart.annotations.readOnlyHint, false);
  const admin = (await a.call("GET", "/api/ontology/tools", "admin")).json.tools;
  const reg = admin.find((t: any) => t.name === "action_register_node");
  assert.deepEqual(reg.inputSchema.properties.kind.enum, ["gateway", "host"]);

  r = await a.call("POST", "/api/ontology/tools/call", "agentA", { name: "ontology_metric", arguments: { metricId: "uptime", groupBy: ["node_id"] } });
  assert.equal(r.json.isError, false);
  assert.deepEqual(r.json.structuredContent.rows.map((x: any) => x.group.node_id), ["n1", "n2"]);
  assert.deepEqual(JSON.parse(r.json.content[0].text), r.json.structuredContent);

  r = await a.call("POST", "/api/ontology/tools/call", "agentA", { name: "action_restart_service", arguments: { id: "s1", dryRun: true } });
  assert.equal(r.json.isError, false);
  assert.equal(r.json.structuredContent.outcome, "dry_run");
  r = await a.call("POST", "/api/ontology/tools/call", "agentA", { name: "action_drain_node", arguments: { id: "n1" } });
  assert.equal(r.json.isError, true);
  assert.equal(r.json.structuredContent.outcome, "denied");
  r = await a.call("POST", "/api/ontology/tools/call", "agentA", { name: "ontology_get", arguments: { typeId: "Node", pk: "n9" } });
  assert.equal(r.json.isError, true);
  assert.equal(r.json.structuredContent.status, 404);
  r = await a.call("POST", "/api/ontology/tools/call", "agentA", { name: "ontology_audit", arguments: {} });
  assert.equal(r.json.structuredContent.status, 403);
  r = await a.call("POST", "/api/ontology/tools/call", "agentA", { name: "constructor", arguments: {} });
  assert.equal(r.json.structuredContent.status, 404);
  assert.equal((await a.call("POST", "/api/ontology/tools/call", "agentA", { name: "ontology_get", arguments: [1] })).status, 400);
  a.close();
});

test("ontology api: request bodies are capped like the rest of the API", async () => {
  const a = await boot();
  const r = await a.call("POST", "/api/ontology/objects/Node/search", "admin", undefined, JSON.stringify({ where: {}, pad: "x".repeat(20_000) }));
  assert.equal(r.status, 413);
  a.close();
});

test("keyPrincipals refuses malformed configuration and never matches an empty key", async () => {
  assert.throws(() => keyPrincipals("{nope"), /must be JSON/);
  assert.throws(() => keyPrincipals({ short: { id: "x", roles: [] } }), /Invalid ontology principal/);
  assert.throws(() => keyPrincipals({ ["a".repeat(64)]: { id: "x", roles: [1] } }), /Invalid ontology principal/);
  const resolve = keyPrincipals({ [await sha256("k")]: { id: "u", roles: ["admin"] } });
  assert.equal(await resolve(new Request("http://x/", { headers: { "x-node-ontology-key": "" } })), null);
  assert.equal((await resolve(new Request("http://x/", { headers: { "x-node-ontology-key": "k" } })))!.id, "u");
  assert.equal(await resolve(new Request("http://x/")), null);
});
