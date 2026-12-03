import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createHash, webcrypto } from "node:crypto";
import { runInNewContext } from "node:vm";

// Runs the real web/cumulus-bar.js (the canonical Cumulus://ID bar, copied here unchanged) in a
// node:vm sandbox and walks the OAuth round trip: start (authorize with PKCE), return with ?code
// (redeem), return with #cid_token (signed in), plus the refusals (state mismatch, cid_error,
// expired token) and sign-out. Navigation is recorded, not performed.
const source = readFileSync(new URL("../web/cumulus-bar.js", import.meta.url), "utf8");
const ID = "https://id.cumuluscloud.app";
const KEY = "cumulus-id:node";
const PENDING = `${KEY}:pending`;
const APP = "https://node.infinitumcorporation.ai/";

type Opts = {
  url?: string; // where the person is now
  session?: Record<string, unknown>; // sessionStorage, values JSON-encoded by the test
  dataset?: Record<string, string>; // attributes on the bar's <script>
};

function b64urlJson(v: unknown): string {
  return Buffer.from(JSON.stringify(v)).toString("base64url");
}

async function load(opts: Opts = {}) {
  const session = new Map<string, string>();
  for (const [k, v] of Object.entries(opts.session ?? {})) session.set(k, JSON.stringify(v));
  const loc = new URL(opts.url ?? APP);
  const navigations: string[] = [];
  const events: unknown[] = [];
  const location = {
    get href() { return loc.href; },
    get search() { return loc.search; },
    get hash() { return loc.hash; },
    assign(u: string) { navigations.push(u); },
  };
  const ctx: any = {};
  ctx.window = ctx;
  ctx.URL = URL;
  ctx.URLSearchParams = URLSearchParams;
  ctx.TextEncoder = TextEncoder;
  ctx.TextDecoder = TextDecoder;
  ctx.atob = atob;
  ctx.btoa = btoa;
  ctx.Uint8Array = Uint8Array;
  ctx.crypto = webcrypto;
  ctx.location = location;
  ctx.scrollY = 0;
  ctx.scrollTo = () => undefined;
  ctx.requestAnimationFrame = (f: () => void) => f();
  ctx.CustomEvent = class { type: string; detail: unknown; constructor(type: string, init: { detail: unknown }) { this.type = type; this.detail = init.detail; } };
  ctx.dispatchEvent = (e: { detail: unknown }) => { events.push(e.detail); return true; };
  ctx.history = {
    replaceState: (_s: unknown, _t: string, url: string) => {
      const u = new URL(url, loc.href);
      loc.search = u.search;
      loc.hash = u.hash;
    },
  };
  ctx.sessionStorage = {
    getItem: (k: string) => (session.has(k) ? session.get(k)! : null),
    setItem: (k: string, v: string) => { session.set(k, String(v)); },
    removeItem: (k: string) => { session.delete(k); },
  };
  const element = { dataset: opts.dataset ?? { client: "node" } };
  ctx.document = {
    currentScript: element,
    documentElement: { lang: "en" },
    readyState: "complete",
    querySelectorAll: () => [],
    addEventListener: () => undefined,
  };
  runInNewContext(source, ctx);
  // signIn() awaits the PKCE digest before it navigates.
  for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r, 1));
  const bar = ctx.CumulusBar;
  return { bar, session, navigations, events, loc, ctx };
}

const stored = (session: Map<string, string>, k: string) => {
  const v = session.get(k);
  return v === undefined ? null : JSON.parse(v);
};

test("sign in sends PKCE S256 with a fresh state and saves the verifier for the return", async () => {
  const r = await load({ url: `${APP}?x=1#/host` });
  await r.bar.signIn();
  assert.equal(r.navigations.length, 1);
  const u = new URL(r.navigations[0]);
  assert.equal(`${u.origin}${u.pathname}`, `${ID}/api/id/authorize`);
  const pending = stored(r.session, PENDING);
  assert.ok(pending, "pending sign-in saved");
  assert.equal(u.searchParams.get("client_id"), "node");
  assert.equal(u.searchParams.get("code_challenge_method"), "S256");
  assert.equal(u.searchParams.get("state"), pending.state);
  assert.equal(
    u.searchParams.get("code_challenge"),
    createHash("sha256").update(pending.verifier).digest("base64url"),
    "challenge is SHA-256 of the saved verifier",
  );
  assert.ok(pending.verifier.length >= 43, "verifier has enough entropy");
  assert.equal(u.searchParams.has("prompt"), false, "plain sign-in does not ask to create");
});

test("the redirect URI drops the hash and the OAuth query parameters", async () => {
  const r = await load({ url: `${APP}?code=old&state=old&iss=x&lang=ru#/host` });
  await r.bar.signIn();
  const pending = stored(r.session, PENDING);
  assert.equal(pending.redirect, `${APP}?lang=ru`);
  assert.equal(new URL(r.navigations[0]).searchParams.get("redirect_uri"), `${APP}?lang=ru`);
});

test("create asks the ID server for prompt=create", async () => {
  const r = await load();
  await r.bar.create();
  assert.equal(new URL(r.navigations[0]).searchParams.get("prompt"), "create");
});

test("each sign-in gets its own verifier and state", async () => {
  const a = await load();
  await a.bar.signIn();
  const b = await load();
  await b.bar.signIn();
  assert.notEqual(stored(a.session, PENDING).state, stored(b.session, PENDING).state);
  assert.notEqual(stored(a.session, PENDING).verifier, stored(b.session, PENDING).verifier);
});

