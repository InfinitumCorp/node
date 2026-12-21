import { test } from "node:test";
import assert from "node:assert/strict";
import { nodeSqlite, closeAllNodeSqlite } from "../src/sqlite-node.ts";

test("nodeSqlite batch is atomic like D1: a failing statement rolls back the earlier ones", async () => {
  const sql = nodeSqlite();
  await assert.rejects(sql.batch(["CREATE TABLE t (a INTEGER)", "INSERT INTO t VALUES (1)", "INSERT INTO missing VALUES (1)"]));
  await assert.rejects(sql.get("SELECT * FROM t"), /no such table/);
  await sql.batch(["CREATE TABLE t (a INTEGER)", "INSERT INTO t VALUES (1)"]);
  assert.equal(((await sql.get("SELECT a FROM t")) as { a: number }).a, 1);
  closeAllNodeSqlite();
});

test("nodeSqlite batch surfaces the original error even when the transaction is already gone", async () => {
  const sql = nodeSqlite();
  await assert.rejects(sql.batch(["CREATE TABLE u (a INTEGER)", "COMMIT", "INSERT INTO missing VALUES (1)"]), /no such table: missing/);
  closeAllNodeSqlite();
});

test("nodeSqlite binds undefined as NULL like the D1 adapter", async () => {
  const sql = nodeSqlite();
  await sql.run("CREATE TABLE n (a INTEGER, b TEXT)");
  await sql.run("INSERT INTO n VALUES (?, ?)", undefined, "x");
  const row = (await sql.get("SELECT a, b FROM n")) as { a: number | null; b: string };
  assert.equal(row.a, null);
  assert.equal(row.b, "x");
  closeAllNodeSqlite();
});

test("closeAllNodeSqlite is idempotent and tolerates already-closed handles", () => {
  nodeSqlite();
  closeAllNodeSqlite();
  assert.doesNotThrow(() => closeAllNodeSqlite());
});
