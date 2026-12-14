import { test } from "node:test";
import assert from "node:assert/strict";
import { createApp } from "../src/app.ts";
import { nodeSqlite } from "../src/sqlite-node.ts";
import { openStore } from "../src/store.ts";

const HERE = { lat: 51.5, lng: -0.12 };

async function crowd() {
  const store = openStore(nodeSqlite());
  const app = createApp({ store, env: {} });
  let n = 0;
  const add = async (name: string, lat: number, router = false) => {
    const owner = `cid_${n++}`;
    const h = await store.addHotspot(owner, { name, kind: "business", ssid: "Nøde", lat, lng: HERE.lng });
    await store.updateHotspot(h.id, owner, { active: true });
    if (router) await store.addRouter(h.id, owner, "router");
  };
  const find = async () => {
    const res = (await app(new Request(`http://localhost/api/hotspots?lat=${HERE.lat}&lng=${HERE.lng}`)))!;
    return ((await res.json()) as { hotspots: { name: string; distanceKm: number }[] }).hotspots;
  };
  return { add, find };
}

test("hotspots whose router is silent don't take up places in a crowded cell", async () => {
  const { add, find } = await crowd();
  for (let i = 0; i < 200; i++) await add(`silent ${i}`, HERE.lat, true);
  await add("open", HERE.lat);
  assert.deepEqual((await find()).map((h) => h.name), ["open"]);
});

test("in a crowded place the nearest 200 hotspots are listed, whenever they were added", async () => {
  const { add, find } = await crowd();
  for (let i = 0; i < 205; i++) await add(`far ${i}`, HERE.lat + 0.02);
  await add("closest", HERE.lat);
  const found = await find();
  assert.equal(found.length, 200);
  assert.equal(found[0]!.name, "closest");
});
