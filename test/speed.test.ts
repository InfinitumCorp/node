// The guest's speed test (web/speed.js): only Nøde's own answers may become a measurement.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { test } from "node:test";
import { createNodeHandler } from "../src/server.ts";
import { nodeSqlite } from "../src/sqlite-node.ts";
import { openStore } from "../src/store.ts";
// @ts-ignore: plain ESM browser module
import { speedTest } from "../web/speed.js";

const health = () => new Response('{"ok":true}', { headers: { "content-type": "application/json" } });
const script = () => new Response("x".repeat(250_000), { headers: { "content-type": "text/javascript; charset=utf-8" } });
const page = () => new Response("<html>Sign in to this network</html>", { headers: { "content-type": "text/html" } });
const error = (status: number) => () => new Response('{"error":"unreachable"}', { status, headers: { "content-type": "application/json" } });
const down = (): Response => { throw new TypeError("offline"); };

/** Runs the test against stand-in answers, on a clock where every request takes 100 ms. */
function run(healthz: () => Response, file: () => Response = script) {
  let at = 0;
  return speedTest(async (path: string) => { at += 100; return path === "/healthz" ? healthz() : file(); }, () => at);
}

test("Nøde's own answers give latency and download speed", async () => {
  assert.deepEqual(await run(health), { ok: true, latencyMs: 100, downMbps: 20 });
});

test("a sign-in page answering 200 is not a connection, and gets no speed", async () => {
  assert.deepEqual(await run(page, page), { ok: false, latencyMs: undefined });
  assert.deepEqual(await run(health, page), { ok: false, latencyMs: 100 });
});

test("a server error says nothing about the hotspot, and its body is never timed", async () => {
  for (const status of [429, 502, 504]) assert.equal(await run(error(status)), null);
  assert.deepEqual(await run(health, error(502)), { ok: true, latencyMs: 100 });
});

test("no answer at all is a failed connection", async () => {
  assert.deepEqual(await run(down), { ok: false, latencyMs: undefined });
  assert.deepEqual(await run(health, down), { ok: false, latencyMs: 100 });
});

test("what the local server really serves passes the checks", async () => {
  const handle = createNodeHandler({ store: openStore(nodeSqlite()), env: {} });
  const server = createServer((q, r) => void handle(q, r));
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  try {
    const result = await speedTest((path: string, init: RequestInit) => fetch(base + path, init));
    assert.equal(result.ok, true);
    assert.ok(result.downMbps > 0);
  } finally { server.close(); }
});
