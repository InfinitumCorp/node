import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { OntologyRegistry } from "../src/ontology/registry.ts";
import { OntologyStore, OntologyError } from "../src/ontology/store.ts";
import { closeAllNodeSqlite, nodeSqlite } from "../src/sqlite-node.ts";

function registry() {
  const r = new OntologyRegistry();
  r.registerObjectType({ id: "Node", name: "Node", schemaVersion: 2, primaryKey: "id", properties: {
    id: { type: "string", required: true }, region: { type: "string", required: true },
    latency_ms: { type: "number" }, online: { type: "boolean" } } });
  r.registerObjectType({ id: "Service", name: "Service", schemaVersion: 1, primaryKey: "id", properties: {
    id: { type: "string", required: true }, name: { type: "string" } } });
  r.registerObjectType({ id: "Route", name: "Route", schemaVersion: 1, primaryKey: "id", properties: {
    id: { type: "string", required: true }, path: { type: "string" } } });
  r.registerObjectType({ id: "Legacy", name: "Legacy", schemaVersion: 1, primaryKey: "id", deprecated: true, properties: {
    id: { type: "string" } } });
  r.registerLinkType({ id: "Node-peers_with-Node", name: "peers with", sourceTypeId: "Node", targetTypeId: "Node", cardinality: "many-to-many" });
  r.registerLinkType({ id: "Node-hosts-Service", name: "hosts", sourceTypeId: "Node", targetTypeId: "Service", cardinality: "one-to-many" });
  r.registerLinkType({ id: "Service-exposes-Route", name: "exposes", sourceTypeId: "Service", targetTypeId: "Route", cardinality: "one-to-many" });
  r.registerLinkType({ id: "Service-primary-Route", name: "primary", sourceTypeId: "Service", targetTypeId: "Route", cardinality: "one-to-one" });
  return r;
}

async function store(sql = nodeSqlite()) {
  let t = 1_000;
  const s = new OntologyStore(registry(), sql, () => ++t);
  await s.init();
  return s;
}

const code = (c: string) => (e: unknown) => e instanceof OntologyError && e.code === c;

test("putObject validates against the registry and keeps created_at on update", async () => {
  const s = await store();
  const a = await s.putObject("Node", { id: "n1", region: "eu", latency_ms: 12 });
  assert.equal(a.schemaVersion, 2);
  const b = await s.putObject("Node", { id: "n1", region: "us", latency_ms: 30 });
  assert.equal(b.createdAt, a.createdAt);
  assert.ok(b.updatedAt > a.updatedAt);
  assert.equal((await s.getObject("Node", "n1"))?.data.region, "us");

  await assert.rejects(s.putObject("Nope", { id: "x" }), code("unknown_type"));
  await assert.rejects(s.putObject("Node", { region: "eu" }), code("missing_primary_key"));
  await assert.rejects(s.putObject("Node", { id: "n2" }), code("invalid_object"));
  await assert.rejects(s.putObject("Node", { id: "n2", region: "eu", latency_ms: "fast" }), code("invalid_object"));
  await assert.rejects(s.putObject("Node", { id: "n2", region: "eu", colour: "blue" }), code("unknown_property"));
  await assert.rejects(s.putObject("Legacy", { id: "l1" }), code("deprecated_type"));
  assert.equal(await s.getObject("Node", "n2"), undefined);
});

test("links enforce endpoints, self-links and cardinality", async () => {
  const s = await store();
  await s.putObject("Node", { id: "n1", region: "eu" });
  await s.putObject("Node", { id: "n2", region: "eu" });
  await s.putObject("Service", { id: "s1" });
  await s.putObject("Route", { id: "r1" });
  await s.putObject("Route", { id: "r2" });

  await assert.rejects(s.link("Node-hosts-Service", "n1", "missing"), code("missing_endpoint"));
  await assert.rejects(s.link("Nope", "n1", "s1"), code("unknown_link_type"));
  await assert.rejects(s.link("Node-peers_with-Node", "n1", "n1"), code("self_link"));

  // one-to-many: a service is hosted by one node only
  await s.link("Node-hosts-Service", "n1", "s1");
  await s.link("Node-hosts-Service", "n1", "s1"); // idempotent
  await assert.rejects(s.link("Node-hosts-Service", "n2", "s1"), code("cardinality"));

  // one-to-one: one primary route per service, and a route is primary for one service
  await s.link("Service-primary-Route", "s1", "r1");
  await assert.rejects(s.link("Service-primary-Route", "s1", "r2"), code("cardinality"));

  // many-to-many: both directions allowed
  await s.link("Node-peers_with-Node", "n1", "n2");
  await s.link("Node-peers_with-Node", "n2", "n1");
  assert.equal((await s.listLinks("Node-peers_with-Node")).length, 2);

  assert.equal(await s.unlink("Node-hosts-Service", "n1", "s1"), true);
  assert.equal(await s.unlink("Node-hosts-Service", "n1", "s1"), false);
  await s.link("Node-hosts-Service", "n2", "s1");
});

