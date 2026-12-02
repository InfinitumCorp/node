import { test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { d1, SCHEMA, type D1Like } from "../src/sql.ts";
import { nodeSqlite } from "../src/sqlite-node.ts";

// The two SQL adapters every store query goes through: node:sqlite (local runs and tests) and the
// Cloudflare D1 wrapper (production). Their rules are small but load-bearing: undefined becomes NULL,
// a missing row is undefined, and batch runs statements in order.

test("node:sqlite adapter binds arguments, maps undefined to NULL and returns undefined for no row", async () => {
  const sql = nodeSqlite();
  await sql.batch(["CREATE TABLE t (id TEXT PRIMARY KEY, note TEXT)"]);
  await sql.run("INSERT INTO t (id, note) VALUES (?, ?)", "a", undefined);
  await sql.run("INSERT INTO t (id, note) VALUES (?, ?)", "b", "hello");

  const a = await sql.get<{ id: string; note: string | null }>("SELECT id, note FROM t WHERE id = ?", "a");
  assert.deepEqual(plain(a), { id: "a", note: null }, "undefined is stored as NULL, not as the text 'undefined'");

  const missing = await sql.get("SELECT id FROM t WHERE id = ?", "nope");
  assert.equal(missing, undefined);

  const all = await sql.all<{ id: string }>("SELECT id FROM t ORDER BY id");
  assert.deepEqual(all.map((r) => r.id), ["a", "b"]);
});

test("node:sqlite batch runs every statement in order, and a failing statement stops it", async () => {
  const sql = nodeSqlite();
  await sql.batch([
    "CREATE TABLE order_check (n INTEGER)",
    "INSERT INTO order_check (n) VALUES (1)",
    "INSERT INTO order_check (n) VALUES (2)",
  ]);
  assert.deepEqual((await sql.all<{ n: number }>("SELECT n FROM order_check ORDER BY n")).map((r) => r.n), [1, 2]);

  await assert.rejects(sql.batch(["INSERT INTO order_check (n) VALUES (3)", "NOT VALID SQL"]));
  const after = await sql.all<{ n: number }>("SELECT n FROM order_check ORDER BY n");
  assert.deepEqual(after.map((r) => r.n), [1, 2, 3], "statements before the failure have already run");
});

// node:sqlite returns null-prototype rows; compare them as plain objects.
const plain = <T>(v: T): T => (v === undefined ? v : JSON.parse(JSON.stringify(v)));

// A minimal D1Like over node:sqlite: enough to observe what the adapter passes to prepare/bind/batch.
function recordingD1() {
  const db = new DatabaseSync(":memory:");
  const seen: { sql: string; args: unknown[] }[] = [];
  const batchCalls: string[][] = [];
  const binding: D1Like = {
    prepare(sql: string) {
      return {
        bind(...args: unknown[]) {
          seen.push({ sql, args });
          return {
            sql,
            run: async () => { db.prepare(sql).run(...(args as never[])); return {}; },
            first: async <T>() => (db.prepare(sql).get(...(args as never[])) ?? null) as T | null,
            all: async <T>() => ({ results: db.prepare(sql).all(...(args as never[])) as T[] }),
          };
        },
      };
    },
    async batch(statements: unknown[]) {
      batchCalls.push(statements.map((s) => (s as { sql: string }).sql));
      for (const s of statements as { sql: string }[]) db.prepare(s.sql).run();
      return [];
    },
  };
  return { db, binding, seen, batchCalls };
}

test("the D1 adapter maps undefined to null, returns undefined for no row and passes rows through", async () => {
  const { db, binding, seen } = recordingD1();
  const sql = d1(binding);
  db.exec("CREATE TABLE t (id TEXT PRIMARY KEY, note TEXT)");

  await sql.run("INSERT INTO t (id, note) VALUES (?, ?)", "a", undefined);
  assert.deepEqual(seen.at(-1)?.args, ["a", null], "undefined is bound as null before it reaches D1");
  assert.equal((db.prepare("SELECT note FROM t WHERE id = 'a'").get() as { note: unknown }).note, null);

  assert.deepEqual(plain(await sql.get("SELECT id, note FROM t WHERE id = ?", "a")), { id: "a", note: null });
  assert.equal(await sql.get("SELECT id FROM t WHERE id = ?", "missing"), undefined, "first() returning null becomes undefined");
  assert.deepEqual(plain(await sql.all("SELECT id, note FROM t")), [{ id: "a", note: null }]);
});

test("the D1 adapter sends a batch as one call with each statement prepared and bound", async () => {
  const { binding, batchCalls } = recordingD1();
  const sql = d1(binding);
  await sql.batch(["CREATE TABLE x (a INTEGER)", "CREATE INDEX x_a ON x(a)"]);
  assert.equal(batchCalls.length, 1, "one D1 batch, not one call per statement");
  assert.deepEqual(batchCalls[0], ["CREATE TABLE x (a INTEGER)", "CREATE INDEX x_a ON x(a)"]);
});

test("the schema applies cleanly twice on node:sqlite, so a restart or a second store is harmless", async () => {
  const sql = nodeSqlite();
  await sql.batch(SCHEMA);
  await sql.batch(SCHEMA);
  const tables = (await sql.all<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table'")).map((r) => r.name);
  for (const t of ["accounts", "consent_ledger", "hotspots", "routers", "quality_samples", "venue_sessions", "buyers", "report_log"]) {
    assert.ok(tables.includes(t), `table ${t} exists`);
  }
});
