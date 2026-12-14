import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { MAX_BODY, clientAddress, clientTag, createHandler, rewriteLocation, upstreamHeaders } from "./server.mjs";

test("redirects stay on the mirror; others are left alone", () => {
  const up = "https://node.infinitumcorporation.ai";
  assert.equal(rewriteLocation(`${up}/host?x=1`, "https://node-ru.infinitumcorporation.ai", up), "https://node-ru.infinitumcorporation.ai/host?x=1");
  assert.equal(rewriteLocation("https://ru.id.cumuluscloud.app/x", "https://node-ru.infinitumcorporation.ai", up), "https://ru.id.cumuluscloud.app/x");
});

test("cookies and a forged marker are not passed on; the mirror marker is set", () => {
  const h = upstreamHeaders({ host: "x", cookie: "a=1", "x-node-mirror": "nope", authorization: "Bearer t" });
  assert.deepEqual(h, { authorization: "Bearer t", "x-node-mirror": "ru" });
});

test("passes requests through and keeps API answers out of the CDN", async () => {
  const seen = [];
  const upstream = createServer((req, res) => {
    seen.push({ url: req.url, mirror: req.headers["x-node-mirror"], method: req.method });
    if (req.url === "/go") { res.writeHead(302, { location: `http://127.0.0.1:${upstream.address().port}/there` }); return res.end(); }
    res.writeHead(200, { "content-type": "application/json", "cache-control": "public, max-age=60", "set-cookie": "x=1" });
    res.end(JSON.stringify({ ok: true }));
  });
  await new Promise((r) => upstream.listen(0, r));
  const base = `http://127.0.0.1:${upstream.address().port}`;
  const mirror = createServer(createHandler(base));
  await new Promise((r) => mirror.listen(0, r));
  const m = `http://127.0.0.1:${mirror.address().port}`;

  const r = await fetch(`${m}/api/config`);
  assert.equal(r.status, 200);
  assert.deepEqual(await r.json(), { ok: true });
  assert.equal(r.headers.get("cache-control"), "private, no-store");
  assert.equal(r.headers.get("set-cookie"), null);
  assert.equal(seen[0].mirror, "ru");

  const g = await fetch(`${m}/go`, { redirect: "manual", headers: { "x-forwarded-host": "ru.node.example" } });
  assert.equal(g.headers.get("location"), "https://ru.node.example/there");

  const big = await fetch(`${m}/api/telemetry`, { method: "POST", body: "x".repeat(MAX_BODY + 1) });
  assert.equal(big.status, 413);
  assert.ok(!seen.some((s) => s.url === "/api/telemetry"), "an oversized body never reaches Nøde");
  const ok = await fetch(`${m}/api/telemetry`, { method: "POST", body: "{}" });
  assert.equal(ok.status, 200);
  mirror.close(); upstream.close();
});

test("the per-client tag is opaque, stable and only sent when a secret is set", () => {
  assert.equal(clientTag("203.0.113.5", ""), "");
  const a = clientTag("203.0.113.5", "s3cret"), b = clientTag("203.0.113.5", "s3cret");
  assert.equal(a, b);
  assert.match(a, /^[A-Za-z0-9_-]{22}\.[A-Za-z0-9_-]{22}$/);
  assert.ok(!a.includes("203"));
  assert.notEqual(clientTag("203.0.113.6", "s3cret"), a);
  assert.equal(clientAddress({ "x-forwarded-for": "203.0.113.5, 35.191.0.1" }), "203.0.113.5");
  const h = upstreamHeaders({ "x-node-mirror-client": "forged.tag", "x-forwarded-for": "1.2.3.4" }, a);
  assert.equal(h["x-node-mirror-client"], a);
  assert.equal(h["x-forwarded-for"], undefined);
  assert.equal(upstreamHeaders({ "x-node-mirror-client": "forged.tag" })["x-node-mirror-client"], undefined);
});

test("the mirror's own health check answers even when the upstream is down", async () => {
  const mirror = createServer(createHandler("http://127.0.0.1:9"));
  await new Promise((r) => mirror.listen(0, r));
  try {
    const r = await fetch(`http://127.0.0.1:${mirror.address().port}/__mirror/health`);
    assert.equal(r.status, 200);
    assert.equal(await r.text(), "ok");
    assert.equal(r.headers.get("cache-control"), "no-store");
    const down = await fetch(`http://127.0.0.1:${mirror.address().port}/healthz`);
    assert.ok(down.status >= 500, `upstream down should be a 5xx, got ${down.status}`);
  } finally {
    mirror.close();
  }
});

test("only plain paths are passed upstream, so the upstream host can't be changed", async () => {
  const { connect } = await import("node:net");
  const mirror = createServer(createHandler("http://127.0.0.1:9"));
  await new Promise((r) => mirror.listen(0, r));
  const raw = (target) => new Promise((resolve, reject) => {
    const s = connect(mirror.address().port, "127.0.0.1", () => s.end(`GET ${target} HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n`));
    let data = "";
    s.on("data", (d) => { data += d; });
    s.on("end", () => resolve(data.split(" ")[1]));
    s.on("error", reject);
  });
  try {
    for (const t of ["@evil.example/", "//evil.example/x", "http://evil.example/x"]) assert.equal(await raw(t), "400", t);
    assert.equal(await raw("/__mirror/health"), "200");
  } finally {
    mirror.close();
  }
});

test("a slow upstream gets a 504 instead of holding the request", async () => {
  const upstream = createServer(() => { /* never answers */ });
  await new Promise((r) => upstream.listen(0, r));
  const mirror = createServer(createHandler(`http://127.0.0.1:${upstream.address().port}`, "", 200));
  await new Promise((r) => mirror.listen(0, r));
  try {
    const r = await fetch(`http://127.0.0.1:${mirror.address().port}/api/config`);
    assert.equal(r.status, 504);
  } finally {
    mirror.close();
    upstream.closeAllConnections?.();
    upstream.close();
  }
});

test("an upstream that stalls or drops mid-answer gets a 504 or 502, not a broken 200 or a 500", async () => {
  const upstream = createServer((req, res) => {
    res.writeHead(200, { "content-type": "application/json", "content-length": "100" });
    res.write('{"ok":');
    if (req.url === "/drop") setTimeout(() => res.destroy(), 20);
  });
  await new Promise((r) => upstream.listen(0, r));
  const handle = createHandler(`http://127.0.0.1:${upstream.address().port}`, "", 500);
  // The same last resort as the real server: an error the handler lets through is a 500.
  const mirror = createServer((req, res) => handle(req, res).catch(() => { res.writeHead(500); res.end("mirror error"); }));
  await new Promise((r) => mirror.listen(0, r));
  const m = `http://127.0.0.1:${mirror.address().port}`;
  try {
    for (const [path, status] of [["/stall", 504], ["/drop", 502]]) {
      const r = await fetch(m + path);
      assert.equal(r.status, status, path);
      assert.equal(r.headers.get("cache-control"), "no-store");
      assert.ok((await r.json()).error);
    }
  } finally {
    mirror.close();
    upstream.closeAllConnections();
    upstream.close();
  }
});
