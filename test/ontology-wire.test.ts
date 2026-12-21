// The ontology switched on through configuration (src/ontology/wire.ts): ONTOLOGY_PRINCIPALS on the Worker
// (D1) and on the local Node server (node:sqlite file), sharing the app's database.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { DatabaseSync } from "node:sqlite";
import worker from "../src/worker.ts";
import type { D1Like } from "../src/sql.ts";
import { createNodeHandler } from "../src/server.ts";
import { closeAllNodeSqlite, nodeSqlite } from "../src/sqlite-node.ts";
import { openStore, sha256 } from "../src/store.ts";
import { ontologyFromEnv } from "../src/ontology/wire.ts";
import { openDomain } from "../src/ontology/domain.ts";
import { OntologyStore } from "../src/ontology/store.ts";

const ADMIN_KEY = "wire-admin-key-01";
const OP_KEY = "wire-op-a-key-001";

async function principals() {
  return JSON.stringify({
    [await sha256(ADMIN_KEY)]: { id: "u:admin", roles: ["admin"] },
    [await sha256(OP_KEY)]: { id: "u:opA", roles: ["operator"], attrs: { tenant_id: "tA" } },
  });
}

/** Minimal D1 binding over an in-memory SQLite database (same surface src/sql.ts uses). */
function fakeD1(): D1Like {
  const db = new DatabaseSync(":memory:");
  const norm = (a: unknown[]) => a.map((x) => (x === undefined ? null : x)) as never[];
  const prepare = (sql: string) => ({
    bind: (...args: unknown[]) => ({
      sql, args,
      async run() { db.prepare(sql).run(...norm(args)); return { success: true }; },
      async first<T>() { return (db.prepare(sql).get(...norm(args)) ?? null) as T | null; },
      async all<T>() { return { results: db.prepare(sql).all(...norm(args)) as T[] }; },
    }),
  });
  return {
    prepare,
    async batch(statements: unknown[]) {
      for (const s of statements as { sql: string; args: unknown[] }[]) db.prepare(s.sql).run(...norm(s.args));
      return [];
    },
  };
}