test("deleteObject removes the object and every link touching it", async () => {
  const s = await store();
  await s.putObject("Node", { id: "n1", region: "eu" });
  await s.putObject("Node", { id: "n2", region: "eu" });
  await s.putObject("Service", { id: "s1" });
  await s.link("Node-hosts-Service", "n1", "s1");
  await s.link("Node-peers_with-Node", "n2", "n1");
  assert.equal(await s.deleteObject("Node", "n1"), true);
  assert.equal(await s.deleteObject("Node", "n1"), false);
  assert.deepEqual(await s.listLinks("Node-hosts-Service"), []);
  assert.deepEqual(await s.listLinks("Node-peers_with-Node"), []);
});

test("search filters, orders and pages", async () => {
  const s = await store();
  await s.putObject("Node", { id: "a", region: "eu", latency_ms: 40, online: true });
  await s.putObject("Node", { id: "b", region: "us", latency_ms: 10, online: true });
  await s.putObject("Node", { id: "c", region: "eu", latency_ms: 25, online: false });
  await s.putObject("Node", { id: "d", region: "apac" });

  assert.deepEqual((await s.search("Node", { where: { region: "eu" } })).map((o) => o.pk), ["a", "c"]);
  assert.deepEqual((await s.search("Node", { where: { latency_ms: { lt: 30 } } })).map((o) => o.pk), ["b", "c"]);
  assert.deepEqual((await s.search("Node", { where: { region: { in: ["us", "apac"] } } })).map((o) => o.pk), ["b", "d"]);
  assert.deepEqual((await s.search("Node", { where: { online: true, region: { ne: "us" } } })).map((o) => o.pk), ["a"]);
  assert.deepEqual((await s.search("Node", { orderBy: "latency_ms" })).map((o) => o.pk), ["b", "c", "a", "d"]);
  assert.deepEqual((await s.search("Node", { orderBy: "latency_ms", desc: true, limit: 2 })).map((o) => o.pk), ["a", "c"]);
  assert.deepEqual((await s.search("Node", { limit: 2, offset: 1 })).map((o) => o.pk), ["b", "c"]);
  await assert.rejects(s.search("Node", { where: { colour: "x" } }), code("unknown_property"));
});

test("neighbours, bounded reachability and shortest path", async () => {
  const s = await store();
  for (const id of ["n1", "n2", "n3", "n4"]) await s.putObject("Node", { id, region: "eu" });
  await s.putObject("Service", { id: "s1" });
  await s.putObject("Route", { id: "r1" });
  await s.link("Node-peers_with-Node", "n1", "n2");
  await s.link("Node-peers_with-Node", "n2", "n3");
  await s.link("Node-peers_with-Node", "n3", "n4");
  await s.link("Node-hosts-Service", "n4", "s1");
  await s.link("Service-exposes-Route", "s1", "r1");

  const nb = await s.neighbours("Node", "n2");
  assert.deepEqual(nb.map((n) => [n.direction, n.object.pk]).sort(), [["in", "n1"], ["out", "n3"]]);
  assert.deepEqual((await s.neighbours("Node", "n2", { direction: "out" })).map((n) => n.object.pk), ["n3"]);
  assert.deepEqual((await s.neighbours("Node", "n4", { linkTypeId: "Node-hosts-Service" })).map((n) => n.object.typeId), ["Service"]);

  const two = await s.reachable("Node", "n1", { maxDepth: 2 });
  assert.deepEqual(two.map((x) => [x.pk, x.depth]), [["n2", 1], ["n3", 2]]);
  const all = await s.reachable("Node", "n1", { maxDepth: 99 });
  assert.deepEqual(all.map((x) => x.pk), ["n2", "n3", "n4", "s1", "r1"]);
  const peersOnly = await s.reachable("Node", "n1", { maxDepth: 5, linkTypeIds: ["Node-peers_with-Node"] });
  assert.deepEqual(peersOnly.map((x) => x.pk), ["n2", "n3", "n4"]);

  const path = await s.shortestPath({ typeId: "Node", pk: "n1" }, { typeId: "Route", pk: "r1" }, { maxDepth: 5 });
  assert.deepEqual(path?.map((p) => p.pk), ["n1", "n2", "n3", "n4", "s1", "r1"]);
  assert.equal(path?.[4].via?.linkTypeId, "Node-hosts-Service");
  assert.equal(await s.shortestPath({ typeId: "Node", pk: "n1" }, { typeId: "Route", pk: "r1" }, { maxDepth: 3 }), undefined);
  const back = await s.shortestPath({ typeId: "Route", pk: "r1" }, { typeId: "Node", pk: "n4" });
  assert.deepEqual(back?.map((p) => [p.pk, p.via?.direction]), [["r1", undefined], ["s1", "in"], ["n4", "in"]]);
});

