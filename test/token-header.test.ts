import { test } from "node:test";
import assert from "node:assert/strict";
import { createApp } from "../src/app.ts";
import { nodeSqlite } from "../src/sqlite-node.ts";
import { openStore } from "../src/store.ts";

// URLs end up in request logs, browser history and referrers, so a token must never work from one.
test("the Cumulus ID token is accepted in the Authorization header only, never in the URL", async () => {
  const store = openStore(nodeSqlite());
  const seen: string[] = [];
  const app = createApp({ store, env: {}, verify: async (t) => { seen.push(t); return { cid: t }; } });
  const call = async (method: string, path: string, authorization?: string) =>
    (await app(new Request(`http://localhost${path}`, { method, headers: authorization ? { authorization } : {} })))!.status;

  assert.equal(await call("GET", "/api/me", "Bearer cid_h"), 200);
  seen.length = 0;
  for (const [method, path] of [["GET", "/api/me"], ["GET", "/api/me/export"], ["GET", "/api/me/hotspots"], ["DELETE", "/api/me"]] as const) {
    assert.equal(await call(method, `${path}?token=cid_h`), 401, `${method} ${path}`);
  }
  for (const bad of ["cid_h", "Basic cid_h", "Bearer "]) assert.equal(await call("GET", "/api/me", bad), 401, bad);
  assert.deepEqual(seen, [], "nothing from a URL or a non-Bearer header reaches the verifier");
  assert.equal((await store.export("cid_h")).account?.cid, "cid_h", "the refused DELETE erased nothing");
  assert.equal(await call("GET", "/api/me", "bearer   cid_h "), 200, "the scheme name is case-insensitive");
});