const workerEnv = (extra: Record<string, unknown> = {}) => ({
  DB: fakeD1(),
  ASSETS: { async fetch() { return new Response("asset", { status: 200 }); } },
  ...extra,
});
const ctx = { waitUntil() {} };
const req = (path: string, key?: string, body?: unknown) =>
  new Request("https://node.test" + path, {
    method: body === undefined ? "GET" : "POST",
    headers: { "content-type": "application/json", ...(key ? { "x-node-ontology-key": key } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });

test("ontologyFromEnv: off when unset or blank, refuses invalid principals at startup", () => {
  const sql = nodeSqlite();
  assert.equal(ontologyFromEnv(sql, {}), undefined);
  assert.equal(ontologyFromEnv(sql, { ONTOLOGY_PRINCIPALS: "   " }), undefined);
  assert.throws(() => ontologyFromEnv(sql, { ONTOLOGY_PRINCIPALS: "{not json" }), /must be JSON/);
  assert.throws(() => ontologyFromEnv(sql, { ONTOLOGY_PRINCIPALS: JSON.stringify({ short: { id: "x", roles: [] } }) }), /Invalid ontology principal/);
  assert.ok(ontologyFromEnv(sql, { ONTOLOGY_PRINCIPALS: "{}" }));
});

test("worker: /api/ontology/* answers 404 without ONTOLOGY_PRINCIPALS", async () => {
  const r = await worker.fetch(req("/api/ontology/schema", ADMIN_KEY), workerEnv() as never, ctx);
  assert.equal(r.status, 404);
});

test("worker: invalid ONTOLOGY_PRINCIPALS switches only the ontology off; the rest of the API still serves", async () => {
  const errors: unknown[] = [];
  const orig = console.error;
  console.error = (...a: unknown[]) => { errors.push(a.join(" ")); };
  try {
    const env = workerEnv({ ONTOLOGY_PRINCIPALS: "{broken" });
    assert.equal((await worker.fetch(req("/api/ontology/schema", ADMIN_KEY), env as never, ctx)).status, 404);
    assert.equal((await worker.fetch(req("/healthz"), env as never, ctx)).status, 200);
  } finally {
    console.error = orig;
  }
  assert.ok(errors.some((e) => String(e).includes("ontology disabled")));
});

test("worker: ONTOLOGY_PRINCIPALS turns on the governed surface over D1", async () => {
  const env = workerEnv({ ONTOLOGY_PRINCIPALS: await principals() });
  assert.equal((await worker.fetch(req("/api/ontology/schema"), env as never, ctx)).status, 401);
  assert.equal((await worker.fetch(req("/api/ontology/schema", "not-a-key"), env as never, ctx)).status, 401);

  const schema = await worker.fetch(req("/api/ontology/schema", ADMIN_KEY), env as never, ctx);
  assert.equal(schema.status, 200);
  const s = (await schema.json()) as { objectTypes: { id: string }[] };
  assert.deepEqual(s.objectTypes.map((t) => t.id).sort(), ["HealthCheck", "Node", "Peer", "Route", "Service", "Tenant"]);

  const tools = (await (await worker.fetch(req("/api/ontology/tools", OP_KEY), env as never, ctx)).json()) as { tools: { name: string }[] };
  assert.ok(tools.tools.some((t) => t.name === "ontology_search"));

  // A dry run plans without committing, and is audited.
  const dry = await worker.fetch(req("/api/ontology/actions/drain_node", ADMIN_KEY, { params: { id: "nX" }, dryRun: true }), env as never, ctx);
  assert.equal(dry.status, 409); // no such node: refused, nothing planned
  assert.equal(((await dry.json()) as { outcome: string }).outcome, "precondition_failed");
  const verify = (await (await worker.fetch(req("/api/ontology/audit/verify", ADMIN_KEY), env as never, ctx)).json()) as { ok: boolean };
  assert.equal(verify.ok, true);
  assert.equal((await worker.fetch(req("/api/ontology/audit/verify", OP_KEY), env as never, ctx)).status, 403);
});

async function listen(handler: ReturnType<typeof createNodeHandler>) {
  const srv: Server = createServer(handler);
  await new Promise<void>((r) => srv.listen(0, r));
  return { base: `http://127.0.0.1:${(srv.address() as AddressInfo).port}`, close: () => new Promise<void>((r) => srv.close(() => r())) };
}

test("node server: ontology on the app's own database file, persisted across restarts", async () => {
  const dir = mkdtempSync(join(tmpdir(), "node-onto-wire-"));
  const file = join(dir, "node.db");
  const prevDb = process.env.NODE_DB;
  process.env.NODE_DB = file;
  try {
    // An operator's tenant exists in the domain (seeded directly; there is no create-tenant action).
    const seed = await openDomain((r) => new OntologyStore(r, nodeSqlite(file)));
    await seed.store.putObject("Tenant", { id: "tA", name: "Tenant A" });

    const env = { ONTOLOGY_PRINCIPALS: await principals() };
    const a = await listen(createNodeHandler({ env, verify: async () => null }));
    const post = (base: string, path: string, body: unknown, key = OP_KEY) =>
      fetch(base + path, { method: "POST", headers: { "content-type": "application/json", "x-node-ontology-key": key }, body: JSON.stringify(body) });
    try {
      const r = await post(a.base, "/api/ontology/actions/register_node", { params: { id: "n1", tenant_id: "tA", kind: "gateway", area: "gcpvjzz" } });
      assert.equal(r.status, 200);
      assert.equal(((await r.json()) as { outcome: string }).outcome, "committed");
    } finally {
      await a.close();
    }

    // A fresh handler (a restart) on the same file sees the node, its tenant link and the audit chain.
    const b = await listen(createNodeHandler({ env, verify: async () => null }));
    try {
      const got = await fetch(b.base + "/api/ontology/objects/Node/n1", { headers: { "x-node-ontology-key": OP_KEY } });
      assert.equal(got.status, 200);
      const n = (await got.json()) as { object: { data: Record<string, unknown> } } & { data?: Record<string, unknown> };
      const data = n.object?.data ?? n.data!;
      assert.equal(data.area, "gcpvj"); // coarse area only
      assert.equal(data.state, "online");
      const audit = (await (await fetch(b.base + "/api/ontology/audit/verify", { headers: { "x-node-ontology-key": ADMIN_KEY } })).json()) as
        { ok: boolean; count?: number; entries?: number };
      assert.equal(audit.ok, true);
      const again = await post(b.base, "/api/ontology/actions/register_node", { params: { id: "n1", tenant_id: "tA", kind: "gateway" } });
      assert.equal(again.status, 409);
      assert.equal(((await again.json()) as { outcome: string }).outcome, "precondition_failed");
    } finally {
      await b.close();
    }
  } finally {
    if (prevDb === undefined) delete process.env.NODE_DB; else process.env.NODE_DB = prevDb;
    closeAllNodeSqlite();
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test("ontologyFromEnv exposes a scheduled sync that mirrors product data and never throws", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ont-sync-"));
  try {
    const sql = nodeSqlite(join(dir, "n.db"));
    await openStore(sql).init(); // creates the product tables the sync reads
    const h = ontologyFromEnv(sql, { ONTOLOGY_PRINCIPALS: await principals() });
    assert.ok(h?.sync);
    const r = await h!.sync!();
    assert.ok(r && r.nodes === 0 && r.tenants === 0);
    assert.equal(ontologyFromEnv(sql, {}), undefined);
  } finally { closeAllNodeSqlite(); rmSync(dir, { recursive: true, force: true }); }
});
