import { test } from "node:test";
import assert from "node:assert/strict";
import { d1, type D1Like } from "../src/sql.ts";

function fakeD1(first: unknown, results: unknown[] = []) {
  const calls: { sql: string; args: unknown[] }[] = [];
  let batched: unknown[] = [];
  const db: D1Like = {
    prepare: (sql) => ({
      bind: (...args) => {
        const call = { sql, args };
        calls.push(call);
        return { ...call, run: async () => ({}), first: async <T>() => first as T | null, all: async <T>() => ({ results: results as T[] }) };
      },
    }),
    batch: async (s) => { batched = s; return []; },
  };
  return { db, calls, batched: () => batched };
}

test("d1 adapter binds undefined as NULL and passes other values through", async () => {
  const f = fakeD1(null);
  await d1(f.db).run("INSERT INTO t VALUES (?, ?, ?)", undefined, "x", 0);
  assert.deepEqual(f.calls[0].args, [null, "x", 0]);
});

test("d1 adapter get() returns undefined for no row, all() returns the rows", async () => {
  assert.equal(await d1(fakeD1(null).db).get("SELECT 1"), undefined);
  assert.deepEqual(await d1(fakeD1({ a: 1 }).db).get("SELECT 1"), { a: 1 });
  assert.deepEqual(await d1(fakeD1(null, [{ a: 1 }, { a: 2 }]).db).all("SELECT a"), [{ a: 1 }, { a: 2 }]);
});

test("d1 adapter batch() prepares every statement in a single D1 batch", async () => {
  const f = fakeD1(null);
  await d1(f.db).batch(["A", "B", "C"]);
  assert.deepEqual(f.calls.map((c) => c.sql), ["A", "B", "C"]);
  assert.equal(f.batched().length, 3);
});
