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
