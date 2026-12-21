import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { test } from "node:test";
import { mirrorClient } from "../src/app.ts";

const SECRET = "mirror-test-secret";
const ID = "AAAAAAAAAAAAAAAAAAAAAA"; // 22 url-safe chars
// Same scheme as mirror/server.mjs clientTag: first 22 chars of base64url(HMAC-SHA256(secret, "sig:<id>")).
const sig = (id: string, secret = SECRET) => createHmac("sha256", secret).update(`sig:${id}`).digest("base64url").slice(0, 22);

test("mirrorClient: a correctly signed tag yields the ru:<id> limiter key", async () => {
  assert.equal(await mirrorClient(`${ID}.${sig(ID)}`, SECRET), `ru:${ID}`);
});

test("mirrorClient: wrong signature, wrong secret or a swapped id is refused", async () => {
  assert.equal(await mirrorClient(`${ID}.${"B".repeat(22)}`, SECRET), "");
  assert.equal(await mirrorClient(`${ID}.${sig(ID, "other-secret")}`, SECRET), "");
  const other = "C".repeat(22);
  assert.equal(await mirrorClient(`${other}.${sig(ID)}`, SECRET), "");
});

test("mirrorClient: missing tag, missing secret and malformed tags give no key", async () => {
  const good = `${ID}.${sig(ID)}`;
  assert.equal(await mirrorClient(null, SECRET), "");
  assert.equal(await mirrorClient("", SECRET), "");
  assert.equal(await mirrorClient(good, ""), "");
  assert.equal(await mirrorClient(`${ID}`, SECRET), "");
  assert.equal(await mirrorClient(`${ID.slice(1)}.${sig(ID)}`, SECRET), "");
  assert.equal(await mirrorClient(`${good}x`, SECRET), "");
  assert.equal(await mirrorClient(` ${good}`, SECRET), "");
  assert.equal(await mirrorClient(`${ID}.${sig(ID)}\n`, SECRET), "");
});