test("objects and links survive a reopen of the SQLite file", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ontology-"));
  try {
    const file = join(dir, "o.db");
    const a = await store(nodeSqlite(file));
    await a.putObject("Node", { id: "n1", region: "eu", latency_ms: 9 });
    await a.putObject("Service", { id: "s1", name: "dns" });
    await a.link("Node-hosts-Service", "n1", "s1");

    const b = await store(nodeSqlite(file));
    assert.deepEqual((await b.getObject("Node", "n1"))?.data, { id: "n1", region: "eu", latency_ms: 9 });
    assert.equal((await b.getObject("Node", "n1"))?.schemaVersion, 2);
    assert.deepEqual((await b.neighbours("Service", "s1")).map((n) => n.object.pk), ["n1"]);
    await assert.rejects(b.link("Node-hosts-Service", "n1", "s1").then(() => b.putObject("Node", { id: "n2", region: "eu" }))
      .then(() => b.link("Node-hosts-Service", "n2", "s1")), code("cardinality"));
  } finally {
    closeAllNodeSqlite();
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test("searchPage reports total matches before offset/limit", async () => {
  const s = await store();
  for (const id of ["a", "b", "c", "d", "e"]) await s.putObject("Node", { id, region: id < "d" ? "eu" : "us" });
  const p = await s.searchPage("Node", { where: { region: "eu" }, limit: 2, offset: 1 });
  assert.deepEqual(p.objects.map((o) => o.pk), ["b", "c"]);
  assert.equal(p.total, 3);
  assert.equal(p.offset, 1);
  assert.equal(p.limit, 2);
  const all = await s.searchPage("Node", {});
  assert.equal(all.total, 5);
  assert.equal((await s.searchPage("Node", { offset: 99 })).objects.length, 0);
});

test("traversal terminates on cycles and never returns the start node", async () => {
  const s = await store();
  await s.putObject("Node", { id: "c1", region: "eu" });
  await s.putObject("Node", { id: "c2", region: "eu" });
  await s.link("Node-peers_with-Node", "c1", "c2");
  await s.link("Node-peers_with-Node", "c2", "c1");
  const r = await s.reachable("Node", "c1", { maxDepth: 50 });
  assert.deepEqual(r.map((x) => x.pk), ["c2"]);
  const self = await s.shortestPath({ typeId: "Node", pk: "c1" }, { typeId: "Node", pk: "c2" }, { maxDepth: 50 });
  assert.deepEqual(self?.map((p) => p.pk), ["c1", "c2"]);
});

test("unlink removes one link only and neighbours honour direction", async () => {
  const s = await store();
  for (const id of ["u1", "u2", "u3"]) await s.putObject("Node", { id, region: "eu" });
  await s.link("Node-peers_with-Node", "u1", "u2");
  await s.link("Node-peers_with-Node", "u1", "u3");
  assert.equal(await s.unlink("Node-peers_with-Node", "u1", "u2"), true);
  assert.equal(await s.unlink("Node-peers_with-Node", "u1", "u2"), false);
  const out = await s.neighbours("Node", "u1", { direction: "out" });
  assert.deepEqual(out.map((n) => n.object.pk), ["u3"]);
  const inc = await s.neighbours("Node", "u1", { direction: "in" });
  assert.equal(inc.length, 0);
  const into = await s.neighbours("Node", "u3", { direction: "in" });
  assert.deepEqual(into.map((n) => n.object.pk), ["u1"]);
});

test("deleteObject returns false for a missing object and true once for an existing one", async () => {
  const s = await store();
  assert.equal(await s.deleteObject("Node", "ghost"), false);
  await s.putObject("Node", { id: "n9", region: "eu" });
  assert.equal(await s.deleteObject("Node", "n9"), true);
  assert.equal(await s.deleteObject("Node", "n9"), false);
  assert.equal(await s.getObject("Node", "n9"), undefined);
});

test("link to a missing endpoint is rejected and does not create a link", async () => {
  const s = await store();
  await s.putObject("Node", { id: "m1", region: "eu" });
  await assert.rejects(() => s.link("Node-peers_with-Node", "m1", "nope"), OntologyError);
  const out = await s.neighbours("Node", "m1", { direction: "both" });
  assert.equal(out.length, 0);
});

test("putObject rejects a write missing a required property and stores nothing", async () => {
  const s = await store();
  await assert.rejects(() => s.putObject("Node", { id: "r1" }), OntologyError);
  assert.equal(await s.getObject("Node", "r1"), undefined);
});

test("shortestPath respects maxDepth and finds the path once the limit is large enough", async () => {
  const s = await store();
  for (const id of ["p1", "p2", "p3", "p4"]) await s.putObject("Node", { id, region: "eu" });
  await s.link("Node-peers_with-Node", "p1", "p2");
  await s.link("Node-peers_with-Node", "p2", "p3");
  await s.link("Node-peers_with-Node", "p3", "p4");
  const from = { typeId: "Node", pk: "p1" };
  const to = { typeId: "Node", pk: "p4" };
  assert.equal(await s.shortestPath(from, to, { maxDepth: 2 }), undefined);
  const found = await s.shortestPath(from, to, { maxDepth: 3 });
  assert.deepEqual(found?.map((x) => x.pk), ["p1", "p2", "p3", "p4"]);
});

test("search supports gt, gte and contains filters", async () => {
  const s = await store();
  await s.putObject("Node", { id: "node-a", region: "eu-west", latency_ms: 40 });
  await s.putObject("Node", { id: "node-b", region: "us-east", latency_ms: 10 });
  await s.putObject("Node", { id: "node-c", region: "eu-north", latency_ms: 25 });
  const pks = async (where: Record<string, any>) => (await s.search("Node", { where })).map((o) => o.pk);
  assert.deepEqual(await pks({ latency_ms: { gt: 25 } }), ["node-a"]);
  assert.deepEqual(await pks({ latency_ms: { gte: 25 } }), ["node-a", "node-c"]);
  assert.deepEqual(await pks({ region: { contains: "eu" } }), ["node-a", "node-c"]);
});

test("search supports lt, lte, ne, in filters and a result limit", async () => {
  const s = await store();
  await s.putObject("Node", { id: "node-a", region: "eu-west", latency_ms: 40 });
  await s.putObject("Node", { id: "node-b", region: "us-east", latency_ms: 10 });
  await s.putObject("Node", { id: "node-c", region: "eu-north", latency_ms: 25 });
  const pks = async (where: Record<string, any>, limit?: number) =>
    (await s.search("Node", { where, limit })).map((o) => o.pk);
  assert.deepEqual(await pks({ latency_ms: { lt: 25 } }), ["node-b"]);
  assert.deepEqual(await pks({ latency_ms: { lte: 25 } }), ["node-b", "node-c"]);
  assert.deepEqual(await pks({ region: { ne: "us-east" } }), ["node-a", "node-c"]);
  assert.deepEqual(await pks({ region: { in: ["us-east", "eu-north"] } }), ["node-b", "node-c"]);
  assert.equal((await pks({ latency_ms: { gte: 0 } }, 2)).length, 2);
});

test("searchPage reports total before offset/limit and clamps negative offset", async () => {
  const s = await store();
  for (const id of ["a", "b", "c", "d", "e"]) await s.putObject("Node", { id, region: "eu" });
  await s.putObject("Node", { id: "z", region: "us" });
  const p = await s.searchPage("Node", { where: { region: "eu" }, offset: 2, limit: 2 });
  assert.equal(p.total, 5);
  assert.deepEqual(p.objects.map((o) => o.pk), ["c", "d"]);
  const q = await s.searchPage("Node", { where: { region: "eu" }, offset: -4, limit: 1 });
  assert.equal(q.offset, 0);
  assert.deepEqual(q.objects.map((o) => o.pk), ["a"]);
  const z = await s.searchPage("Node", { limit: 0 });
  assert.equal(z.objects.length, 0);
  assert.equal(z.total, 6);
});

test("re-putting an object keeps createdAt and advances updatedAt", async () => {
  const s = await store();
  const a = await s.putObject("Node", { id: "r1", region: "eu" });
  const b = await s.putObject("Node", { id: "r1", region: "us" });
  assert.equal(b.createdAt, a.createdAt);
  assert.ok(b.updatedAt > a.updatedAt);
  assert.equal((await s.getObject("Node", "r1"))?.data.region, "us");
});

test("unknown object type and unknown link type are rejected with stable codes", async () => {
  const s = await store();
  await assert.rejects(s.putObject("Ghost", { id: "g1" }), code("unknown_type"));
  await s.putObject("Node", { id: "n1", region: "eu" });
  await s.putObject("Service", { id: "s1" });
  await assert.rejects(s.link("Node-ghosts-Service", "n1", "s1"), code("unknown_link_type"));
});

test("deleteObject and unlink report false for missing entries and true once for present ones", async () => {
  const s = await store();
  await s.putObject("Node", { id: "n1", region: "eu" });
  await s.putObject("Node", { id: "n2", region: "eu" });
  assert.equal(await s.deleteObject("Node", "ghost"), false);
  assert.equal(await s.unlink("Node-peers_with-Node", "n1", "n2"), false);
  await s.link("Node-peers_with-Node", "n1", "n2");
  assert.equal(await s.unlink("Node-peers_with-Node", "n1", "n2"), true);
  assert.equal(await s.unlink("Node-peers_with-Node", "n1", "n2"), false);
  assert.equal(await s.deleteObject("Node", "n1"), true);
  assert.equal(await s.deleteObject("Node", "n1"), false);
});

test("shortestPath to self returns the single start step, and direction=out ignores reverse links", async () => {
  const s = await store();
  for (const id of ["a1", "a2"]) await s.putObject("Node", { id, region: "eu" });
  await s.link("Node-peers_with-Node", "a1", "a2");
  const a1 = { typeId: "Node", pk: "a1" };
  const a2 = { typeId: "Node", pk: "a2" };
  assert.deepEqual((await s.shortestPath(a1, a1))?.map((x) => x.pk), ["a1"]);
  assert.equal((await s.shortestPath(a1, a2, { direction: "out" }))?.length, 2);
  assert.equal(await s.shortestPath(a2, a1, { direction: "out" }), undefined);
  assert.equal((await s.shortestPath(a2, a1, { direction: "both" }))?.length, 2);
});

test("getObject of a missing key is undefined and a numeric key for a string-typed primary key is refused", async () => {
  const s = await store();
  assert.equal(await s.getObject("Node", "nope"), undefined);
  await assert.rejects(s.putObject("Service", { id: 42, name: "dns" }), code("invalid_object"));
  assert.equal(await s.getObject("Service", "42"), undefined);
});

test("shortestPath honours maxDepth and reachable clamps depth 0 to one hop", async () => {
  const s = await store();
  for (const id of ["p1", "p2", "p3"]) await s.putObject("Node", { id, region: "eu" });
  await s.link("Node-peers_with-Node", "p1", "p2");
  await s.link("Node-peers_with-Node", "p2", "p3");
  const from = { typeId: "Node", pk: "p1" };
  const to = { typeId: "Node", pk: "p3" };
  assert.equal(await s.shortestPath(from, to, { maxDepth: 1 }), undefined);
  assert.equal((await s.shortestPath(from, to, { maxDepth: 2 }))?.length, 3);
  assert.deepEqual((await s.reachable("Node", "p1", { maxDepth: 0 })).map((x) => x.pk), ["p2"]);
});

test("re-linking an existing link is idempotent: one stored row and the original createdAt", async () => {
  const s = await store();
  await s.putObject("Node", { id: "n1", region: "eu" });
  await s.putObject("Service", { id: "s1" });
  const first = await s.link("Node-hosts-Service", "n1", "s1");
  const again = await s.link("Node-hosts-Service", "n1", "s1");
  assert.equal((await s.listLinks("Node-hosts-Service")).length, 1);
  assert.deepEqual(again, first);
});

test("one-to-one cardinality also blocks a second source claiming the same target", async () => {
  const s = await store();
  await s.putObject("Service", { id: "s1" });
  await s.putObject("Service", { id: "s2" });
  await s.putObject("Route", { id: "r1" });
  await s.link("Service-primary-Route", "s1", "r1");
  await assert.rejects(s.link("Service-primary-Route", "s2", "r1"), code("cardinality"));
  assert.equal((await s.listLinks("Service-primary-Route")).length, 1);
});
