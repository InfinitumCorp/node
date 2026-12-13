// Scheduled retention pruning: rows past their period go even when nothing new arrives to trigger it.
import { test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import worker from "../src/worker.ts";
import { scheduleRetention } from "../src/server.ts";
import { d1, type D1Like, type Sql } from "../src/sql.ts";
import { nodeSqlite } from "../src/sqlite-node.ts";
import { ANALYTICS_RETENTION_MS, HISTORY_RETENTION_MS, openStore } from "../src/store.ts";

const DAY = 86_400_000;
const NOW = Date.UTC(2026, 11, 13, 12, 30);

/** Rows either side of each cutoff, inserted directly so no write path prunes them first. */
async function seed(sql: Sql, now: number) {
  const day0 = now - (now % DAY);
  const old = now - ANALYTICS_RETENTION_MS - DAY, fresh = now - ANALYTICS_RETENTION_MS + DAY;
  for (const [s, hour] of [["old", old], ["fresh", fresh]] as const) {
    await sql.run("INSERT INTO quality_samples (hotspot, area, hour, session, ok) VALUES ('h', 'gcpvj', ?, ?, 1)", hour, s);
    await sql.run("INSERT INTO venue_sessions (hotspot, hour, session) VALUES ('h', ?, ?)", hour, s);
  }
  // router-days: [name, started, last]
  for (const [router, started, last] of [
    ["old", now - HISTORY_RETENTION_MS - 2 * DAY, now - HISTORY_RETENTION_MS - DAY],
    ["fresh", now - HISTORY_RETENTION_MS + DAY, now - HISTORY_RETENTION_MS + DAY],
    ["long", now - HISTORY_RETENTION_MS - 2 * DAY, now - DAY],
  ] as const) await sql.run("INSERT INTO router_days (router, started_at, last_at, used_mb) VALUES (?, ?, ?, 1)", router, started, last);
  for (const [reason, day] of [["old", day0 - HISTORY_RETENTION_MS - DAY], ["fresh", day0 - HISTORY_RETENTION_MS]] as const)
    await sql.run("INSERT INTO problem_reports (hotspot, day, reason, n) VALUES ('h', ?, ?, 1)", day, reason);
  for (const [token, day] of [["old", day0 - DAY], ["fresh", day0]] as const)
    await sql.run("INSERT INTO problem_seen (hotspot, day, token) VALUES ('h', ?, ?)", day, token);
}

async function left(sql: Sql) {
  const col = async (table: string, c: string) => (await sql.all(`SELECT ${c} AS v FROM ${table} ORDER BY v`)).map((r) => String(r.v));
  return {
    quality: await col("quality_samples", "session"), venue: await col("venue_sessions", "session"),
    routerDays: await col("router_days", "router"), problems: await col("problem_reports", "reason"),
    seen: await col("problem_seen", "token"),
  };
}

const KEPT = { quality: ["fresh"], venue: ["fresh"], routerDays: ["fresh", "long"], problems: ["fresh"], seen: ["fresh"] };

test("pruneExpired() deletes only what is past its retention period", async () => {
  const sql = nodeSqlite(":memory:");
  const store = openStore(sql);
  await store.init();
  await seed(sql, NOW);
  await store.pruneExpired(NOW);
  assert.deepEqual(await left(sql), KEPT);
});

test("the Worker's daily cron prunes expired rows", async () => {
  const db = new DatabaseSync(":memory:");
  const DB: D1Like = {
    prepare: (q: string) => ({
      bind: (...args: unknown[]) => ({
        q,
        async run() { db.prepare(q).run(...(args as never[])); return {}; },
        async first<T>() { return (db.prepare(q).get(...(args as never[])) ?? null) as T | null; },
        async all<T>() { return { results: db.prepare(q).all(...(args as never[])) as T[] }; },
      }),
    }),
    async batch(statements: unknown[]) {
      for (const s of statements as { q: string }[]) db.exec(s.q);
      return [];
    },
  };
  const sql = d1(DB);
  await openStore(sql).init();
  await seed(sql, Date.now());
  const pending: Promise<unknown>[] = [];
  await worker.scheduled({}, { DB, ASSETS: { fetch: async () => new Response() } }, { waitUntil: (p) => void pending.push(p) });
  await Promise.all(pending);
  assert.deepEqual(await left(sql), KEPT);
});

test("the local server prunes at startup and again on its timer, surviving a failure", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  const errors = t.mock.method(console, "error", () => {});
  let calls = 0;
  const store = { pruneExpired: async () => { if (++calls === 2) throw new Error("db locked"); } };
  const timer = scheduleRetention(store as never, 1000);
  assert.equal(calls, 1);
  t.mock.timers.tick(1000);
  t.mock.timers.tick(1000);
  await new Promise((r) => setImmediate(r));
  assert.equal(calls, 3);
  assert.equal(errors.mock.callCount(), 1);
  clearInterval(timer);
});
