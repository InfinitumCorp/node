import test from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
// @ts-ignore: plain ESM script
import { PUBLIC_KEY, usignPublic, usignSign, usignVerify } from "../scripts/sign-firmware.mjs";
import { existsSync, readFileSync } from "node:fs";

test("once there is a release key, the published SHA256SUMS is signed by it", (t) => {
  if (!existsSync(PUBLIC_KEY)) return t.skip("no release key yet (node scripts/sign-firmware.mjs --new-key)");
  const dir = new URL("../web/firmware/openwrt/", import.meta.url);
  const sig = new URL("SHA256SUMS.sig", dir);
  assert.ok(existsSync(sig), "web/firmware/openwrt/SHA256SUMS.sig is missing: node scripts/sign-firmware.mjs --key <private.pem>");
  assert.ok(usignVerify(readFileSync(new URL("SHA256SUMS", dir)), readFileSync(sig, "utf8"), readFileSync(PUBLIC_KEY, "utf8")),
    "SHA256SUMS changed since it was signed (routers would refuse the update): node scripts/sign-firmware.mjs --key <private.pem>");
});

test("usign signatures verify, and only for the same file and key", () => {
  const { privateKey } = generateKeyPairSync("ed25519");
  const other = generateKeyPairSync("ed25519").privateKey;
  const msg = Buffer.from("abc  nod-sync.sh\n");
  const sig = usignSign(msg, privateKey);
  const pub = usignPublic(privateKey);
  assert.match(pub, /^untrusted comment: .*\n[A-Za-z0-9+/]{56}\n$/);   // 42 bytes, as usign writes it
  assert.match(sig, /^untrusted comment: .*\n[A-Za-z0-9+/=]{100}\n$/); // 74 bytes
  assert.equal(usignVerify(msg, sig, pub), true);
  assert.equal(usignVerify(Buffer.from("abd  nod-sync.sh\n"), sig, pub), false);
  assert.equal(usignVerify(msg, sig, usignPublic(other)), false);
  assert.equal(usignVerify(msg, usignSign(msg, other), pub), false);
  assert.equal(usignVerify(msg, "untrusted comment: x\nnope\n", pub), false);
});
