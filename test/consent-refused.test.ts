import { test } from "node:test";
import assert from "node:assert/strict";
import { createApp } from "../src/app.ts";
import { nodeSqlite } from "../src/sqlite-node.ts";
import { openStore } from "../src/store.ts";

test("a refused consent request changes nothing, the jurisdiction and its defaults included", async () => {
  const app = createApp({ store: openStore(nodeSqlite()), env: {}, verify: async (t) => ({ cid: t }) });
  const call = async (method: string, path: string, body?: unknown) => {
    const r = (await app(new Request(`http://localhost${path}`, { method, headers: { authorization: "Bearer cid_j" }, body: body === undefined ? undefined : JSON.stringify(body) })))!;
    return { status: r.status, json: (await r.json()) as any };
  };
  assert.equal((await call("PUT", "/api/me/consent", { jurisdiction: "EU", choices: {} })).status, 200);
  const before = (await call("GET", "/api/me")).json;
  assert.equal(before.consent.network_quality.granted, false);

  // "US" would turn network_quality and venue_reports on by default.
  for (const choices of [{ nonsense: true }, { research: "yes" }, "all", [], false]) {
    assert.equal((await call("PUT", "/api/me/consent", { jurisdiction: "US", choices })).status, 400, JSON.stringify(choices));
    const after = (await call("GET", "/api/me")).json;
    assert.equal(after.jurisdiction, "EU", JSON.stringify(choices));
    assert.deepEqual(after.consent, before.consent);
  }

  const moved = await call("PUT", "/api/me/consent", { jurisdiction: "US" });
  assert.equal(moved.status, 200);
  assert.equal(moved.json.jurisdiction, "US", "a valid request still moves the jurisdiction");
});
