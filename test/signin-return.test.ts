import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";

// Runs the start() path of web/app.js for real in a sandbox with stub DOM, storage and fetch, so the
// "come back to the tab you were on after signing in" rule is checked by behaviour. The ES imports
// are removed and their bindings are supplied as stubs; the rest of the file runs unchanged.
const source = readFileSync(new URL("../web/app.js", import.meta.url), "utf8").replace(/^import .*$/gm, "");

const VIEW_KEY = "node:view";
const PENDING = "cumulus-id:node:pending";

// An element stand-in: any property or call yields another stand-in, so the view code can run without a DOM.
function stub(): any {
  const bag: Record<PropertyKey, unknown> = {};
  const p: any = new Proxy(function () {}, {
    get(_t, k) {
      if (k in bag) return bag[k];
      if (k === Symbol.toPrimitive) return () => "";
      if (k === "then") return undefined;
      return p;
    },
    set(_t, k, v) { bag[k] = v; return true; },
    apply() { return p; },
    construct() { return p; },
  });
  return p;
}

async function runStart(opts: { search?: string; hash?: string; session?: Record<string, string>; signedIn?: boolean }) {
  const session = new Map<string, string>(Object.entries(opts.session ?? {}));
  const location = { search: opts.search ?? "", hash: opts.hash ?? "", pathname: "/" };
  const replaced: string[] = [];
  const fetched: string[] = [];
  const ctx: any = {};
  ctx.window = ctx;
  ctx.setTimeout = setTimeout;
  ctx.URL = URL;
  ctx.URLSearchParams = URLSearchParams;
  ctx.location = location;
  ctx.history = {
    replaceState: (_s: unknown, _t: string, url: string) => {
      replaced.push(url);
      const u = new URL(url, "https://node.test");
      location.hash = u.hash;
      location.search = u.search;
    },
  };
  ctx.sessionStorage = {
    getItem: (k: string) => (session.has(k) ? session.get(k)! : null),
    setItem: (k: string, v: string) => { session.set(k, String(v)); },
    removeItem: (k: string) => { session.delete(k); },
  };
  ctx.localStorage = ctx.sessionStorage;
  ctx.navigator = { onLine: true };
  ctx.crypto = { randomUUID: () => "uuid" };
  ctx.CumulusID = { token: () => (opts.signedIn ? "tok" : null) };
  ctx.fetch = async (path: string) => {
    fetched.push(path);
    const body = path === "/api/me" ? { id: "cid_test" } : {};
    return { ok: true, status: 200, json: async () => body };
  };
  const doc: any = stub();
  doc.querySelector = () => stub();
  doc.querySelectorAll = () => [];
  doc.addEventListener = () => undefined;
  doc.createElement = () => stub();
  doc.head = { append: (el: any) => queueMicrotask(() => el.onload?.()) };
  ctx.document = doc;
  ctx.addEventListener = () => undefined;
  // Supplied in place of the imports.
  Object.assign(ctx, {
    placePins: () => [], ringKm: () => 0, hourRanges: () => [], LANGS: [], apiError: (m: string) => m,
    choose: () => undefined, lang: "en", routerState: () => null, setup: () => undefined,
    t: (s: string) => s, tIn: (_l: string, s: string) => s, qrcode: () => stub(),
  });
  runInNewContext(source, ctx);
  // start() awaits /api/config, the bar script and /api/me before it reads or restores the view.
  for (let i = 0; i < 10; i++) await new Promise((r) => setTimeout(r, 5));
  return { replaced, session, location, fetched };
}

test("after signing in, a person returns to the tab they were on", async () => {
  const r = await runStart({
    signedIn: true,
    session: { [PENDING]: "1", [VIEW_KEY]: "#/host" },
  });
  assert.deepEqual(r.replaced, ["/#/host"]);
  assert.equal(r.location.hash, "#/host");
});

test("a normal visit with no sign-in in progress does not move the view", async () => {
  const r = await runStart({ signedIn: true, session: { [VIEW_KEY]: "#/host" } });
  assert.deepEqual(r.replaced, []);
});

test("a sign-in that did not end with a signed-in person does not restore the view", async () => {
  const r = await runStart({ signedIn: false, session: { [PENDING]: "1", [VIEW_KEY]: "#/host" } });
  assert.deepEqual(r.replaced, []);
  assert.ok(!r.fetched.includes("/api/me"), "no account lookup without a token");
});

test("a view the person was already on is not overwritten by a hash they arrived with", async () => {
  const r = await runStart({ signedIn: true, hash: "#/find", session: { [PENDING]: "1", [VIEW_KEY]: "#/host" } });
  assert.deepEqual(r.replaced, []);
});

test("the ?code step of a sign-in does not overwrite the saved view", async () => {
  const r = await runStart({
    search: "?code=abc&state=xyz",
    signedIn: true,
    session: { [PENDING]: "1", [VIEW_KEY]: "#/host" },
  });
  assert.equal(r.session.get(VIEW_KEY), "#/host");
  assert.deepEqual(r.replaced, ["/?code=abc&state=xyz#/host"]);
});

test("a saved view that is not a #/ route is never restored", async () => {
  const r = await runStart({ signedIn: true, session: { [PENDING]: "1", [VIEW_KEY]: "#spot" } });
  assert.deepEqual(r.replaced, []);
});

test("an ordinary page load records the current view for a later sign-in", async () => {
  const r = await runStart({ signedIn: true, hash: "#/privacy", session: {} });
  assert.equal(r.session.get(VIEW_KEY), "#/privacy");
});
