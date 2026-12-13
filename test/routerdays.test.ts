import { test } from "node:test";
import assert from "node:assert/strict";
import { nodeSqlite } from "../src/sqlite-node.ts";
import { openStore } from "../src/store.ts";

// The router counts guest MB since its own midnight and reports every 5 minutes. The server is not told
// the router's date, so store.routerSeen infers where one router-day ends and the next begins.
const HOUR = 3_600_000, DAY = 24 * HOUR, FIVE_MIN = 300_000;
const T0 = Date.UTC(2026, 11, 1, 0, 0, 0);

async function paired() {
  const store = openStore(nodeSqlite(":memory:"));
  await store.init();
  const owner = "host-cid";
  await store.ensureAccount(owner, "EU", T0);
  const h = await store.addHotspot(owner, { name: "Cafe", kind: "business", ssid: "Node", lat: 55.75, lng: 37.61 }, T0);
  const { router } = (await store.addRouter(h.id, owner, "R1", T0))!;
  return {
    report: (usedMb: number, at: number) => store.routerSeen(router.id, { state: "sharing", usedMb }, at),
    /** Oldest first. */
    days: async () => (await store.routers(h.id, owner, -1))[0].days!.map((d) => d.usedMb).reverse(),
  };
}

test("an idle router gets one 0 MB row per day, not one row stretched over every day", async () => {
  const { report, days } = await paired();
  for (let at = T0; at < T0 + 5 * DAY; at += FIVE_MIN) await report(0, at);
  assert.deepEqual(await days(), [0, 0, 0, 0, 0]);
});

test("check-ins that arrive slightly early or late don't skip or double an idle day", async () => {
  const { report, days } = await paired();
  for (let i = 0; i < 30; i++) await report(0, T0 + i * DAY + (i % 2 ? -20_000 : 20_000));
  assert.equal((await days()).length, 30);
});

test("a day that starts idle and then has guests stays one row, so nothing is counted twice", async () => {
  const { report, days } = await paired();
  await report(0, T0 + 15 * HOUR);              // paired in the afternoon; midnight passes unseen at 0 MB
  await report(0, T0 + DAY);
  await report(100, T0 + DAY + 10 * HOUR);
  await report(120, T0 + DAY + 17 * HOUR);      // more than 24 h after the row began
  assert.deepEqual(await days(), [120]);
});

test("after more than 25 hours of silence a bigger figure is a new day, not an update of the old one", async () => {
  const { report, days } = await paired();
  await report(40, T0 + 12 * HOUR);
  await report(90, T0 + 12 * HOUR + 26 * HOUR);
  assert.deepEqual(await days(), [40, 90]);
});
