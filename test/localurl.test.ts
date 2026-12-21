import { test } from "node:test";
import assert from "node:assert/strict";
import { localUrl } from "../src/server.ts";

test("localUrl keeps the request target a path on the local origin", () => {
  assert.equal(localUrl(undefined).pathname, "/");
  assert.equal(localUrl("/api/x?a=1").pathname + localUrl("/api/x?a=1").search, "/api/x?a=1");
  // "//host/path" must not turn "host" into the authority
  const u = localUrl("//evil.example/api/healthz");
  assert.equal(u.host, "localhost");
  assert.equal(u.pathname, "/evil.example/api/healthz");
  assert.equal(localUrl("///a").host, "localhost");
});
