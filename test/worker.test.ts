// The Cloudflare Worker entry point (src/worker.ts), run against a D1-shaped fake over node:sqlite.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import worker from "../src/worker.ts";
import { d1, type D1Like } from "../src/sql.ts";
import { openStore } from "../src/store.ts";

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

function env(DB: D1Like) {
  const assetHits: string[] = [];
  return {
    assetHits,
    env: {
      DB,
      ASSETS: { async fetch(req: Request) { assetHits.push(new URL(req.url).pathname); return new Response("asset", { status: 200 }); } },
    },
  };
}

function ctx() {
  const pending: Promise<unknown>[] = [];
  return { pending, ctx: { waitUntil(p: Promise<unknown>) { pending.push(p); } } };
}

const spot = (name: string) => ({ name, kind: "home" as const, ssid: "Node " + name, lat: 51.5, lng: -0.12 });

/** One consented host and one host without host_bandwidth consent, both with an active hotspot. */
async function seed(DB: D1Like) {
  const store = openStore(d1(DB));
  const t = Date.now() - 60_000;
  await store.ensureAccount("cid_ok", "GB", t);
  await store.record("cid_ok", "host_bandwidth", true, "v1", t);
  await store.ensureAccount("cid_never", "DE", t);
  const ok = await store.addHotspot("cid_ok", spot("ok"), t);
  const bad = await store.addHotspot("cid_never", spot("bad"), t);
  await store.updateHotspot(ok.id, "cid_ok", { active: true }, t);
  await store.updateHotspot(bad.id, "cid_never", { active: true }, t);
  return { store, ok, bad };
}

test("wrangler.jsonc schedules the consent sweep with a cron trigger", () => {
  const cfg = readFileSync(new URL("../wrangler.jsonc", import.meta.url), "utf8");
  const m = /"triggers"\s*:\s*\{\s*"crons"\s*:\s*\[([^\]]*)\]/.exec(cfg);
  assert.ok(m, "triggers.crons missing");
  const crons = [...m[1].matchAll(/"([^"]+)"/g)].map((x) => x[1]);
  assert.ok(crons.length >= 1);
  for (const c of crons) assert.equal(c.trim().split(/\s+/).length, 5, `bad cron ${c}`);
});

test("scheduled() runs the consent sweep: unconsented hotspots go off, consented stay on", async () => {
  const DB = fakeD1();
  const { store, ok, bad } = await seed(DB);
  const { env: e } = env(DB);
  const c = ctx();
  await worker.scheduled({}, e, c.ctx);
  assert.equal(c.pending.length, 1);
  await Promise.all(c.pending);
  assert.equal((await store.hotspot(ok.id))!.active, true);
  assert.equal((await store.hotspot(bad.id))!.active, false);
});

test("scheduled() never rejects when the database fails", async () => {
  const broken: D1Like = {
    prepare() { throw new Error("D1 down"); },
    async batch() { throw new Error("D1 down"); },
  };
  const c = ctx();
  const errors: unknown[] = [];
  const orig = console.error;
  console.error = (...a: unknown[]) => { errors.push(a); };
  try {
    await worker.scheduled({}, env(broken).env, c.ctx);
    await Promise.all(c.pending); // must resolve, not reject
  } finally { console.error = orig; }
  assert.ok(errors.length >= 1);
});

test("fetch() serves /healthz from the API and falls back to static assets; sweeps once per isolate", async () => {
  const DB = fakeD1();
  const { store, bad } = await seed(DB);
  const { env: e, assetHits } = env(DB);
  const c1 = ctx();
  const h = await worker.fetch(new Request("https://node.example/healthz"), e, c1.ctx);
  assert.equal(h.status, 200);
  assert.deepEqual(assetHits, []);
  assert.equal(c1.pending.length, 1, "first request on a new DB schedules a sweep");
  await Promise.all(c1.pending);
  assert.equal((await store.hotspot(bad.id))!.active, false);

  const c2 = ctx();
  const page = await worker.fetch(new Request("https://node.example/some/page"), e, c2.ctx);
  assert.equal(await page.text(), "asset");
  assert.deepEqual(assetHits, ["/some/page"]);
  assert.equal(c2.pending.length, 0, "same isolate and DB: no second sweep");
});
