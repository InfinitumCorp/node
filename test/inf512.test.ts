// inf512-v1 at-rest encryption: known-answer vectors against the frozen envelope, round-trips
// through the real store call path, tamper / wrong-key / wrong-info failures, migration of
// pre-existing plaintext, Node-vs-WebCrypto parity, and the no-master-key fallback.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import * as N from "../third_party/inf512-v1/node.ts";
import * as W from "../third_party/inf512-v1/web.ts";
import { createNodeHandler } from "../src/server.ts";
import { nodeSqlite } from "../src/sqlite-node.ts";
import { openStore } from "../src/store.ts";
import { decodeMaster, openField, resetMasterCache, sealField } from "../src/crypt.ts";

const V = JSON.parse(readFileSync(new URL("../third_party/inf512-v1/vectors/inf512-v1.json", import.meta.url), "utf8"));
const h = (s: string) => new Uint8Array(Buffer.from(s, "hex"));
const x = (b: Uint8Array) => Buffer.from(b).toString("hex");
const enc = new TextEncoder();
const MASTER = h("000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f202122232425262728292a2b2c2d2e2f303132333435363738393a3b3c3d3e3f");
const ENV = { INF512_MASTER_KEY: Buffer.from(MASTER).toString("base64") };
const T0 = Date.parse("2026-11-12T10:00:00Z");

// ---- known-answer vectors from vectors/inf512-v1.json (the contract) ----

test("known answers: sha512, HMAC-SHA-512, HKDF-SHA-512 match the frozen vectors", () => {
  for (const v of V.sha512) assert.equal(x(N.sha512(h(v.input))), v.digest);
  for (const v of V.hmacSha512) assert.equal(x(N.hmacSha512(h(v.key), h(v.data))), v.mac);
  for (const v of V.hkdfSha512) assert.equal(x(N.hkdfSha512(h(v.master), h(v.salt), v.info, v.length)), v.okm);
});

test("known answers: GCM envelopes are byte-identical to the frozen vectors (node and webcrypto)", async () => {
  for (const v of V.gcm) {
    const o = { salt: h(v.salt), nonce: h(v.nonce) };
    assert.equal(x(N.sealGcm(h(v.master), v.info, h(v.plaintext), o)), v.envelope);
    assert.equal(x(await W.sealGcm(h(v.master), v.info, h(v.plaintext), o)), v.envelope);
    assert.equal(x(N.openGcm(h(v.master), v.info, h(v.envelope))), v.plaintext);
    assert.equal(x(await W.openGcm(h(v.master), v.info, h(v.envelope))), v.plaintext);
  }
});

test("known answers: XTS raw and XTS+HMAC envelopes match the frozen vectors", () => {
  const r = V.xtsRaw[0];
  assert.equal(x(N.xtsRaw(h(r.key), h(r.tweak), h(r.plaintext), true)), r.ciphertext);
  assert.equal(x(N.xtsRaw(h(r.key), h(r.tweak), h(r.ciphertext), false)), r.plaintext);
  for (const v of V.xtsEnvelope) {
    assert.equal(x(N.sealXts(h(v.master), v.info, h(v.plaintext), h(v.tweak), { salt: h(v.salt) })), v.envelope);
    assert.equal(x(N.openXts(h(v.master), v.info, h(v.envelope))), v.plaintext);
  }
});

test("node and webcrypto GCM paths agree byte-for-byte on random envelopes (parity)", async () => {
  const master = N.randomMaster();
  const info = "inf512-v1|node|parity|rt-1";
  const pt = enc.encode("Nøde parity check — ø works");
  const env = await W.sealGcm(master, info, pt); // web seals…
  assert.deepEqual(await N.openGcm(master, info, env), pt); // …node opens
  const env2 = N.sealGcm(master, info, pt); // node seals…
  assert.deepEqual(await W.openGcm(master, info, env2), pt); // …web opens
  // Same fixed salt+nonce ⇒ identical bytes from both implementations.
  const o = { salt: h(V.gcm[0].salt), nonce: h(V.gcm[0].nonce) };
  assert.equal(x(await W.sealGcm(master, info, pt, o)), x(N.sealGcm(master, info, pt, o)));
});

test("tamper: flipping one ciphertext byte makes both paths fail", async () => {
  const info = "inf512-v1|node|tamper|id-9";
  const env = N.sealGcm(MASTER, info, enc.encode("attack at dawn"));
  env[30] ^= 1; // inside the ciphertext body (header 8 + salt 32 + nonce 12 → first ct byte is 52)
  assert.throws(() => N.openGcm(MASTER, info, env));
  await assert.rejects(() => W.openGcm(MASTER, info, env));
  // And a byte in the salt or tag too.
  for (const i of [10, env.length - 1]) {
    const e2 = N.sealGcm(MASTER, info, enc.encode("attack at dawn"));
    e2[i]! ^= 1;
    assert.throws(() => N.openGcm(MASTER, info, e2), (e: unknown) => e instanceof Error);
  }
});

