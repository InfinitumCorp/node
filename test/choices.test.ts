import { test } from "node:test";
import assert from "node:assert/strict";
import { createApp } from "../src/app.ts";
import { nodeSqlite } from "../src/sqlite-node.ts";
import { openStore } from "../src/store.ts";
// @ts-ignore: plain ESM browser module
import { bindChoices } from "../web/choices.js";

/** A stand-in for the page's form: `flip` toggles a switch and waits for the save, as a change event would. */
function form(save: (choices: Record<string, boolean>) => Promise<boolean>) {
  let onChange!: (e: unknown) => Promise<void>;
  bindChoices({ addEventListener: (_: string, f: typeof onChange) => { onChange = f; } }, save);
  return async (box: { name: string; checked: boolean }) => { box.checked = !box.checked; await onChange({ target: box }); };
}

test("flipping one switch records that choice only, so other defaults still follow the jurisdiction", async () => {
  const app = createApp({ store: openStore(nodeSqlite()), env: {}, verify: async (t) => ({ cid: t }) });
  const put = async (body: unknown) => {
    const r = (await app(new Request("http://localhost/api/me/consent", { method: "PUT", headers: { authorization: "Bearer cid_c" }, body: JSON.stringify(body) })))!;
    assert.equal(r.status, 200);
    return ((await r.json()) as any).consent;
  };
  await put({ jurisdiction: "US" });
  const flip = form(async (choices) => { await put({ jurisdiction: "US", choices }); return true; });
  await flip({ name: "research", checked: false });

  const moved = await put({ jurisdiction: "EU" });
  assert.deepEqual(moved.research, { granted: true, source: "choice" });
  for (const p of ["network_quality", "venue_reports", "campaign_measurement"]) assert.deepEqual(moved[p], { granted: false, source: "default" }, p);
});

test("a switch goes back when its change isn't saved", async () => {
  const sent: unknown[] = [];
  const flip = form(async (choices) => { sent.push(choices); return false; });
  const box = { name: "venue_reports", checked: true };
  await flip(box);
  assert.deepEqual(sent, [{ venue_reports: false }]);
  assert.equal(box.checked, true);
});
