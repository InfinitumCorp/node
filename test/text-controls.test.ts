import { test } from "node:test";
import assert from "node:assert/strict";
import { createApp } from "../src/app.ts";
import { nodeSqlite } from "../src/sqlite-node.ts";
import { openStore } from "../src/store.ts";

test("hotspot name, ssid and note refuse C1 controls and line/paragraph separators, keep ordinary Unicode", async () => {
  const store = openStore(nodeSqlite());
  const app = createApp({ store, env: {}, verify: async (t) => ({ cid: t }) });
  const call = async (method: string, path: string, body: unknown) => {
    const r = (await app(new Request(`http://localhost${path}`, { method, headers: { authorization: "Bearer cid_t" }, body: JSON.stringify(body) })))!;
    return { status: r.status, json: (await r.json()) as any };
  };
  await call("PUT", "/api/me/consent", { choices: { host_bandwidth: true } });
  const spot = { kind: "business", lat: 51.5, lng: -0.1 };
  for (const bad of ["a\u0085b", "a b", "a b", "a\u009fb", "a\u007fb", "a\nb"]) {
    assert.equal((await call("POST", "/api/me/hotspots", { ...spot, name: bad })).status, 400, `name ${JSON.stringify(bad)}`);
    assert.equal((await call("POST", "/api/me/hotspots", { ...spot, name: "Ok", ssid: bad })).status, 400, `ssid ${JSON.stringify(bad)}`);
  }
  const made = await call("POST", "/api/me/hotspots", { ...spot, name: "Кафе Nøde ☕", ssid: "Nøde" });
  assert.equal(made.status, 201);
  const id = made.json.hotspot.id as string;
  assert.equal((await call("PATCH", `/api/me/hotspots/${id}`, { note: "line two" })).status, 400);
  assert.equal((await call("PATCH", `/api/me/hotspots/${id}`, { note: "Ask inside ☕" })).status, 200);
});