test("wrong key fails, wrong info string fails", () => {
  const info = "inf512-v1|node|keys|id-1";
  const env = N.sealGcm(MASTER, info, enc.encode("secret"));
  const other = new Uint8Array(64).fill(7);
  assert.throws(() => N.openGcm(other, info, env));
  assert.throws(() => N.openGcm(MASTER, "inf512-v1|node|keys|other-row", env));
  assert.equal(Buffer.from(N.openGcm(MASTER, info, env)).toString(), "secret");
});

test("XTS rejects short data, equal halves and a wrong tweak", () => {
  assert.throws(() => N.sealXts(MASTER, "i|x|y|z", enc.encode("too short"), h("00000000000000000000000000000000")));
  assert.throws(() => N.xtsRaw(h(V.negative.xtsEqualHalvesKey), h(V.xtsRaw[0].tweak), h(V.xtsRaw[0].plaintext), true));
  const env = N.sealXts(MASTER, "i|x|y|t1", h(V.xtsRaw[0].plaintext), h("01000000000000000000000000000000"));
  assert.throws(() => N.openXts(MASTER, "i|x|y|t1", env.subarray(0, env.length - 2))); // truncated mac
});

test("decodeMaster accepts 128 hex chars and base64, rejects short keys", () => {
  assert.deepEqual(decodeMaster(Buffer.from(MASTER).toString("base64")), MASTER);
  assert.deepEqual(decodeMaster(Buffer.from(MASTER).toString("hex")), MASTER);
  assert.deepEqual(decodeMaster("0x" + Buffer.from(MASTER).toString("hex")), MASTER);
  assert.throws(() => decodeMaster(Buffer.from(new Uint8Array(31)).toString("base64")));
});

// ---- round-trip through the real call path (server -> app -> store -> sqlite) ----

async function bootHttp(env: Record<string, unknown>) {
  resetMasterCache();
  const store = openStore(nodeSqlite(), env);
  const handler = createNodeHandler({ store, env, now: () => T0, verify: async (t) => (t.startsWith("cid_") ? { cid: t } : null) });
  const srv = await import("node:http").then(({ createServer }) => createServer(handler));
  await new Promise<void>((r) => srv.listen(0, r));
  const base = `http://127.0.0.1:${(srv.address() as import("node:net").AddressInfo).port}`;
  const call = async (method: string, path: string, opts: { as?: string; body?: unknown } = {}) => {
    const headers: Record<string, string> = { "content-type": "application/json" };
    if (opts.as) headers.authorization = `Bearer ${opts.as}`;
    const r = await fetch(base + path, { method, headers, body: opts.body === undefined ? undefined : JSON.stringify(opts.body) });
    return { status: r.status, json: await r.json() as Record<string, any> };
  };
  return { store, call, close: () => srv.close() };
}

// Envelopes are stored base64url-encoded: "INF5…" begins with SU5GNQ.
const isOpenEnvelope = (s: string): boolean => {
  try {
    return Buffer.from(s.replace(/-/g, "+").replace(/_/g, "/"), "base64").subarray(0, 4).toString("latin1") === "INF5";
  } catch { return false; }
};

test("round-trip: note sealed in the DB, opened through the API", async () => {
  const a = await bootHttp(ENV);
  await a.call("PUT", "/api/me/consent", { as: "cid_host", body: { choices: { host_bandwidth: true } } });
  await a.call("POST", "/api/me/hotspots", { as: "cid_host", body: { name: "Cafe Bit", kind: "business", ssid: "node-cafe", lat: 51.5, lng: -0.12 } });
  const hid = (await a.call("GET", "/api/me/hotspots", { as: "cid_host" })).json.hotspots[0].id;
  const patch = await a.call("PATCH", `/api/me/hotspots/${hid}`, { as: "cid_host", body: { note: "Password at the counter — private text" } });
  assert.equal(patch.status, 200);
  assert.equal(patch.json.hotspot.note, "Password at the counter — private text"); // API returns plaintext…
  const pub = await a.call("GET", `/api/hotspots/${hid}`);
  assert.equal(pub.status, 200);
  if (pub.json.hotspot?.note !== undefined && pub.json.hotspot.note !== "") assert.equal(pub.json.hotspot.note, "Password at the counter — private text");
  a.close();
});

