import { fileURLToPath } from "node:url";
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { closeAllNodeSqlite, nodeSqlite } from "../src/sqlite-node.ts";
import { openStore } from "../src/store.ts";
import { MAX_NAME, d1Insert, newBuyerKey, parseAddBuyerArgs, shellQuote, sqlQuote } from "../src/buyers.ts";

const NASTY = `O'Brien "Data" $HOME \`id\` \\ ; DROP TABLE buyers; --`;

test("parseAddBuyerArgs: happy path, --d1 anywhere, trims, dedupes in catalogue order", () => {
  assert.deepEqual(parseAddBuyerArgs(["Metro ISP", "LIC-1", "connectivity"]),
    { name: "Metro ISP", license: "LIC-1", products: ["connectivity"], d1: false });
  assert.deepEqual(parseAddBuyerArgs(["--d1", "  Acme ", " LIC-2 ", "venue_activity, connectivity,venue_activity,"]),
    { name: "Acme", license: "LIC-2", products: ["connectivity", "venue_activity"], d1: true });
});

test("parseAddBuyerArgs: rejects missing, unknown and malformed input", () => {
  const bad: [string[], RegExp][] = [
    [[], /buyer name is required/],
    [["  ", "LIC", "connectivity"], /buyer name is required/],
    [["Acme"], /license reference is required/],
    [["Acme", "LIC"], /at least one product/],
    [["Acme", "LIC", ",,"], /at least one product/],
    [["Acme", "LIC", "connectivity,raw_locations"], /unknown product "raw_locations"/],
    [["Acme", "LIC", "connectivity", "extra"], /too many arguments/],
    [["Acme", "LIC", "connectivity", "--prod"], /unknown option --prod/],
    [["Ac\nme", "LIC", "connectivity"], /control characters/],
    [["Acme", "LIC\u0000", "connectivity"], /control characters/],
    [["Ac\u2028me", "LIC", "connectivity"], /control characters/],
    [["x".repeat(MAX_NAME + 1), "LIC", "connectivity"], /longer than/],
  ];
  for (const [argv, re] of bad) assert.throws(() => parseAddBuyerArgs(argv), re, JSON.stringify(argv));
  assert.equal(parseAddBuyerArgs(["x".repeat(MAX_NAME), "LIC", "connectivity"]).name.length, MAX_NAME);
});

test("sqlQuote / shellQuote escape quotes", () => {
  assert.equal(sqlQuote("O'Brien"), "'O''Brien'");
  assert.equal(shellQuote("it's"), `'it'\\''s'`);
});

test("shellQuote round-trips arbitrary text through a real POSIX shell", () => {
  for (const s of [NASTY, "", "'", "''", "a'b'c", "$(echo pwned)", "!x", "* ?"]) {
    const out = execFileSync("sh", ["-c", `printf '%s' ${shellQuote(s)}`], { encoding: "utf8" });
    assert.equal(out, s);
  }
});

test("newBuyerKey: nb_ prefix, 32 base64url chars, unique", () => {
  const a = newBuyerKey(), b = newBuyerKey();
  assert.match(a, /^nb_[A-Za-z0-9_-]{32}$/);
  assert.notEqual(a, b);
});

test("d1Insert: executed SQL creates a buyer the API resolves by key, even with hostile names", async () => {
  const store = openStore(nodeSqlite());
  await store.buyer("nb_init"); // create schema
  const dir = mkdtempSync(join(tmpdir(), "node-buyers-"));
  try {
    const path = join(dir, "t.db");
    const file = openStore(nodeSqlite(path));
    await file.buyer("nb_init");
    const key = newBuyerKey();
    const { sql, command } = await d1Insert({ name: NASTY, license: "LIC-'9'", products: ["connectivity", "venue_activity"] }, key, 1765000000000.7);
    assert.ok(!sql.includes(key), "plaintext key must not be in the SQL");
    assert.match(sql, /, 1765000000000\);$/);
    // The command must hand the exact SQL to wrangler as one argument.
    const argv = execFileSync("sh", ["-c", `set -- ${command.slice("npx wrangler@4 d1 execute node --remote --command ".length)}; printf '%s' "$#:$1"`], { encoding: "utf8" });
    assert.equal(argv, `1:${sql}`);
    assert.ok(command.startsWith("npx wrangler@4 d1 execute node --remote --command '"));
    // Run it for real against SQLite (same dialect as D1): exactly one row, nothing dropped.
    const raw = nodeSqlite(path);
    await raw.batch([sql]);
    assert.deepEqual(await file.buyer(key), { name: NASTY, products: ["connectivity", "venue_activity"], license: "LIC-'9'" });
    assert.equal((await raw.get<{ n: number }>("SELECT COUNT(*) AS n FROM buyers"))!.n, 1);
    assert.equal(await file.buyer(newBuyerKey()), null);
  } finally {
    closeAllNodeSqlite();
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test("add-buyer script: usage error exits 1 without writing; --d1 prints key, sql and command", () => {
  const script = fileURLToPath(new URL("../scripts/add-buyer.ts", import.meta.url));
  const dir = mkdtempSync(join(tmpdir(), "node-buyers-"));
  try {
    const env = { ...process.env, NODE_DB: join(dir, "x.db") };
    assert.throws(() => execFileSync(process.execPath, [script, "Acme", "LIC", "nope"], { env, stdio: "pipe" }),
      (e: { status: number; stderr: Buffer }) => e.status === 1 && /unknown product/.test(String(e.stderr)) && /usage:/.test(String(e.stderr)));
    const out = execFileSync(process.execPath, [script, "Acme", "LIC-1", "connectivity", "--d1"], { env, encoding: "utf8" });
    assert.match(out, /^key \(give to the buyer, shown once\): nb_[A-Za-z0-9_-]{32}\n/);
    assert.match(out, /\nsql: INSERT INTO buyers .*'Acme'.*'\["connectivity"\]'.*'LIC-1'/);
    assert.match(out, /\nrun: npx wrangler@4 d1 execute node --remote --command 'INSERT/);
  } finally {
    closeAllNodeSqlite();
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});
