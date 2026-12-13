import { test } from "node:test";
import assert from "node:assert/strict";
import { createApp } from "../src/app.ts";
import { nodeSqlite } from "../src/sqlite-node.ts";
import { openStore } from "../src/store.ts";

test("a hotspot note must be text: other JSON values are refused and change nothing", async () => {
  const store = openStore(nodeSqlite());
  const app = createApp({ store, env: {}, verify: async (t) => ({ cid: t }) });
  const call = async (method: string, path: string, body: unknown) => {
    const r = (await app(new Request(`http://localhost${path}`, { method, headers: { authorization: "Bearer cid_n" }, body: JSON.stringify(body) })))!;
    return { status: r.status, json: (await r.json()) as any };
  };
  await call("PUT", "/api/me/consent", { choices: { host_bandwidth: true } });
  const made = await call("POST", "/api/me/hotspots", { name: "Kiosk", kind: "business", lat: 51.5, lng: -0.1 });
  assert.equal(made.status, 201);
  const id = made.json.hotspot.id as string;
  const patch = (note: unknown) => call("PATCH", `/api/me/hotspots/${id}`, { note });
  const saved = async () => (await store.hotspot(id, "cid_n"))!.note;

  assert.equal((await patch("Ask at the counter.")).status, 200);
  for (const bad of [{ a: 1 }, [], ["x"], 123, false, true]) {
    assert.equal((await patch(bad)).status, 400, JSON.stringify(bad));
    assert.equal(await saved(), "Ask at the counter.");
  }
  assert.equal((await patch(null)).status, 200, "null leaves the note as it is");
  assert.equal(await saved(), "Ask at the counter.");
  assert.equal((await patch("   ")).status, 200);
  assert.equal(await saved(), "", "blank text removes it");
});
