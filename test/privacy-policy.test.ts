import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { PURPOSES } from "../src/consent.ts";
import { ANALYTICS_RETENTION_MS } from "../src/store.ts";
// @ts-ignore plain browser module
import { DICTS } from "../web/i18n.js";

// web/privacy/index.html is the public policy URL that store listings need. These checks keep it in step with
// the code: every consent purpose, the retention windows, and the deletion path must match what the app does.
const read = (p: string) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");
const policy = read("web/privacy/index.html");

test("the policy page is static HTML with no script, so it works under script-src 'self'", () => {
  assert.doesNotMatch(policy, /<script\b/i);
  assert.match(policy, /<title>Privacy policy/);
});

test("every consent purpose shown in the app is described in the policy", () => {
  for (const p of PURPOSES) assert.ok(policy.includes(p.title), `policy does not mention "${p.title}"`);
});

test("the stated retention windows match the code", () => {
  assert.equal(ANALYTICS_RETENTION_MS, 100 * 86_400_000);
  assert.match(policy, /deleted 100 days after their hour/);
  assert.match(read("src/store.ts"), /35 \* 86_400_000/);
  assert.match(policy, /kept 35 days/);
});

test("the policy names the in-app deletion control and the web deletion page", () => {
  assert.match(policy, /Delete my Nøde data/);
  assert.match(policy, /href="\/account\/delete\/"/);
  assert.match(read("web/account/delete/index.html"), /href="\/privacy\/"/);
});

test("the app footer links the policy, and the link has a Russian translation", () => {
  assert.match(read("web/index.html"), /href="\/privacy\/" data-i18n>Privacy policy</);
  assert.equal(DICTS.ru["Privacy policy"], "Политика конфиденциальности");
});
