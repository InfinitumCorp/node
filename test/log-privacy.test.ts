import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { readdirSync, readFileSync } from "node:fs";
import { createNodeHandler } from "../src/server.ts";
import { nodeSqlite } from "../src/sqlite-node.ts";
import { openStore } from "../src/store.ts";

// STORE-LAUNCH-RULES §3 and docs/play-data-safety.md open item 3: the guest search sends
// lat/lng, and the app must not write a guest's location to its own logs. The statements
// below pin the only console output the server code can produce. Each one logs a fixed
// string or an error message, never a request URL, body, header or coordinate. A new
// console call makes this test fail so the author has to say what it logs.

const src = new URL("../src/", import.meta.url);

test("the server code has exactly these console calls, and none logs request data", () => {
  const found: string[] = [];
  for (const name of readdirSync(src)) {
    if (!name.endsWith(".ts")) continue;
    readFileSync(new URL(name, src), "utf8")
      .split("\n")
      .forEach((line, i) => {
        if (/console\./.test(line)) found.push(`${name}:${i + 1}: ${line.trim()}`);
      });
  }
  assert.deepEqual(
    found.map((l) => l.replace(/:\d+: /, ": ")).sort(),
    [
      'app.ts: console.error("node: unexpected error", e instanceof Error ? e.message : e);',
      'server.ts: console.error("node: unexpected error", e instanceof Error ? e.message : e);',
      'server.ts: createServer(createNodeHandler()).listen(port, () => console.log(`Nøde listening on http://localhost:${port}`));',
    ].sort(),
    "a new console call needs a review for guest location and other personal data",
  );
});

test("an unexpected error logs its message only, not the guest's search", async () => {
  const real = openStore(nodeSqlite());
  const store = Object.assign(Object.create(real), {
    nearby: async () => {
      throw new Error("storage unavailable");
    },
  }) as typeof real;
  const handler = createNodeHandler({ store, env: {}, now: () => Date.parse("2026-12-03T10:00:00Z") });
  const srv = createServer(handler);
  await new Promise<void>((r) => srv.listen(0, r));
  const base = `http://127.0.0.1:${(srv.address() as AddressInfo).port}`;
  const logged: unknown[][] = [];
  const original = console.error;
  console.error = (...args: unknown[]) => {
    logged.push(args);
  };
  try {
    const r = await fetch(`${base}/api/hotspots?lat=51.5072&lng=-0.1276`);
    assert.equal(r.status, 500);
  } finally {
    console.error = original;
    srv.close();
  }
  assert.deepEqual(logged, [["node: unexpected error", "storage unavailable"]]);
  assert.equal(JSON.stringify(logged).includes("51.5072"), false, "the guest's latitude is not logged");
});
