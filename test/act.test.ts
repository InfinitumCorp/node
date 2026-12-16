// Buttons that change something (web/act.js): a failed request must be shown, never dropped.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
// @ts-ignore: plain ESM browser module
import { attempt, onSubmit } from "../web/act.js";
// @ts-ignore: plain ESM browser module
import { showSaved } from "../web/card.js";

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

test("pressing Add twice while it runs adds one hotspot, and a refusal is shown", async () => {
  const { control, row } = button();
  let submit!: (ev: { preventDefault(): void }) => void;
  const form = { addEventListener: (_: string, f: typeof submit) => { submit = f; }, querySelector: () => control };
  const press = () => { let held = false; submit({ preventDefault: () => { held = true; } }); assert.ok(held, "the page never reloads"); };
  let runs = 0, finish!: (e?: Error) => void;
  onSubmit(form, () => { runs++; return new Promise<void>((ok, no) => { finish = (e) => (e ? no(e) : ok()); }); });
  const settle = () => new Promise((done) => setImmediate(done));

  press(); press();
  assert.equal(runs, 1);
  finish(new Error("An account can have up to 20 hotspots."));
  await settle();
  assert.equal(row.nextElementSibling.textContent, "An account can have up to 20 hotspots.");
  press();
  assert.equal(runs, 2, "it can be tried again");
  finish();
  await settle();
  assert.equal(control.disabled, false);
});

test("after Save changes the card and its buttons use the saved name and network", () => {
  const parts: Record<string, { textContent: string }> = { "[data-name]": { textContent: "Old" }, "[data-ssid]": { textContent: "Nøde" } };
  const fields: Record<string, { value: string }> = { hname: { value: " Cafe " }, ssid: { value: "Cafe Wi-Fi" }, note: { value: "  " } };
  const card = { querySelector: (s: string) => parts[s], elements: { namedItem: (n: string) => fields[n] } };
  const h = { id: "hs_1", name: "Old", ssid: "Nøde", note: "" };

  assert.equal(showSaved(card, h, { id: "hs_1", name: "Cafe", ssid: "Cafe Wi-Fi", note: "" }), true);
  assert.equal(h.name, "Cafe", "Share link and Remove name it correctly");
  assert.equal(parts["[data-name]"]!.textContent, "Cafe");
  assert.equal(parts["[data-ssid]"]!.textContent, "Cafe Wi-Fi");
  assert.equal(fields.hname!.value, "Cafe");
  assert.equal(fields.note!.value, "");

  assert.equal(showSaved(card, h, { ...h }), false, "saved again unchanged");
  assert.equal(showSaved(card, h, { ...h, ssid: "Nøde" }), true, "changed back: routers have to switch again");
});
