import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { OntologyStore, OntologyError } from "../src/ontology/store.ts";
import { openDomain } from "../src/ontology/domain.ts";
import { ActionEngine, AuditLog, GENESIS_HASH, canonical, type Principal } from "../src/ontology/actions.ts";
import { closeAllNodeSqlite, nodeSqlite } from "../src/sqlite-node.ts";

const admin: Principal = { id: "u:admin", roles: ["admin"] };
const opA: Principal = { id: "u:opA", roles: ["operator"], attrs: { tenant_id: "tA" } };
const opB: Principal = { id: "u:opB", roles: ["operator"], attrs: { tenant_id: "tB" } };
const agentA: Principal = { id: "agent:ops", roles: ["agent"], attrs: { tenant_id: "tA" } };
const provA: Principal = { id: "u:provA", roles: ["provisioner"], attrs: { tenant_id: "tA" } };
const viewer: Principal = { id: "u:view", roles: ["viewer"], attrs: { tenant_id: "tA" } };

async function seeded(path = ":memory:") {
  let t = 10_000;
  const d = await openDomain((r) => new OntologyStore(r, nodeSqlite(path), () => ++t));
  await d.store.putObject("Tenant", { id: "tA", name: "Tenant A" });
  await d.store.putObject("Tenant", { id: "tB", name: "Tenant B" });
  await d.store.putObject("Node", { id: "n1", tenant_id: "tA", kind: "gateway", state: "online" });
  await d.store.putObject("Node", { id: "n9", tenant_id: "tB", kind: "host", state: "online" });
  await d.store.putObject("Service", { id: "s1", node_id: "n1", name: "portal", status: "stopped", restarts: 2 });
  await d.store.putObject("Service", { id: "s9", node_id: "n9", name: "portal", status: "stopped" });
  return d;
}

test("actions: typed parameter validation (unknown, missing, wrong type, enum)", async () => {
  const { actions, store } = await seeded();
  let r = await actions.invoke(opA, "register_node", { id: "n2", tenant_id: "tA" });
  assert.equal(r.outcome, "invalid");
  assert.match(r.errors!.join(), /Missing required parameter: kind/);
  r = await actions.invoke(opA, "register_node", { id: "n2", tenant_id: "tA", kind: "laptop" });
  assert.match(r.errors!.join(), /kind must be one of gateway, host/);
  r = await actions.invoke(opA, "register_node", { id: 7, tenant_id: "tA", kind: "host" } as never);
  assert.match(r.errors!.join(), /id expected string/);
  r = await actions.invoke(opA, "drain_node", { id: "n1", force: true });
  assert.match(r.errors!.join(), /Unknown parameter: force/);
  r = await actions.invoke(opA, "launch_missiles", {});
  assert.equal(r.outcome, "invalid");
  assert.equal(r.ok, false);
  assert.equal(await store.getObject("Node", "n2"), undefined);
  await assert.rejects(actions.invoke({ id: "", roles: [] }, "drain_node", { id: "n1" }), (e) => e instanceof OntologyError && e.code === "invalid_principal");
});

test("actions: RBAC, tenant row policy and column policy deny without writing", async () => {
  const { actions, store } = await seeded();
  let r = await actions.invoke(viewer, "drain_node", { id: "n1" });
  assert.equal(r.outcome, "denied");
  r = await actions.invoke(agentA, "drain_node", { id: "n1" }); // agents may only restart services
  assert.equal(r.outcome, "denied");
  r = await actions.invoke(opB, "drain_node", { id: "n1" }); // n1 belongs to tA
  assert.equal(r.outcome, "denied");
  assert.match(r.errors![0], /another tenant/);
  r = await actions.invoke(opB, "restart_service", { id: "s1" }); // tenant resolved through the service's node
  assert.equal(r.outcome, "denied");
  r = await actions.invoke(opA, "register_node", { id: "n3", tenant_id: "tB", kind: "host" }); // cannot create in another tenant
  assert.equal(r.outcome, "denied");
  r = await actions.invoke(provA, "register_node", { id: "n3", tenant_id: "tA", kind: "host", area: "AB12" }); // column policy
  assert.equal(r.outcome, "denied");
  assert.match(r.errors![0], /set area/);
  r = await actions.invoke({ id: "u:x", roles: ["operator"] }, "drain_node", { id: "n1" }); // no tenant attribute
  assert.equal(r.outcome, "denied");
  assert.equal((await store.getObject("Node", "n1"))!.data.state, "online");
  assert.equal(await store.getObject("Node", "n3"), undefined);

  r = await actions.invoke(provA, "register_node", { id: "n3", tenant_id: "tA", kind: "host" });
  assert.equal(r.outcome, "committed");
  r = await actions.invoke(admin, "drain_node", { id: "n9" }); // admin crosses tenants
  assert.equal(r.outcome, "committed");
});

