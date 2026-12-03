import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
// @ts-ignore plain browser module
import { DICTS } from "../web/i18n.js";

// web/account/delete/index.html is the public deletion page that Google Play asks for. Its steps and its "what is
// deleted" list must match what the in-app control really does, so these checks read the app and the store.
const read = (p: string) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");
const page = read("web/account/delete/index.html");
const app = read("web/app.js");
const store = read("src/store.ts");
// The body of forget(): from its header to the next method in the store object.
const forgetBody = (() => {
  const start = store.indexOf("async forget(");
  return store.slice(start, store.indexOf("\n    async ", start + 10));
})();

test("the steps name the same Your data tab and Delete button the app shows", () => {
  assert.match(page, /Go to <strong>Your data<\/strong>/);
  assert.match(app, /privacy: t\("Your data"\)/);
  assert.match(page, /choose <strong>Delete my Nøde data<\/strong>/i);
  assert.match(app, /<button id="erase">\$\{t\("Delete my Nøde data"\)\}<\/button>/);
});

test("the deletion button and its page steps have Russian translations", () => {
  assert.equal(DICTS.ru["Delete my Nøde data"], "Удалить мои данные Nøde");
  assert.equal(typeof DICTS.ru["Your data"], "string");
});

test("the in-app confirmation names the same things the page says are deleted", () => {
  assert.match(app, /Delete your Nøde account, choices and hotspots\? This can't be undone\. Your Cumulus ID account is not deleted\./);
  assert.match(page, /Your Nøde account and the choices you have made about data\./);
  assert.match(page, /Hotspots you host, their paused times and notes, and the routers paired to them, including their keys\./);
});

test("every table that forget() clears is covered by the page's what-is-deleted list", () => {
  const tables = [...forgetBody.matchAll(/DELETE FROM (\w+)/g)].map((m) => m[1]);
  assert.ok(tables.length >= 8, "forget() should clear the account's tables");
  // Each table forget() clears maps to the phrase the page uses for it. A new table in forget() must add a row here
  // and a line on the page.
  const phrases: Record<string, RegExp> = {
    consent_ledger: /consent choices/,
    router_days: /routers paired to them, including their keys/,
    routers: /routers paired to them, including their keys/,
    hotspot_pauses: /paused times/,
    hotspot_notes: /notes/,
    problem_reports: /Problem reports/,
    problem_seen: /Problem reports/,
    venue_sessions: /visit records/,
    hotspots: /Hotspots you host/,
    accounts: /Your Nøde account/,
  };
  for (const table of new Set(tables)) {
    assert.ok(phrases[table], `forget() clears ${table}, which has no line in the deletion page`);
    assert.match(page, phrases[table], `deletion page does not describe ${table}`);
  }
});

test("a failed in-app delete shows the error and does not sign the person out", () => {
  // The erase handler must not sign out (or drop the local session) unless DELETE /api/me succeeded, and a failure
  // must be shown in the visible status line instead of an unhandled rejection with no message.
  const start = app.indexOf('$("#erase").addEventListener');
  assert.ok(start > 0, "erase handler not found");
  const handler = app.slice(start, app.indexOf("\n  });", start));
  const del = handler.indexOf('await api("DELETE", "/api/me")');
  assert.ok(del > 0, "erase handler does not call DELETE /api/me");
  assert.match(handler.slice(0, del), /try \{ $/, "the DELETE call is not inside a try block");
  assert.match(handler, /catch \(e\) \{ \$\("#saved"\)\.textContent = e\.message; return; \}/);
  assert.ok(handler.indexOf("localStorage.removeItem") > del, "local session cleared before the delete succeeded");
  assert.ok(handler.indexOf("CumulusID?.signOut()") > del, "signed out before the delete succeeded");
});

test("the page keeps the Cumulus ID account out of scope, as forget() does", () => {
  assert.doesNotMatch(forgetBody, /cumulus|id\.cumuluscloud/i);
  assert.match(page, /Nøde does not delete it; manage it at <a href="https:\/\/id\.cumuluscloud\.app">/);
});
