import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer, request } from "node:http";
import type { AddressInfo } from "node:net";
import { readFileSync } from "node:fs";
import { createNodeHandler } from "../src/server.ts";
import { nodeSqlite } from "../src/sqlite-node.ts";
import { openStore } from "../src/store.ts";

// Raw request so the path is sent exactly as written (fetch would normalise ../).
function get(port: number, path: string, method = "GET"): Promise<{ status: number; type: string; body: string }> {
  return new Promise((resolve, reject) => {
    const r = request({ port, host: "127.0.0.1", path, method }, (res) => {
      let body = "";
      res.on("data", (c) => (body += c));
      res.on("end", () => resolve({ status: res.statusCode!, type: String(res.headers["content-type"]), body }));
    });
    r.on("error", reject);
    r.end();
  });
}

test("local server: static files, SPA fallback, no traversal, _headers hidden, 405 on stray writes", async () => {
  const server = createServer(createNodeHandler({ store: openStore(nodeSqlite()), env: {}, verify: async () => null }));
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as AddressInfo).port;
  try {
    const index = readFileSync(new URL("../web/index.html", import.meta.url), "utf8");
    const js = await get(port, "/app.js");
    assert.equal(js.status, 200);
    assert.match(js.type, /javascript/);
    assert.equal(js.body, readFileSync(new URL("../web/app.js", import.meta.url), "utf8"));
    for (const p of ["/no/such/route", "/_headers", "/../package.json", "/%2e%2e/package.json", "/..%2fpackage.json"]) {
      const r = await get(port, p);
      assert.equal(r.status, 200, p);
      assert.equal(r.body, index, `${p} must fall back to index.html, not leak a file`);
    }
    assert.equal((await get(port, "/anything", "POST")).status, 405);
  } finally {
    server.close();
  }
});