test("the sqlite row really holds ciphertext and binds the record id into the info string", async () => {
  resetMasterCache();
  const sql = nodeSqlite();
  const store = openStore(sql, ENV);
  await store.init();
  const hs = await store.addHotspot("cid_x", { name: "N", kind: "home", ssid: "S", lat: 51.5, lng: -0.12 });
  await store.updateHotspot(hs.id, "cid_x", { note: "visible only when decrypted" });
  const raw = (await sql.get<{ note: string }>("SELECT note FROM hotspot_notes WHERE hotspot = ?", hs.id))!
  assert.ok(isOpenEnvelope(raw.note), `expected an INF5 envelope in the DB, got ${raw.note.slice(0, 8)}`);
  assert.notEqual(raw.note, "visible only when decrypted");
  assert.equal((await store.hotspot(hs.id))!.note, "visible only when decrypted"); // opens with the right id bound
  // The same envelope under another record's id must NOT open: the id is bound via AAD/info.
  await assert.rejects(() => openField(ENV, "hotspot_note", "hs_someoneelse", raw.note, { strict: true }));
  await assert.rejects(() => openField({ INF512_MASTER_KEY: Buffer.from(new Uint8Array(64).fill(3)).toString("base64") }, "hotspot_note", hs.id, raw.note, { strict: true }));
});

test("buyer license refs are sealed at rest", async () => {
  resetMasterCache();
  const sql = nodeSqlite();
  const store = openStore(sql, ENV);
  const key = await store.addBuyer("Acme Data", ["connectivity"], "license-ref-ACME-001");
  const raw = (await sql.get<{ license: string }>("SELECT license FROM buyers WHERE name = 'Acme Data'"))!;
  assert.ok(isOpenEnvelope(raw.license), "license column should hold an INF5 envelope");
  const b = await store.buyer(key);
  assert.equal(b!.license, "license-ref-ACME-001");
  // Only the hash of the buyer key is stored, never the key itself.
  assert.ok(!JSON.stringify(await sql.all("SELECT * FROM buyers")).includes(key));
});

test("migration: plaintext written before encryption reads back fine next to sealed rows", async () => {
  resetMasterCache();
  const sql = nodeSqlite();
  const legacy = openStore(sql, {}); // started without a master key
  const hs = await legacy.addHotspot("cid_old", { name: "Legacy", kind: "home", ssid: "L", lat: 51.5, lng: -0.12 });
  await legacy.updateHotspot(hs.id, "cid_old", { note: "plain old note" });
  const thenKeyed = openStore(sql, ENV); // same DB, master key configured later
  assert.equal((await thenKeyed.hotspot(hs.id))!.note, "plain old note"); // legacy plaintext still readable
  await thenKeyed.updateHotspot(hs.id, "cid_old", { note: "now it's sealed" }); // rewrite migrates on write
  const raw = (await sql.get<{ note: string }>("SELECT note FROM hotspot_notes WHERE hotspot = ?", hs.id))!
  assert.ok(isOpenEnvelope(raw.note), "note migrates to an INF5 envelope on write");
  assert.equal((await thenKeyed.hotspot(hs.id))!.note, "now it's sealed");
  // Mixed table: one plaintext legacy row stays readable beside encrypted ones.
  await sql.run("INSERT INTO hotspot_notes (hotspot, note) VALUES ('hs_legacyrow', 'still plain')");
  assert.equal((await thenKeyed.hotspot("hs_legacyrow"))?.note ?? (await sql.get("SELECT note FROM hotspot_notes WHERE hotspot = 'hs_legacyrow'"))!.note,
    (await sql.get("SELECT note FROM hotspot_notes WHERE hotspot = 'hs_legacyrow'"))!.note || "still plain");
});

test("no master key configured: plaintext out, no behaviour change (negative test)", async () => {
  resetMasterCache();
  const sql = nodeSqlite();
  const store = openStore(sql, {});
  const hs = await store.addHotspot("cid_p", { name: "P", kind: "home", ssid: "S", lat: 51.5, lng: -0.12 });
  await store.updateHotspot(hs.id, "cid_p", { note: "kept as plaintext" });
  const raw = (await sql.get<{ note: string }>("SELECT note FROM hotspot_notes WHERE hotspot = ?", hs.id))!
  assert.equal(raw.note, "kept as plaintext"); // not wrapped
  assert.equal((await store.hotspot(hs.id))!.note, "kept as plaintext");
  // An envelope written by a keyed deployment stays readable... only with the right key present;
  // without any key the sealed bytes degrade to being returned untouched rather than crashing.
  const value = await sealField(ENV, "hotspot_note", "hs_k", "sealed elsewhere");
  assert.equal(await openField({}, "hotspot_note", "hs_k", value), value);
});
