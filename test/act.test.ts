// Buttons that change something (web/act.js): a failed request must be shown, never dropped.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
// @ts-ignore: plain ESM browser module
import { attempt } from "../web/act.js";

/** Just enough DOM: a button in a row, and whatever gets added after that row. */
function button() {
  const row: any = { parentElement: null, nextElementSibling: null };
  row.after = (note: any) => {
    note.remove = () => { row.nextElementSibling = null; };
    row.nextElementSibling = note;
  };
  const control: any = {
    disabled: false,
    closest: () => row,
    ownerDocument: { createElement: () => ({ dataset: {}, setAttribute(k: string, v: string) { (this as any)[k] = v; } }) },
  };
  return { control, row };
}

test("a failed action says why next to the control, and a later success clears it", async () => {
  const { control, row } = button();
  const fail = async () => { assert.equal(control.disabled, true, "no second click while it runs"); throw new Error("Can't reach Nøde right now."); };
  assert.equal(await attempt(control, fail), false);
  assert.equal(row.nextElementSibling.textContent, "Can't reach Nøde right now.");
  assert.equal(row.nextElementSibling.role, "alert");
  assert.equal(control.disabled, false, "it can be tried again");

  assert.equal(await attempt(control, async () => {}), true);
  assert.equal(row.nextElementSibling, null);
});

test("the offline app holds every module the page imports", () => {
  const web = (f: string) => readFileSync(new URL(`../web/${f}`, import.meta.url), "utf8");
  const imports = [...web("app.js").matchAll(/from "\.(\/[^"]+)"/g)].map((m) => m[1]!);
  assert.ok(imports.includes("/act.js"));
  for (const path of imports) assert.ok(web("sw.js").includes(`"${path}"`), `${path} is missing from the service worker's list`);
});
