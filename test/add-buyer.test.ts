import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { DatabaseSync } from "node:sqlite";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { nodeSqlite } from "../src/sqlite-node.ts";
import { openStore, sha256 } from "../src/store.ts";

// Runs scripts/add-buyer.ts, the only way to issue a data-license key, as an operator would.
// Two paths: the default writes a key into the local SQLite file (NODE_DB); --d1 writes nothing and
// prints the key plus an INSERT for production D1. The promises under test: the key is printed once and
// only its hash is stored; the --d1 SQL applies cleanly to the real schema and authenticates that key;
// and a bad invocation changes nothing.

// fileURLToPath, not URL.pathname: on Windows pathname is "/C:/..." which spawn rejects as a cwd (status null).
const root = fileURLToPath(new URL("..", import.meta.url));
const script = "scripts/add-buyer.ts";

function run(args: string[], dbPath: string) {
  return spawnSync(process.execPath, [script, ...args], {
    cwd: root,
    env: { ...process.env, NODE_DB: dbPath },
    encoding: "utf8",
  });
}

// Handles opened by a test are closed before the temp folder is removed: on Windows an open
// SQLite file cannot be deleted (EPERM), so the cleanup must come after close.
let handles: { close(): void }[] = [];
function track<T extends { close(): void }>(h: T): T {
  handles.push(h);
  return h;
}

function withTempDb(fn: (dir: string, dbPath: string) => Promise<void>) {
  return async () => {
    const dir = mkdtempSync(join(tmpdir(), "node-add-buyer-"));
    try {
      await fn(dir, join(dir, "node.db"));
    } finally {
      for (const h of handles.splice(0)) h.close();
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  };
}

test("add-buyer: bad arguments print usage, exit 1 and touch nothing", withTempDb(async (_dir, dbPath) => {
  const noArgs = run([], dbPath);
  assert.equal(noArgs.status, 1);
  assert.match(noArgs.stderr, /usage: add-buyer/);

  const badProduct = run(["Metro ISP", "LIC-1", "radar"], dbPath);
  assert.equal(badProduct.status, 1);
  assert.match(badProduct.stderr, /usage: add-buyer/);
  assert.equal(badProduct.stdout, "", "no key is printed for a bad product");

  const noProducts = run(["Metro ISP", "LIC-1", ","], dbPath);
  assert.equal(noProducts.status, 1);

  assert.equal(existsSync(dbPath), false, "no database file is created on bad input");
}));

test("add-buyer: default path stores only the key's hash and the key authenticates", withTempDb(async (_dir, dbPath) => {
  const res = run(["Metro ISP planning", "LIC-2026-001", "connectivity,venue_activity"], dbPath);
  assert.equal(res.status, 0, res.stderr);
  const key = res.stdout.trim();
  assert.match(key, /^nb_[A-Za-z0-9_-]{32}$/, "the key is printed once in the nb_ format");

  const store = openStore(track(nodeSqlite(dbPath)));
  const buyer = await store.buyer(key);
  assert.deepEqual(buyer, { name: "Metro ISP planning", products: ["connectivity", "venue_activity"], license: "LIC-2026-001" });
  assert.equal(await store.buyer("nb_not-the-key"), null, "a wrong key does not authenticate");

  // Only the hash is stored: the plain key appears nowhere in the file.
  const db = new DatabaseSync(dbPath);
  const rows = db.prepare("SELECT key_hash FROM buyers").all() as { key_hash: string }[];
  db.close();
  assert.deepEqual(rows.map((r) => r.key_hash), [await sha256(key)]);
}));

test("add-buyer --d1: prints a key and an INSERT that applies to the real schema, and writes nothing locally", withTempDb(async (_dir, dbPath) => {
  const res = run(["Coastal Networks", "LIC-2026-002", "connectivity", "--d1"], dbPath);
  assert.equal(res.status, 0, res.stderr);
  assert.equal(existsSync(dbPath), false, "--d1 does not write the local database");

  const keyLine = res.stdout.split("\n").find((l) => l.startsWith("key (give to the buyer, shown once): "));
  const sqlLine = res.stdout.split("\n").find((l) => l.startsWith("sql: "));
  assert.ok(keyLine && sqlLine, `both lines are printed:\n${res.stdout}`);
  const key = keyLine.slice("key (give to the buyer, shown once): ".length);
  const sql = sqlLine.slice("sql: ".length);
  assert.match(key, /^nb_[A-Za-z0-9_-]{32}$/);
  assert.ok(sql.includes(`'${await sha256(key)}'`), "the INSERT stores the key's hash");
  assert.ok(!sql.includes(key), "the INSERT never contains the plain key");

  // Create the schema the way the server does, then run the printed INSERT against it.
  const store = openStore(track(nodeSqlite(dbPath)));
  assert.equal(await store.buyer("warm-up"), null);
  const db = new DatabaseSync(dbPath);
  db.exec(sql);
  db.close();
  assert.deepEqual(await store.buyer(key), { name: "Coastal Networks", products: ["connectivity"], license: "LIC-2026-002" });
}));

test("add-buyer --d1: quotes names with apostrophes so the INSERT stays valid", withTempDb(async (_dir, dbPath) => {
  const name = "O'Brien's \"Wi-Fi\" co";
  const res = run([name, "LIC-O'9", "venue_activity", "--d1"], dbPath);
  assert.equal(res.status, 0, res.stderr);
  const sql = res.stdout.split("\n").find((l) => l.startsWith("sql: "))!.slice("sql: ".length);
  const key = res.stdout.split("\n").find((l) => l.startsWith("key "))!.split(": ")[1];

  const store = openStore(track(nodeSqlite(dbPath)));
  await store.buyer("warm-up");
  const db = new DatabaseSync(dbPath);
  db.exec(sql);
  db.close();
  assert.deepEqual(await store.buyer(key), { name, products: ["venue_activity"], license: "LIC-O'9" });
}));