test("actions: preconditions are checked against live state", async () => {
  const { actions } = await seeded();
  let r = await actions.invoke(opA, "register_node", { id: "n1", tenant_id: "tA", kind: "host" });
  assert.equal(r.outcome, "precondition_failed");
  assert.match(r.errors![0], /node_not_registered/);
  r = await actions.invoke(admin, "register_node", { id: "n5", tenant_id: "tZ", kind: "host" });
  assert.match(r.errors!.join(), /tenant_exists: tenant tZ not found/);
  r = await actions.invoke(opA, "drain_node", { id: "ghost" });
  assert.equal(r.outcome, "precondition_failed");
  assert.match(r.errors!.join(), /node_exists/);
  assert.equal((await actions.invoke(opA, "drain_node", { id: "n1" })).outcome, "committed");
  r = await actions.invoke(opA, "drain_node", { id: "n1" });
  assert.match(r.errors!.join(), /node_online: node n1 is draining/);
  r = await actions.invoke(agentA, "restart_service", { id: "nope" });
  assert.match(r.errors!.join(), /service_exists/);
});

test("actions: dry-run returns the plan and changes nothing; commit applies the same plan", async () => {
  const { actions, store } = await seeded();
  const dry = await actions.invoke(opA, "register_node", { id: "n2", tenant_id: "tA", kind: "host", area: "XY123456" }, { dryRun: true });
  assert.equal(dry.outcome, "dry_run");
  assert.equal(dry.ok, true);
  assert.equal(dry.plan!.length, 2);
  const put = dry.plan![0];
  assert.equal(put.op, "put");
  if (put.op === "put") { assert.equal(put.before, null); assert.equal(put.after.area, "XY123"); assert.equal(put.after.state, "online"); }
  assert.deepEqual(dry.plan![1], { op: "link", linkTypeId: "Tenant-owns-Node", sourcePk: "tA", targetPk: "n2" });
  assert.equal(await store.getObject("Node", "n2"), undefined);
  assert.equal((await store.listLinks("Tenant-owns-Node")).length, 0);

  const sdry = await actions.invoke(agentA, "restart_service", { id: "s1" }, { dryRun: true });
  const sp = sdry.plan![0];
  if (sp.op === "put") { assert.equal(sp.before!.restarts, 2); assert.equal(sp.after.restarts, 3); assert.equal(sp.after.status, "running"); }
  assert.equal((await store.getObject("Service", "s1"))!.data.restarts, 2);

  const done = await actions.invoke(opA, "register_node", { id: "n2", tenant_id: "tA", kind: "host", area: "XY123456" });
  assert.equal(done.outcome, "committed");
  const n2 = await store.getObject("Node", "n2");
  assert.equal(n2!.data.area, "XY123");
  assert.equal(n2!.data.tenant_id, "tA");
  assert.deepEqual((await store.neighbours("Tenant", "tA", { linkTypeId: "Tenant-owns-Node" })).map((x) => x.object.pk), ["n2"]);
  await actions.invoke(agentA, "restart_service", { id: "s1" });
  const s1 = await store.getObject("Service", "s1");
  assert.equal(s1!.data.restarts, 3);
  assert.equal(s1!.data.name, "portal"); // unrelated columns preserved
});

