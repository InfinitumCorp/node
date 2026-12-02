import { after, test } from "node:test";
import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Runs web/firmware/openwrt/nod-install.sh as a POSIX shell would on a router. The one-command installer must
// refuse to run nod-setup unless every downloaded script matches SHA256SUMS, and must pin node-release.pub only
// when its checksum is listed. Stand-ins: curl serves files from a local "site" folder by basename (the host in
// NODE_API is never contacted), and nod-setup is a stub that records what it was run with. The shipped scripts
// are not changed; the stub nod-setup is a fixture, not a shipped file.

const script = new URL("../web/firmware/openwrt/nod-install.sh", import.meta.url).pathname;
const hasTools = (() => {
  if (process.platform === "win32") return false;
  try { execFileSync("sh", ["-c", "command -v sha256sum"]); return true; } catch { return false; }
})();

const sha = (s: string) => createHash("sha256").update(s).digest("hex");
const KEY = "Nøde release public key\n";
const SETUP_STUB = `#!/bin/sh
echo "ran" > "$NOD_MARK"
echo "$PWD" >> "$NOD_MARK"
echo "$NODE_API" >> "$NOD_MARK"
[ -f ./node-release.pub ] && echo "has-key" >> "$NOD_MARK"
exit 0
`;
const CURL_STUB = `#!/bin/sh
out=""; url=""
while [ $# -gt 0 ]; do
  case "$1" in
    -o) out="$2"; shift 2 ;;
    --max-time) shift 2 ;;
    -*) shift ;;
    *) url="$1"; shift ;;
  esac
done
name="\${url##*/}"
cp "$NOD_SITE/$name" "$out" 2>/dev/null || exit 22
`;

const roots: string[] = [];
after(() => { for (const r of roots) rmSync(r, { recursive: true, force: true }); });

type Opts = {
  tamper?: string;          // a file whose served bytes differ from its listed checksum
  listKey?: boolean;        // list node-release.pub in SHA256SUMS (default true)
  serveKey?: string;        // what the site serves as node-release.pub (default the real key)
};

async function install(o: Opts = {}): Promise<{ out: string; code: number; marker: string | null }> {
  const root = mkdtempSync(join(tmpdir(), "nod-install-test-")); roots.push(root);
  const site = join(root, "site"), stubs = join(root, "stubs");
  mkdirSync(site); mkdirSync(stubs);
  const marker = join(root, "setup-ran.txt");

  const files: Record<string, string> = {
    "nod-setup.sh": SETUP_STUB,
    "nod-limits.sh": "#!/bin/sh\necho limits\n",
    "nod-sync.sh": "#!/bin/sh\necho sync\n",
    "nod-update.sh": "#!/bin/sh\necho update\n",
    "nod-status.sh": "#!/bin/sh\necho status\n",
  };
  for (const [n, b] of Object.entries(files)) writeFileSync(join(site, n), b);
  writeFileSync(join(site, "node-release.pub"), o.serveKey ?? KEY);

  const listed: Record<string, string> = { ...files };
  if (o.listKey !== false) listed["node-release.pub"] = KEY;
  const sums = Object.entries(listed).map(([n, b]) => `${sha(b)}  ${n}\n`).join("");
  writeFileSync(join(site, "SHA256SUMS"), sums);
  if (o.tamper) writeFileSync(join(site, o.tamper), "tampered after the checksum was published\n");

  const stub = (name: string, body: string) => { writeFileSync(join(stubs, name), body); chmodSync(join(stubs, name), 0o755); };
  stub("curl", CURL_STUB);

  const r = await new Promise<{ out: string; code: number }>((res) => {
    execFile("sh", [script], {
      env: {
        ...process.env,
        PATH: `${stubs}:${process.env.PATH}`,
        NOD_SITE: site, NOD_MARK: marker,
        NODE_API: "https://node.test",
      },
      encoding: "utf8",
    }, (e, stdout, stderr) => {
      const code = e && typeof e.code === "number" ? e.code : e ? 1 : 0;
      res({ out: stdout + stderr, code });
    });
  });
  return { ...r, marker: existsSync(marker) ? readFileSync(marker, "utf8") : null };
}

test("nod-install runs nod-setup when every download matches SHA256SUMS", { skip: !hasTools && "needs sh and sha256sum" }, async () => {
  const r = await install();
  assert.equal(r.code, 0, r.out);
  assert.ok(r.marker, "nod-setup should have been run");
  const [ran, cwd, api, key] = r.marker.trim().split("\n");
  assert.equal(ran, "ran");
  assert.ok(cwd.startsWith("/") && cwd.includes("nod-fw."), "setup runs from its temp folder");
  assert.equal(api, "https://node.test", "NODE_API is handed to nod-setup");
  assert.equal(key, "has-key", "the listed release key is downloaded next to nod-setup");
});

test("nod-install changes nothing when a script fails its checksum", { skip: !hasTools && "needs sh and sha256sum" }, async () => {
  const r = await install({ tamper: "nod-sync.sh" });
  assert.notEqual(r.code, 0);
  assert.match(r.out, /nod-sync\.sh didn't download correctly \(checksum mismatch\)\. Nothing was changed\./);
  assert.equal(r.marker, null, "nod-setup must not run");
});

test("nod-install stops before nod-setup when the release key fails its checksum", { skip: !hasTools && "needs sh and sha256sum" }, async () => {
  const r = await install({ serveKey: "a different key\n" });
  assert.notEqual(r.code, 0);
  assert.match(r.out, /node-release\.pub didn't download correctly \(checksum mismatch\)\. Nothing was changed\./);
  assert.equal(r.marker, null, "nod-setup must not run");
});

test("nod-install runs without a release key when the site lists none", { skip: !hasTools && "needs sh and sha256sum" }, async () => {
  const r = await install({ listKey: false });
  assert.equal(r.code, 0, r.out);
  assert.ok(r.marker, "nod-setup should have been run");
  assert.doesNotMatch(r.marker, /has-key/, "no key is downloaded when none is listed");
});

test("nod-install removes its temp folder after nod-setup finishes", { skip: !hasTools && "needs sh and sha256sum" }, async () => {
  const r = await install();
  assert.equal(r.code, 0, r.out);
  const cwd = r.marker!.trim().split("\n")[1];
  assert.equal(existsSync(cwd), false, "the downloaded scripts are removed on exit");
});
