// Signs the router scripts' SHA256SUMS in OpenWrt's usign format (Ed25519), so routers can check that
// an update came from Nøde and not just from whoever serves the files (the Worker or the mirror).
//
//   node scripts/sign-firmware.mjs --key <private.pem>   sign web/firmware/openwrt/SHA256SUMS -> SHA256SUMS.sig
//   node scripts/sign-firmware.mjs --new-key <private.pem>
//       create the release key: the private key goes to <private.pem> (keep it out of git and off
//       OneDrive), the public key to firmware/openwrt/node-release.pub (public, committed)
//   node scripts/sign-firmware.mjs --selftest <dir>      throwaway key, for CI to check against real usign
//
// usign formats: a public key is base64("Ed" + 8-byte fingerprint + 32-byte key), a signature is
// base64("Ed" + fingerprint + 64-byte Ed25519 signature of the whole file), each under one
// "untrusted comment:" line. Verify on a router: usign -V -q -p node-release.pub -m SHA256SUMS
import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, sign, verify } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

const PKALG = Buffer.from("Ed");
const rawPublic = (key) => Buffer.from(createPublicKey(key).export({ format: "jwk" }).x, "base64url");
/** usign needs a fingerprint shared by the key and its signatures; any 8 bytes work, so derive them. */
export const fingerprint = (raw) => createHash("sha256").update(raw).digest().subarray(0, 8);

export function usignPublic(key, comment = "Node release key") {
  const raw = rawPublic(key);
  return `untrusted comment: ${comment}\n${Buffer.concat([PKALG, fingerprint(raw), raw]).toString("base64")}\n`;
}

export function usignSign(message, key, comment = "signed by the Node release key") {
  const priv = typeof key === "object" && key?.type === "private" ? key : createPrivateKey(key);
  const raw = rawPublic(priv);
  return `untrusted comment: ${comment}\n${Buffer.concat([PKALG, fingerprint(raw), sign(null, message, priv)]).toString("base64")}\n`;
}

const body = (text, size) => {
  const b = Buffer.from(String(text).split("\n")[1] ?? "", "base64");
  if (b.length !== size || !b.subarray(0, 2).equals(PKALG)) throw new Error("not a usign Ed25519 file");
  return b;
};

/** Checks a signature the way usign -V does: same fingerprint, valid Ed25519 signature. */
export function usignVerify(message, sigText, pubText) {
  try {
    const pub = body(pubText, 42), sig = body(sigText, 74);
    if (!pub.subarray(2, 10).equals(sig.subarray(2, 10))) return false;
    const key = createPublicKey({ key: { kty: "OKP", crv: "Ed25519", x: pub.subarray(10).toString("base64url") }, format: "jwk" });
    return verify(null, message, key, sig.subarray(10));
  } catch {
    return false;
  }
}

const root = new URL("../", import.meta.url);
export const PUBLIC_KEY = new URL("firmware/openwrt/node-release.pub", root);
const SUMS = new URL("web/firmware/openwrt/SHA256SUMS", root);

if (process.argv[1] && import.meta.filename === resolve(process.argv[1])) {
  const arg = (name) => { const i = process.argv.indexOf(name); return i > 0 ? process.argv[i + 1] : undefined; };
  if (arg("--selftest")) {
    const dir = arg("--selftest");
    mkdirSync(dir, { recursive: true });
    const { privateKey } = generateKeyPairSync("ed25519");
    const msg = readFileSync(SUMS);
    writeFileSync(join(dir, "test.pub"), usignPublic(privateKey, "throwaway CI key"));
    writeFileSync(join(dir, "SHA256SUMS"), msg);
    writeFileSync(join(dir, "SHA256SUMS.sig"), usignSign(msg, privateKey));
    console.log(`self-test key and signature in ${dir}`);
  } else if (arg("--new-key")) {
    const path = arg("--new-key");
    if (existsSync(path)) { console.error(`${path} already exists; not overwriting a release key`); process.exit(1); }
    if (existsSync(PUBLIC_KEY)) { console.error("firmware/openwrt/node-release.pub already exists; remove it first to rotate keys"); process.exit(1); }
    const { privateKey } = generateKeyPairSync("ed25519");
    writeFileSync(path, privateKey.export({ type: "pkcs8", format: "pem" }), { mode: 0o600 });
    writeFileSync(PUBLIC_KEY, usignPublic(privateKey));
    console.log(`private key: ${path}\npublic key:  firmware/openwrt/node-release.pub (commit it, then run node scripts/sync-firmware.mjs and sign)`);
  } else if (arg("--key")) {
    const key = readFileSync(arg("--key"));
    const msg = readFileSync(SUMS);
    const sig = usignSign(msg, key);
    if (existsSync(PUBLIC_KEY) && !usignVerify(msg, sig, readFileSync(PUBLIC_KEY, "utf8"))) {
      console.error("that private key doesn't match firmware/openwrt/node-release.pub"); process.exit(1);
    }
    writeFileSync(new URL("SHA256SUMS.sig", SUMS), sig);
    console.log("web/firmware/openwrt/SHA256SUMS.sig written");
  } else {
    console.error("usage: --key <private.pem> | --new-key <private.pem> | --selftest <dir>"); process.exit(1);
  }
}