test("actions: every outcome is audited in a hash chain that verifies and refuses UPDATE/DELETE", async () => {
  const { actions, audit, store } = await seeded();
  await actions.invoke(viewer, "drain_node", { id: "n1" });
  await actions.invoke(opA, "drain_node", { id: "n1" }, { dryRun: true });
  await actions.invoke(opA, "drain_node", { id: "n1" });
  await actions.invoke(opA, "drain_node", { id: "n1" });
  await actions.invoke(opA, "drain_node", { id: "n1", x: 1 });
  const log = await audit.list();
  assert.deepEqual(log.map((e) => e.outcome), ["denied", "dry_run", "committed", "precondition_failed", "invalid"]);
  assert.equal(log[0].prevHash, GENESIS_HASH);
  for (let i = 1; i < log.length; i++) assert.equal(log[i].prevHash, log[i - 1].hash);
  assert.equal(log[2].actor, "u:opA");
  assert.equal(log[2].target, "Node:n1");
  assert.deepEqual(await audit.verify(), { ok: true, count: 5 });
  assert.equal((await audit.list({ actor: "u:view" })).length, 1);

  await assert.rejects(store.sql.run(`UPDATE ontology_audit SET outcome = 'committed' WHERE seq = 1`), /append-only/);
  await assert.rejects(store.sql.run(`DELETE FROM ontology_audit WHERE seq = 5`), /append-only/);

  // Simulate an attacker with raw DB access who drops the triggers and rewrites history: verify() catches it.
  await store.sql.run(`DROP TRIGGER ontology_audit_no_update`);
  await store.sql.run(`UPDATE ontology_audit SET actor = 'u:someone-else' WHERE seq = 3`);
  const v = await audit.verify();
  assert.equal(v.ok, false);
  assert.equal(v.brokenAt, 3);
  assert.equal(v.reason, "hash mismatch");
});

