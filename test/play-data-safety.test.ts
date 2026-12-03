import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { PURPOSES } from "../src/consent.ts";

// docs/play-data-safety.md is the Play Console answer sheet. These checks keep it pinned to the code:
// if a purpose, third-party host, deletion route or router endpoint changes, the doc must change too.
const doc = readFileSync(new URL("../docs/play-data-safety.md", import.meta.url), "utf8");
const headers = readFileSync(new URL("../web/_headers", import.meta.url), "utf8");
const app = readFileSync(new URL("../src/app.ts", import.meta.url), "utf8");

test("every consent purpose in the code is named in the Play data-safety doc", () => {
  for (const p of PURPOSES) {
    assert.ok(doc.includes(`\`${p.id}\``), `docs/play-data-safety.md is missing purpose "${p.id}"`);
  }
});

test("every third-party host the CSP allows for connections is named in the doc, and nothing else is", () => {
  const connect = /connect-src ([^;]+);/.exec(headers)?.[1] ?? "";
  const hosts = [...connect.matchAll(/https:\/\/[^\s']+/g)].map((m) => m[0]);
  assert.ok(hosts.length > 0, "web/_headers has no https connect-src hosts to check");
  for (const h of hosts) assert.ok(doc.includes(h), `doc does not name connect-src host ${h}`);
  // The doc's only network hosts are the ones the CSP allows, so a new host has to be declared here first.
  const named = [...doc.matchAll(/https:\/\/[a-z0-9.-]+/g)].map((m) => m[0]);
  for (const h of new Set(named)) assert.ok(hosts.some((x) => x.startsWith(h)), `doc names ${h}, which the CSP does not allow`);
});

test("the in-app deletion route and the web deletion page the doc describes exist", () => {
  assert.match(app, /path === "\/api\/me" && m === "DELETE"/, "DELETE /api/me is no longer in src/app.ts");
  assert.match(doc, /DELETE \/api\/me/);
  assert.match(doc, /\/account\/delete/);
  assert.ok(readFileSync(new URL("../web/account/delete/index.html", import.meta.url), "utf8").length > 0);
});

test("the router status endpoint the doc describes exists", () => {
  assert.match(app, /path === "\/api\/router\/status" && m === "POST"/, "POST /api/router/status is no longer in src/app.ts");
  assert.match(doc, /POST \/api\/router\/status/);
});

test("the doc states that Amplitude runs without autocapture, replay or IP tracking", () => {
  assert.match(doc, /No autocapture, no session replay, no remote config, no IP tracking/);
});
