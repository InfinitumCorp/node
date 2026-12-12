// src/crypt.ts edge cases: key decoding, strict/lenient opening, id binding, envelope detection,
// large and non-ASCII values. Keys here are random per run; nothing is persisted.
import { test } from "node:test";
import assert from "node:assert/strict";
import { decodeMaster, openField, resetMasterCache, sealField, INFO_PURPOSE } from "../src/crypt.ts";

const rnd = () => crypto.getRandomValues(new Uint8Array(64));
const b64 = (k: Uint8Array) => Buffer.from(k).toString("base64");
const quiet = async <T>(fn: () => Promise<T>): Promise<T> => {
  const warn = console.warn; console.warn = () => {};
  try { return await fn(); } finally { console.warn = warn; }
};

test("decodeMaster: hex with 0x/0X prefix and surrounding whitespace", () => {
  const k = rnd(), hex = Buffer.from(k).toString("hex");
  assert.deepEqual(decodeMaster(`  0X${hex.toUpperCase()}\n`), k);
  assert.deepEqual(decodeMaster(`\t${hex}  `), k);
});

test("decodeMaster: base64 keys that start with 0x/0X are base64, not hex", () => {
  // Regression: ~1 in 2048 random base64 keys begin with "0x" or "0X" and used to be misparsed.
  let found = 0;
  for (let i = 0; i < 200_000 && found < 3; i++) {
    const k = rnd(), s = b64(k);
    if (!/^0x/i.test(s)) continue;
    found++;
    assert.deepEqual(decodeMaster(s), k);
  }
  assert.ok(found > 0);
  // Deterministic case as well: bytes d3 1x.. base64-encode to a "0x" prefix.
  const k = new Uint8Array(64); k[0] = 0xd3; k[1] = 0x10;
  assert.ok(b64(k).startsWith("0x"));
  assert.deepEqual(decodeMaster(b64(k)), k);
});

test("decodeMaster: no silent zero bytes from bad hex; wrong hex lengths rejected", () => {
  const hex = Buffer.from(rnd()).toString("hex");
  assert.throws(() => decodeMaster("0x" + "zz" + hex.slice(2)), /64 bytes/);
  assert.throws(() => decodeMaster("0x" + hex.slice(2)), /64 bytes/);
  assert.throws(() => decodeMaster("0x" + hex + "ab"), /64 bytes/);
});

test("decodeMaster: rejects invalid base64 and wrong lengths", () => {
  assert.throws(() => decodeMaster("not*base64!"), /neither 128 hex chars nor valid base64/);
  assert.throws(() => decodeMaster(b64(new Uint8Array(65))), /got 65/);
  assert.throws(() => decodeMaster(""), /got 0/);
});

test("seal/open round-trip: empty, unicode and large values; ciphertext is base64url", async () => {
  resetMasterCache();
  const env = { INF512_MASTER_KEY: b64(rnd()) };
  for (const v of ["", "Café ☕ — 東京 🛜", "x".repeat(300_000)]) {
    const sealed = await sealField(env, INFO_PURPOSE.note, "hs_1", v);
    assert.match(sealed, /^SU5GN[A-Za-z0-9_-]*$/, "INF5 magic, base64url alphabet, no padding");
    assert.notEqual(sealed, v);
    assert.equal(await openField(env, INFO_PURPOSE.note, "hs_1", sealed, { strict: true }), v);
  }
});

test("sealing is randomised: same value twice gives different envelopes", async () => {
  resetMasterCache();
  const env = { INF512_MASTER_KEY: b64(rnd()) };
  const a = await sealField(env, INFO_PURPOSE.license, "b1", "LIC-1");
  const b = await sealField(env, INFO_PURPOSE.license, "b1", "LIC-1");
  assert.notEqual(a, b);
});

test("record id and purpose are bound: swapping either fails strict, degrades lenient", async () => {
  resetMasterCache();
  const env = { INF512_MASTER_KEY: b64(rnd()) };
  const sealed = await sealField(env, INFO_PURPOSE.note, "hs_1", "secret");
  await assert.rejects(openField(env, INFO_PURPOSE.note, "hs_2", sealed, { strict: true }), /hotspot_note\/hs_2/);
  await assert.rejects(openField(env, INFO_PURPOSE.license, "hs_1", sealed, { strict: true }));
  assert.equal(await quiet(() => openField(env, INFO_PURPOSE.note, "hs_2", sealed)), sealed);
});

test("wrong key: strict throws, lenient returns stored bytes, never the plaintext", async () => {
  resetMasterCache();
  const sealed = await sealField({ INF512_MASTER_KEY: b64(rnd()) }, INFO_PURPOSE.note, "h", "secret");
  const other = { INF512_MASTER_KEY: b64(rnd()) };
  await assert.rejects(openField(other, INFO_PURPOSE.note, "h", sealed, { strict: true }));
  assert.equal(await quiet(() => openField(other, INFO_PURPOSE.note, "h", sealed)), sealed);
});

test("malformed or missing key: writes stay plaintext, sealed reads pass through", async () => {
  resetMasterCache();
  const good = { INF512_MASTER_KEY: b64(rnd()) };
  const sealed = await sealField(good, INFO_PURPOSE.note, "h", "secret");
  for (const env of [{}, { INF512_MASTER_KEY: "0xnothex" }, { INF512_MASTER_KEY: 42 }]) {
    assert.equal(await quiet(() => sealField(env, INFO_PURPOSE.note, "h", "plain")), "plain");
    assert.equal(await quiet(() => openField(env, INFO_PURPOSE.note, "h", sealed, { strict: true })), sealed);
  }
});

test("plaintext that is not an envelope opens as itself, even in strict mode", async () => {
  resetMasterCache();
  const env = { INF512_MASTER_KEY: b64(rnd()) };
  for (const v of ["", "hello", "SU5GNQ", "has spaces SU5GNQAAAAAAAA", "AAAAAAAAAAAAAAAA", "Wi-Fi_pass-1234"]) {
    assert.equal(await openField(env, INFO_PURPOSE.note, "h", v, { strict: true }), v);
  }
});

test("truncated or tampered envelope: strict throws, lenient returns stored", async () => {
  resetMasterCache();
  const env = { INF512_MASTER_KEY: b64(rnd()) };
  const sealed = await sealField(env, INFO_PURPOSE.note, "h", "secret value");
  // Flip a char in the ciphertext body (not the last one, whose low bits may be padding).
  const at = sealed.length - 10;
  const flipped = sealed.slice(0, at) + (sealed[at] === "A" ? "B" : "A") + sealed.slice(at + 1);
  // Truncations of every residue mod 4, including the one that is invalid base64.
  const truncations = [1, 2, 3, 4].map((n) => sealed.slice(0, sealed.length - n));
  for (const bad of [flipped, ...truncations]) {
    await assert.rejects(openField(env, INFO_PURPOSE.note, "h", bad, { strict: true }));
    assert.equal(await quiet(() => openField(env, INFO_PURPOSE.note, "h", bad)), bad);
  }
});
