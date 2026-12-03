import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer, request } from "node:http";
import type { AddressInfo } from "node:net";
import { readFileSync } from "node:fs";
import { createNodeHandler } from "../src/server.ts";
import { CSP } from "../src/app.ts";
import { nodeSqlite } from "../src/sqlite-node.ts";
import { openStore } from "../src/store.ts";

const WEB = new URL("../web/", import.meta.url);
const index = readFileSync(new URL("index.html", WEB));

// Raw HTTP client: unlike fetch(), it sends the path exactly as written (no ../ normalisation).
function raw(port: number, method: string, path: string) {
  return new Promise<{ status: number; headers: Record<string, string | string[] | undefined>; body: Buffer }>((resolve, reject) => {
    const req = request({ host: "127.0.0.1", port, method, path }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => resolve({ status: res.statusCode!, headers: res.headers, body: Buffer.concat(chunks) }));
    });
    req.on("error", reject);
    req.end();
  });
}

async function boot() {
  const handler = createNodeHandler({ store: openStore(nodeSqlite()), env: {}, verify: async () => null });
  const srv = createServer(handler);
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
  return { port: (srv.address() as AddressInfo).port, close: () => srv.close() };
}

test("the root and unknown app routes get the web app's index.html with the page headers", async () => {
  const s = await boot();
  try {
    for (const path of ["/", "/some/deep/app/route", "/?code=abc"]) {
      const r = await raw(s.port, "GET", path);
      assert.equal(r.status, 200, path);
      assert.equal(r.headers["content-type"], "text/html; charset=utf-8", path);
      assert.equal(r.headers["cache-control"], "no-cache", path);
      assert.equal(r.headers["content-security-policy"], CSP, path);
      assert.equal(r.headers["x-content-type-options"], "nosniff", path);
      assert.equal(r.headers["referrer-policy"], "no-referrer", path);
      assert.ok(r.body.equals(index), `${path} serves index.html`);
    }
  } finally {
    s.close();
  }
});

test("assets are served with their own type and a cache lifetime; sw.js is never cached", async () => {
  const s = await boot();
  try {
    const hours = await raw(s.port, "GET", "/hours.js");
    assert.equal(hours.status, 200);
    assert.equal(hours.headers["content-type"], "text/javascript; charset=utf-8");
    assert.equal(hours.headers["cache-control"], "public, max-age=3600");
    assert.ok(hours.body.equals(readFileSync(new URL("hours.js", WEB))));

    const css = await raw(s.port, "GET", "/styles.css");
    assert.equal(css.headers["content-type"], "text/css; charset=utf-8");

    const sw = await raw(s.port, "GET", "/sw.js");
    assert.equal(sw.headers["cache-control"], "no-cache", "the service worker must be re-checked on every load");

    const manifest = await raw(s.port, "GET", "/manifest.webmanifest");
    assert.equal(manifest.headers["content-type"], "application/manifest+json");
  } finally {
    s.close();
  }
});

test("_headers is not served, and paths that try to leave web/ get the app page instead", async () => {
  const s = await boot();
  try {
    const headers = await raw(s.port, "GET", "/_headers");
    assert.ok(headers.body.equals(index), "_headers is not published");

    // The WHATWG URL parser resolves encoded dot segments too, so these must never reach a file outside web/.
    for (const path of ["/%2e%2e/package.json", "/%2e%2e/%2e%2e/etc/passwd", "/..%2fpackage.json", "/..%5cpackage.json"]) {
      const r = await raw(s.port, "GET", path);
      assert.equal(r.status, 200, path);
      assert.ok(r.body.equals(index), `${path} must not serve a file outside web/`);
    }
  } finally {
    s.close();
  }
});

test("write methods on static paths are refused with 405 JSON", async () => {
  const s = await boot();
  try {
    for (const method of ["POST", "PUT", "DELETE"]) {
      const r = await raw(s.port, method, "/hours.js");
      assert.equal(r.status, 405, method);
      assert.equal(r.headers["content-type"], "application/json", method);
      assert.deepEqual(JSON.parse(r.body.toString()), { error: "Method not allowed." });
    }
  } finally {
    s.close();
  }
});

test("HEAD on a static path is served like GET", async () => {
  const s = await boot();
  try {
    const r = await raw(s.port, "HEAD", "/");
    assert.equal(r.status, 200);
  } finally {
    s.close();
  }
});

test("the public deletion page is served at /account/delete with no script and links to the in-app control", async () => {
  const page = readFileSync(new URL("account/delete/index.html", WEB));
  const s = await boot();
  try {
    for (const path of ["/account/delete", "/account/delete/"]) {
      const r = await raw(s.port, "GET", path);
      assert.equal(r.status, 200, path);
      assert.equal(r.headers["content-type"], "text/html; charset=utf-8", path);
      assert.ok(r.body.equals(page), `${path} serves the deletion page, not the app index`);
    }
  } finally {
    s.close();
  }
  const html = page.toString("utf8");
  assert.doesNotMatch(html, /<script\b/i, "no script: it must work under script-src 'self' without extra scripts");
  assert.match(html, /href="\/#\/privacy"/);
  assert.match(html, /Delete my Nøde data/);
});

test("the privacy policy is served at /privacy with no script", async () => {
  const page = readFileSync(new URL("privacy/index.html", WEB));
  const s = await boot();
  try {
    for (const path of ["/privacy", "/privacy/"]) {
      const r = await raw(s.port, "GET", path);
      assert.equal(r.status, 200, path);
      assert.equal(r.headers["content-type"], "text/html; charset=utf-8", path);
      assert.ok(r.body.equals(page), `${path} serves the policy, not the app index`);
    }
  } finally {
    s.close();
  }
  assert.doesNotMatch(page.toString("utf8"), /<script\b/i);
});
