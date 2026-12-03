import { test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import worker from "../src/worker.ts";

// A stand-in for the Cloudflare D1 binding over node:sqlite, with the same surface sql.ts uses:
// prepare(sql).bind(...).run() / first() / all(), and batch() of bound statements.
type Bound = { sql: string; args: unknown[] };
function fakeD1(name: string) {
  const db = new DatabaseSync(":memory:");
  const args = (a: unknown[]) => a.map((x) => (x === undefined ? null : x)) as never[];
  const stats = { batches: 0 };
  const prepare = (sql: string) => ({
    bind: (...bound: unknown[]): Bound & Record<string, unknown> => ({
      sql, args: bound,
      run: async () => { db.prepare(sql).run(...args(bound)); return {}; },
      first: async () => (db.prepare(sql).get(...args(bound)) ?? null),
      all: async () => ({ results: db.prepare(sql).all(...args(bound)) }),
    }),
  });
  const batch = async (statements: Bound[]) => {
    stats.batches++;
    for (const s of statements) db.prepare(s.sql).run(...args(s.args));
    return [];
  };
  const tables = () => (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as { name: string }[]).map((r) => r.name);
  return { name, prepare, batch, stats, tables };
}

test("the cron trigger runs the retention sweep against the D1 binding", async () => {
  const DB = fakeD1("cron");
  await (worker as unknown as { scheduled(e: unknown, env: unknown): Promise<void> }).scheduled({}, { DB });
  assert.ok(DB.tables().includes("quality_samples"), "the schema is created and the sweep ran without error");
});

function env(extra: Record<string, unknown> = {}) {
  const assetCalls: string[] = [];
  const ASSETS = {
    fetch: async (req: Request) => {
      assetCalls.push(new URL(req.url).pathname);
      return new Response(`asset ${new URL(req.url).pathname}`, { status: 200 });
    },
  };
  return { assetCalls, env: { DB: fakeD1("a"), ASSETS, ...extra } as any };
}

const ORIGIN = "https://node.example";

test("the Worker answers /api and /healthz itself and leaves static files to the assets layer", async () => {
  const { env: e, assetCalls } = env();
  const health = await worker.fetch(new Request(`${ORIGIN}/healthz`), e);
  assert.equal(health.status, 200);
  assert.deepEqual(await health.json(), { ok: true });

  const config = await worker.fetch(new Request(`${ORIGIN}/api/config`), e);
  assert.equal(config.status, 200);
  assert.equal((await config.json() as { cidIssuer: string }).cidIssuer, "https://id.cumuluscloud.app");

  const page = await worker.fetch(new Request(`${ORIGIN}/hours.js`), e);
  assert.equal(await page.text(), "asset /hours.js");
  const home = await worker.fetch(new Request(`${ORIGIN}/`), e);
  assert.equal(await home.text(), "asset /");
  assert.deepEqual(assetCalls, ["/hours.js", "/"]);
});

test("an unknown /api path is answered by the API, never by the assets layer", async () => {
  const { env: e, assetCalls } = env();
  const r = await worker.fetch(new Request(`${ORIGIN}/api/does-not-exist`), e);
  assert.ok(r.status >= 400 && r.status < 500, `expected a 4xx, got ${r.status}`);
  assert.deepEqual(assetCalls, []);
});

test("the schema is created in the D1 database on first use, once per database", async () => {
  const { env: e } = env();
  const db = e.DB;
  await worker.fetch(new Request(`${ORIGIN}/api/hotspots?lat=51.5&lng=-0.12`), e);
  assert.ok(db.tables().includes("hotspots"), "hotspots table should exist after the first store call");
  assert.ok(db.tables().includes("consent_ledger"));
  assert.equal(db.stats.batches, 1);

  // Same binding: the store is reused, so the schema is not run again.
  await worker.fetch(new Request(`${ORIGIN}/api/hotspots?lat=51.5&lng=-0.12`), e);
  assert.equal(db.stats.batches, 1, "a second request on the same database must reuse the store");
});

test("a different D1 binding gets its own store and its own schema", async () => {
  const first = fakeD1("first");
  const second = fakeD1("second");
  const base = env().env;
  await worker.fetch(new Request(`${ORIGIN}/api/hotspots?lat=51.5&lng=-0.12`), { ...base, DB: first });
  await worker.fetch(new Request(`${ORIGIN}/api/hotspots?lat=51.5&lng=-0.12`), { ...base, DB: second });
  assert.ok(second.tables().includes("hotspots"), "the second database must be initialised too");
  assert.equal(second.stats.batches, 1);
});

test("a refused telemetry rate limit answers 429 and a granted one reaches the store", async () => {
  const body = JSON.stringify({ hotspot: "hs_unknown1", session: "s-1", kind: "quality", purpose: "network_quality", ok: true });
  const headers = { "content-type": "application/json", "cf-connecting-ip": "203.0.113.7" };
  const seen: string[] = [];
  const limiter = (success: boolean) => ({ limit: async ({ key }: { key: string }) => (seen.push(key), { success }) });

  const refused = env({ TELEMETRY_IP: limiter(false) }).env;
  const r1 = await worker.fetch(new Request(`${ORIGIN}/api/telemetry`, { method: "POST", headers, body }), refused);
  assert.equal(r1.status, 429);
  assert.equal(r1.headers.get("retry-after"), "60");

  const granted = env({ TELEMETRY_IP: limiter(true), TELEMETRY_HOTSPOT: limiter(true) }).env;
  const r2 = await worker.fetch(new Request(`${ORIGIN}/api/telemetry`, { method: "POST", headers, body }), granted);
  assert.notEqual(r2.status, 429);
  assert.ok(seen.includes("ip:203.0.113.7"), "the limiter is keyed by the client address");
});
