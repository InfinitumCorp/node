import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer, request } from "node:http";
import type { AddressInfo } from "node:net";
import { createApp } from "../src/app.ts";
import { createNodeHandler, MAX_REQUEST_BYTES } from "../src/server.ts";
import { nodeSqlite } from "../src/sqlite-node.ts";
import { openStore } from "../src/store.ts";

const app = () => createApp({ store: openStore(nodeSqlite()), env: {}, verify: async () => null });

test("an oversized body is rejected with 413 by the API", async () => {
  const big = JSON.stringify({ kind: "visit", hotspot: "hs_x", session: "s", pad: "x".repeat(20_000) });
  const r = await app()(new Request("https://node.test/api/telemetry", { method: "POST", headers: { "content-type": "application/json" }, body: big }));
  assert.equal(r!.status, 413);
});

test("the API stops reading a streamed body once it passes the cap", async () => {
  let pulled = 0;
  const chunk = new Uint8Array(4096).fill(0x20);
  const stream = new ReadableStream<Uint8Array>({
    pull(c) { pulled++; if (pulled > 1000) c.close(); else c.enqueue(chunk); },
  });
  const req = new Request("https://node.test/api/telemetry", { method: "POST", headers: { "content-type": "application/json" }, body: stream, duplex: "half" } as RequestInit);
  const r = await app()(req);
  assert.equal(r!.status, 413);
  assert.ok(pulled < 20, `read ${pulled} chunks before giving up`);
});

test("multi-byte text counts in bytes, not characters", async () => {
  const body = JSON.stringify({ kind: "visit", hotspot: "hs_x", session: "s", pad: "ø".repeat(9000) }); // ~9k chars, ~18k bytes
  const r = await app()(new Request("https://node.test/api/telemetry", { method: "POST", headers: { "content-type": "application/json" }, body }));
  assert.equal(r!.status, 413);
});

test("the local server refuses bodies over its hard cap without buffering them", async () => {
  const srv = createServer(createNodeHandler({ store: openStore(nodeSqlite()), env: {}, verify: async () => null }));
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
  const port = (srv.address() as AddressInfo).port;
  try {
    // Declared too large: refused from the header alone.
    const declared = await new Promise<number>((resolve, reject) => {
      const q = request({ host: "127.0.0.1", port, method: "POST", path: "/api/telemetry", headers: { "content-type": "application/json", "content-length": String(MAX_REQUEST_BYTES + 1) } }, (res) => { res.resume(); resolve(res.statusCode!); });
      q.on("error", reject);
      q.write("{");
      // never send the rest
    });
    assert.equal(declared, 413);

    // Chunked with no length: refused once the stream crosses the cap.
    const chunked = await new Promise<number>((resolve, reject) => {
      const q = request({ host: "127.0.0.1", port, method: "POST", path: "/api/telemetry", headers: { "content-type": "application/json" } }, (res) => { res.resume(); resolve(res.statusCode!); });
      q.on("error", () => {}); // the server may close the socket while we are still writing
      const piece = Buffer.alloc(64 * 1024, 0x20);
      let sent = 0;
      const pump = () => {
        while (sent <= MAX_REQUEST_BYTES + piece.length) { sent += piece.length; if (!q.write(piece)) { q.once("drain", pump); return; } }
        q.end();
      };
      pump();
      setTimeout(() => reject(new Error("no response")), 5000).unref();
    });
    assert.equal(chunked, 413);
  } finally {
    srv.closeAllConnections();
    srv.close();
  }
});