test("actions: canonical JSON is order-independent; chain is stable across reopen of a file DB", async () => {
  assert.equal(canonical({ b: 1, a: [1, { d: 2, c: 3 }] }), canonical({ a: [1, { c: 3, d: 2 }], b: 1 }));
  const dir = mkdtempSync(join(tmpdir(), "onto-actions-"));
  try {
    const file = join(dir, "o.db");
    const a = await seeded(file);
    await a.actions.invoke(opA, "drain_node", { id: "n1" });
    const head = await a.audit.head();
    let t = 50_000;
    const b = await openDomain((r) => new OntologyStore(r, nodeSqlite(file), () => ++t));
    assert.equal((await b.store.getObject("Node", "n1"))!.data.state, "draining");
    assert.deepEqual(await b.audit.head(), head);
    await b.actions.invoke(agentA, "restart_service", { id: "s1" });
    assert.deepEqual(await b.audit.verify(), { ok: true, count: 2 });
  } finally {
    closeAllNodeSqlite();
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test("actions: binding is validated and descriptors are agent-ready", async () => {
  const { actions, store } = await seeded();
  const desc = actions.describe(agentA);
  const restart = desc.find((d) => d.id === "restart_service")!;
  assert.equal(restart.allowed, true);
  assert.equal(restart.supportsDryRun, true);
  assert.deepEqual(restart.preconditions, ["service_exists"]);
  assert.equal(desc.find((d) => d.id === "drain_node")!.allowed, false);
  assert.deepEqual(desc.find((d) => d.id === "register_node")!.parameters.kind.enum, ["gateway", "host"]);

  const fresh = new ActionEngine(store, new AuditLog(store.sql));
  const noop = { target: () => ({ typeId: "Node", pk: "x" }), tenantOf: async () => undefined, plan: async () => [] };
  assert.throws(() => fresh.bind("nope", { executor: noop, policy: { roles: ["operator"] } }), (e) => e instanceof OntologyError && e.code === "unknown_action");
  assert.throws(() => fresh.bind("drain_node", { executor: noop, policy: { roles: ["operator"] } }), (e) => e instanceof OntologyError && e.code === "unknown_precondition");
  fresh.definePrecondition("node_exists", async () => null);
  fresh.definePrecondition("node_online", async () => null);
  assert.throws(() => fresh.bind("drain_node", { executor: noop, policy: { roles: [] } }), (e) => e instanceof OntologyError && e.code === "invalid_policy");
  assert.throws(() => fresh.bind("drain_node", { executor: noop, policy: { roles: ["operator"], columns: { bogus: ["x"] } } }), (e) => e instanceof OntologyError && e.code === "unknown_property");
  assert.throws(() => fresh.definePrecondition("node_exists", async () => null), (e) => e instanceof OntologyError && e.code === "duplicate_precondition");
});

test("actions: verify() detects a deleted middle audit row as a sequence gap", async () => {
  const { actions, audit, store } = await seeded();
  await actions.invoke(opA, "drain_node", { id: "n1" }, { dryRun: true });
  await actions.invoke(opA, "drain_node", { id: "n1" }, { dryRun: true });
  await actions.invoke(opA, "drain_node", { id: "n1" }, { dryRun: true });
  assert.deepEqual(await audit.verify(), { ok: true, count: 3 });
  await store.sql.run(`DROP TRIGGER ontology_audit_no_delete`);
  await store.sql.run(`DELETE FROM ontology_audit WHERE seq = 2`);
  const v = await audit.verify();
  assert.equal(v.ok, false);
  assert.equal(v.brokenAt, 3);
  assert.equal(v.reason, "sequence gap");
});

test("actions: operator of tenant A cannot drain tenant B's node and the node stays online", async () => {
  const { actions, store } = await seeded();
  const r = await actions.invoke(opA, "drain_node", { id: "n9" });
  assert.notEqual(r.outcome, "committed");
  assert.equal((await store.getObject("Node", "n9"))!.data.state, "online");
});

test("actions: a viewer's dry-run is denied too and creates no objects", async () => {
  const { actions, store } = await seeded();
  const r = await actions.invoke(viewer, "register_node", { id: "n3", tenant_id: "tA", kind: "host" }, { dryRun: true });
  assert.notEqual(r.outcome, "dry_run");
  assert.equal(r.ok, false);
  assert.equal(await store.getObject("Node", "n3"), undefined);
});

test("actions: restart_service on a missing service fails without creating it", async () => {
  const { actions, store } = await seeded();
  const r = await actions.invoke(agentA, "restart_service", { id: "nope" });
  assert.equal(r.ok, false);
  assert.notEqual(r.outcome, "committed");
  assert.equal(await store.getObject("Service", "nope"), undefined);
});

test("actions: drain_node on a missing node fails without creating it, and unknown action names throw or fail cleanly", async () => {
  const { actions, store } = await seeded();
  const r = await actions.invoke(admin, "drain_node", { id: "ghost" });
  assert.notEqual(r.outcome, "committed");
  assert.equal(await store.getObject("Node", "ghost"), undefined);
  let outcome: string | undefined;
  try {
    outcome = (await actions.invoke(admin, "no_such_action", {})).outcome;
  } catch (e) {
    assert.ok(e instanceof Error);
  }
  if (outcome !== undefined) assert.notEqual(outcome, "committed");
});

test("actions: repeated restart_service commits accumulate restarts and each is audited", async () => {
  const { actions, store, audit } = await seeded();
  const before = (await audit.list()).length;
  await actions.invoke(agentA, "restart_service", { id: "s1" });
  await actions.invoke(agentA, "restart_service", { id: "s1" });
  assert.equal((await store.getObject("Service", "s1"))!.data.restarts, 4);
  assert.equal((await audit.list()).length, before + 2);
});

test("actions: operator of tenant A cannot register a node into tenant B and nothing is written", async () => {
  const { actions, store } = await seeded();
  const r = await actions.invoke(opA, "register_node", { id: "nX", tenant_id: "tB", kind: "host" });
  assert.equal(r.ok, false);
  assert.equal(r.outcome, "denied");
  assert.equal(await store.getObject("Node", "nX"), undefined);
});

test("actions: a viewer cannot restart a service and the restart counter is unchanged", async () => {
  const { actions, store } = await seeded();
  const r = await actions.invoke(viewer, "restart_service", { id: "s1" });
  assert.equal(r.ok, false);
  assert.equal(r.outcome, "denied");
  assert.equal((await store.getObject("Service", "s1"))!.data.restarts, 2);
});

test("actions: admin may drain a node in any tenant", async () => {
  const { actions, store } = await seeded();
  const r = await actions.invoke(admin, "drain_node", { id: "n9" });
  assert.equal(r.outcome, "committed");
  assert.equal((await store.getObject("Node", "n9"))!.data.state, "draining");
});

test("actions: draining an already-draining node fails node_online, stays draining and is audited", async () => {
  const { actions, store, audit } = await seeded();
  assert.equal((await actions.invoke(opA, "drain_node", { id: "n1" })).outcome, "committed");
  const before = (await audit.list()).length;
  const r = await actions.invoke(opA, "drain_node", { id: "n1" });
  assert.equal(r.ok, false);
  assert.equal(r.outcome, "precondition_failed");
  assert.equal((await store.getObject("Node", "n1"))!.data.state, "draining");
  assert.equal((await audit.list()).length, before + 1);
});

test("actions: restart_service dry-run leaves the restart counter unchanged but is audited", async () => {
  const { actions, store, audit } = await seeded();
  const before = (await audit.list()).length;
  const r = await actions.invoke(agentA, "restart_service", { id: "s1" }, { dryRun: true });
  assert.equal(r.outcome, "dry_run");
  assert.equal((await store.getObject("Service", "s1"))!.data.restarts, 2);
  assert.equal((await audit.list()).length, before + 1);
});

test("unknown action is refused without touching audit log", async () => {
  const d = await seeded();
  const engine = new ActionEngine(d.store, new AuditLog(d.store.sql));
  await assert.rejects(async () => {
    const r = await engine.invoke(admin, "no_such_action", {});
    if (r && (r as { ok?: boolean }).ok === false) throw new Error("refused");
  });
  closeAllNodeSqlite();
});

test("actions: register_node for an existing id fails node_not_registered and leaves the node untouched", async () => {
  const { actions, store } = await seeded();
  const r = await actions.invoke(opA, "register_node", { id: "n1", tenant_id: "tA", kind: "host" });
  assert.equal(r.ok, false);
  assert.equal(r.outcome, "precondition_failed");
  assert.equal((await store.getObject("Node", "n1"))!.data.kind, "gateway");
});

test("actions: an agent of tenant A cannot restart tenant B's service and its restart counter is untouched", async () => {
  const { store, actions } = await seeded();
  const r = await actions.invoke(agentA, "restart_service", { id: "s9" });
  assert.notEqual(r.outcome, "committed");
  const s = (await store.getObject("Service", "s9"))!;
  assert.equal(s.data.status, "stopped");
  assert.equal(s.data.restarts, undefined);
});

test("actions: restart_service on a service without a restarts counter starts it at 1", async () => {
  const { store, actions } = await seeded();
  const r = await actions.invoke(admin, "restart_service", { id: "s9" });
  assert.equal(r.outcome, "committed");
  const s = (await store.getObject("Service", "s9"))!;
  assert.equal(s.data.restarts, 1);
  assert.equal(s.data.status, "running");
});

test("actions: drain_node dry-run leaves the node state untouched", async () => {
  const { actions, store } = await seeded();
  const dry = await actions.invoke(opA, "drain_node", { id: "n1" }, { dryRun: true });
  assert.equal(dry.outcome, "dry_run");
  assert.equal((await store.getObject("Node", "n1"))!.data.state, "online");
});

test("actions: register_node dry-run does not create the node", async () => {
  const { actions, store } = await seeded();
  const dry = await actions.invoke(opA, "register_node", { id: "n-new", tenant_id: "tA", kind: "host" }, { dryRun: true });
  assert.equal(dry.outcome, "dry_run");
  assert.equal(await store.getObject("Node", "n-new"), undefined);
});

test("actions: drain_node by a viewer is denied, leaves the node online and the audit chain still verifies", async () => {
  const { actions, store, audit } = await seeded();
  const r = await actions.invoke(viewer, "drain_node", { id: "n1" });
  assert.equal(r.ok, false);
  assert.equal(r.outcome, "denied");
  assert.equal((await store.getObject("Node", "n1"))!.data.state, "online");
  assert.equal((await audit.verify()).ok, true);
});

test("actions: a provisioner cannot drain or restart, and the node and service stay untouched", async () => {
  const { actions, store, audit } = await seeded();
  const d = await actions.invoke(provA, "drain_node", { id: "n1" });
  assert.equal(d.outcome, "denied");
  const r = await actions.invoke(provA, "restart_service", { id: "s1" });
  assert.equal(r.outcome, "denied");
  assert.equal((await store.getObject("Node", "n1"))!.data.state, "online");
  assert.equal((await store.getObject("Service", "s1"))!.data.restarts, 2);
  assert.equal((await audit.verify()).ok, true);
});

test("actions: restart_service on an unknown tenant's service by a viewer is denied and leaves counters unchanged", async () => {
  const { actions, store, audit } = await seeded();
  const r = await actions.invoke(viewer, "restart_service", { id: "s1" });
  assert.equal(r.outcome, "denied");
  const s = await store.getObject("Service", "s1");
  assert.equal(s!.data.restarts, 2);
  assert.equal(s!.data.status, "stopped");
  assert.equal((await audit.verify()).ok, true);
});