test("returning with ?code and the matching state redeems it with the saved verifier", async () => {
  const pending = { verifier: "v".repeat(43), state: "st", redirect: `${APP}`, scroll: 0 };
  const r = await load({ url: `${APP}?code=abc&state=st`, session: { [PENDING]: pending } });
  assert.equal(r.navigations.length, 1);
  const u = new URL(r.navigations[0]);
  assert.equal(`${u.origin}${u.pathname}`, `${ID}/api/id/redeem`);
  assert.equal(u.searchParams.get("code"), "abc");
  assert.equal(u.searchParams.get("code_verifier"), pending.verifier);
  assert.equal(u.searchParams.get("state"), "st");
  assert.equal(u.searchParams.get("redirect_uri"), APP);
  assert.equal(u.searchParams.get("client_id"), "node");
});

test("a ?code whose state does not match is refused: nothing is redeemed and the pending sign-in is cleared", async () => {
  const pending = { verifier: "v".repeat(43), state: "st", redirect: APP, scroll: 0 };
  const r = await load({ url: `${APP}?code=abc&state=other`, session: { [PENDING]: pending } });
  assert.deepEqual(r.navigations, []);
  assert.equal(stored(r.session, PENDING), null);
  assert.equal(r.loc.search, "", "code and state are removed from the address");
});

test("a ?code with no pending sign-in does not redeem", async () => {
  const r = await load({ url: `${APP}?code=abc&state=st` });
  assert.deepEqual(r.navigations, []);
});

test("a signed-in return with a matching state stores the token and profile and clears the fragment", async () => {
  const pending = { verifier: "v", state: "st9", redirect: APP, scroll: 0 };
  const profile = { id: "cid_42", email: "node@cumuluscloud.app", name: "Nøde Host" };
  const r = await load({
    url: `${APP}#cid_token=tok123&state=st9&expires_in=600&profile=${b64urlJson(profile)}`,
    session: { [PENDING]: pending },
  });
  assert.equal(r.loc.hash, "", "token leaves the address bar");
  assert.equal(stored(r.session, PENDING), null);
  const s = stored(r.session, KEY);
  assert.equal(s.token, "tok123");
  // Objects built inside the vm context have another realm's prototype, so compare as plain JSON.
  const plain = (v: unknown) => JSON.parse(JSON.stringify(v));
  assert.deepEqual(plain(s.profile), profile);
  assert.ok(s.until > Date.now() + 500_000 && s.until <= Date.now() + 600_000 + 1000);
  assert.equal(r.bar.token(), "tok123");
  assert.deepEqual(plain(r.bar.profile()), profile);
  assert.deepEqual(plain(r.events.at(-1)), profile, "a cumulus-id event announces the person");
});

test("a signed-in return whose state does not match stores nothing", async () => {
  const pending = { verifier: "v", state: "st9", redirect: APP, scroll: 0 };
  const profile = { id: "cid_42" };
  const r = await load({
    url: `${APP}#cid_token=tok123&state=attacker&profile=${b64urlJson(profile)}`,
    session: { [PENDING]: pending },
  });
  assert.equal(stored(r.session, KEY), null);
  assert.equal(r.bar.token(), null);
  assert.equal(r.bar.profile(), null);
});

test("a return with no pending sign-in stores nothing even if the token looks valid", async () => {
  const r = await load({ url: `${APP}#cid_token=tok&state=s&profile=${b64urlJson({ id: "cid_1" })}` });
  assert.equal(stored(r.session, KEY), null);
});

test("a cid_error return is not signed in", async () => {
  const pending = { verifier: "v", state: "st9", redirect: APP, scroll: 0 };
  const r = await load({ url: `${APP}#cid_error=access_denied&state=st9`, session: { [PENDING]: pending } });
  assert.equal(stored(r.session, KEY), null);
  assert.equal(stored(r.session, PENDING), null);
  assert.equal(r.loc.hash, "");
});

test("a token with a garbled profile is refused, not half-stored", async () => {
  const pending = { verifier: "v", state: "st9", redirect: APP, scroll: 0 };
  const r = await load({
    url: `${APP}#cid_token=tok&state=st9&profile=%%%not-json`,
    session: { [PENDING]: pending },
  });
  assert.equal(stored(r.session, KEY), null);
});

test("a saved token past its expiry is dropped on the next read", async () => {
  const r = await load({
    session: { [KEY]: { token: "old", profile: { id: "cid_1" }, until: Date.now() - 1000 } },
  });
  assert.equal(r.bar.token(), null);
  assert.equal(r.bar.profile(), null);
  assert.equal(stored(r.session, KEY), null);
});

test("sign out ends the ID session with the token and returns to this page", async () => {
  const r = await load({
    url: `${APP}?lang=ru#/host`,
    session: { [KEY]: { token: "tok123", profile: { id: "cid_1" }, until: Date.now() + 60_000 } },
  });
  r.bar.signOut();
  assert.equal(stored(r.session, KEY), null, "local session cleared at once");
  assert.equal(r.navigations.length, 1);
  const u = new URL(r.navigations[0]);
  assert.equal(`${u.origin}${u.pathname}`, `${ID}/api/id/end`);
  assert.equal(u.searchParams.get("token"), "tok123");
  assert.equal(u.searchParams.get("client_id"), "node");
  assert.equal(u.searchParams.get("redirect_uri"), `${APP}?lang=ru`);
});

test("a product with its own sign-in URL navigates there and never starts the PKCE flow", async () => {
  const r = await load({ dataset: { client: "node", signin: "/session/start" } });
  await r.bar.signIn();
  assert.equal(r.navigations.length, 1);
  assert.equal(r.navigations[0], new URL("/session/start", APP).toString());
  assert.equal(stored(r.session, PENDING), null);
});
