import { after, test } from "node:test";
import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Runs firmware/openwrt/nod-update.sh as a POSIX shell would on a router, against a local HTTP server that
// plays the Nøde site. The signed-release path is what is tested here: the pinned release key, the usign
// check on SHA256SUMS.sig, trust on first use, and autoupdate=0. (static.test.ts covers the checksum path.)
// Stand-ins: uci (only node.settings.autoupdate), logger (prints), usign (accepts a signature file whose
// first line is GOOD). The shipped script is not changed.

const script = new URL("../firmware/openwrt/nod-update.sh", import.meta.url).pathname;
const hasTools = (() => {
  if (process.platform === "win32") return false;
  try { execFileSync("sh", ["-c", "command -v curl && command -v sha256sum"]); return true; } catch { return false; }
})();

const sha = (s: string) => createHash("sha256").update(s).digest("hex");
const KEY = "Nøde release public key\n";
const FILES: Record<string, string> = {
  "nod-limits.sh": "#!/bin/sh\necho new limits\n",
  "nod-sync.sh": "#!/bin/sh\necho new sync\n",
};

const roots: string[] = [];
after(() => { for (const r of roots) rmSync(r, { recursive: true, force: true }); });

const UCI_STUB = `#!/bin/sh
case "$*" in
  *autoupdate*) if [ "$NOD_TEST_AUTOUPDATE" = 0 ]; then echo 0; exit 0; fi ;;
esac
exit 1
`;
const LOGGER_STUB = `#!/bin/sh\nshift 2; echo "$*"\n`;
const USIGN_STUB = `#!/bin/sh
sig=""; prev=""
for a in "$@"; do [ "$prev" = -x ] && sig="$a"; prev="$a"; done
[ "$(head -n 1 "$sig" 2>/dev/null)" = GOOD ]
`;

type Opts = {
  pinned?: boolean;        // the router already has /etc/node/release.pub
  servedKey?: string;      // what the site serves as node-release.pub (default: the real key)
  sig?: string | null;     // SHA256SUMS.sig body; null = the site has no signature file
  usign?: boolean;         // whether usign is installed (default true)
  autoupdate?: boolean;    // false = uci node.settings.autoupdate=0
};

async function update(o: Opts): Promise<{ out: string; bin: string; pub: string }> {
  const root = mkdtempSync(join(tmpdir(), "nod-update-test-")); roots.push(root);
  const site = join(root, "site"), bin = join(root, "bin"), stubs = join(root, "stubs"), etc = join(root, "etc");
  for (const d of [site, bin, stubs, etc]) mkdirSync(d);
  const pub = join(etc, "release.pub");

  for (const [n, b] of Object.entries(FILES)) writeFileSync(join(site, n), b);
  writeFileSync(join(site, "node-release.pub"), o.servedKey ?? KEY);
  // The listed checksum is always for the real key, so a different served key is a mismatch.
  const sums = [...Object.entries(FILES), ["node-release.pub", KEY]]
    .map(([n, b]) => `${sha(b)}  ${n}\n`).join("");
  writeFileSync(join(site, "SHA256SUMS"), sums);
  if (o.sig !== null) writeFileSync(join(site, "SHA256SUMS.sig"), o.sig ?? "GOOD\n");

  if (o.pinned) writeFileSync(pub, KEY);
  writeFileSync(join(bin, "nod-limits"), "#!/bin/sh\necho old limits\n");
  writeFileSync(join(bin, "nod-sync"), "#!/bin/sh\necho old sync\n");

  const stub = (name: string, body: string) => { writeFileSync(join(stubs, name), body); chmodSync(join(stubs, name), 0o755); };
  stub("uci", UCI_STUB);
  stub("logger", LOGGER_STUB);
  if (o.usign !== false) stub("usign", USIGN_STUB);

  const srv = createServer((q, r) => {
    const name = (q.url ?? "").split("/").pop() ?? "";
    try { r.end(readFileSync(join(site, name))); } catch { r.statusCode = 404; r.end(); }
  });
  await new Promise<void>((res) => srv.listen(0, "127.0.0.1", res));
  const api = `http://127.0.0.1:${(srv.address() as { port: number }).port}`;
  try {
    const out = await new Promise<string>((res, rej) => {
      execFile("sh", [script], {
        env: {
          ...process.env,
          PATH: `${stubs}:${process.env.PATH}`,
          NOD_BIN: bin, NOD_PUB: pub, NODE_API: api,
          NOD_TEST_AUTOUPDATE: o.autoupdate === false ? "0" : "",
        },
        encoding: "utf8",
      }, (e, stdout, stderr) => (e ? rej(e) : res(stdout + stderr)));
    });
    return { out, bin, pub };
  } finally { srv.close(); }
}

const readBin = (bin: string, name: string) => readFileSync(join(bin, name), "utf8");

test("nod-update installs signed scripts when the signature checks out", { skip: !hasTools && "needs sh, curl and sha256sum" }, async () => {
  const r = await update({ pinned: true });
  assert.match(r.out, /installed new nod-sync.sh/);
  assert.match(readBin(r.bin, "nod-sync"), /new sync/);
  assert.match(readBin(r.bin, "nod-limits"), /new limits/);
});

test("nod-update installs nothing when a pinned key is set and the site has no signature", { skip: !hasTools && "needs sh, curl and sha256sum" }, async () => {
  const r = await update({ pinned: true, sig: null });
  assert.match(r.out, /the release isn't signed; not updating/);
  assert.match(readBin(r.bin, "nod-sync"), /old sync/);
  assert.match(readBin(r.bin, "nod-limits"), /old limits/);
});

test("nod-update refuses a release whose signature does not match the pinned key", { skip: !hasTools && "needs sh, curl and sha256sum" }, async () => {
  const r = await update({ pinned: true, sig: "BAD\n" });
  assert.match(r.out, /doesn't match the Nøde key; not updating/);
  assert.match(readBin(r.bin, "nod-sync"), /old sync/);
});

test("nod-update does not update when a pinned key is set but usign is missing", { skip: !hasTools && "needs sh, curl and sha256sum" }, async () => {
  const r = await update({ pinned: true, usign: false });
  assert.match(r.out, /can't check the release signature \(no usign\); not updating/);
  assert.match(readBin(r.bin, "nod-sync"), /old sync/);
});

test("nod-update pins the release key on first contact, then requires signatures", { skip: !hasTools && "needs sh, curl and sha256sum" }, async () => {
  const r = await update({ pinned: false });
  assert.match(r.out, /pinned the Nøde release key/);
  assert.equal(readFileSync(r.pub, "utf8"), KEY);
  assert.match(readBin(r.bin, "nod-sync"), /new sync/);
});

test("nod-update does not pin a served key that doesn't match the listed checksum", { skip: !hasTools && "needs sh, curl and sha256sum" }, async () => {
  const r = await update({ pinned: false, servedKey: "a different key\n" });
  assert.equal(existsSync(r.pub), false, "a key that fails its checksum must not be pinned");
});

test("nod-update does nothing when autoupdate is off", { skip: !hasTools && "needs sh, curl and sha256sum" }, async () => {
  const r = await update({ pinned: true, autoupdate: false });
  assert.equal(r.out, "");
  assert.match(readBin(r.bin, "nod-sync"), /old sync/);
});
