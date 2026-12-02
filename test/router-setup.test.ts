import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Runs firmware/openwrt/nod-setup.sh as a POSIX shell would on a router, with stand-ins for uci (settings in a
// file, with get, set, add_list, show, delete and commit), wifi, logger and the init.d scripts (which only log
// their calls). The script hard-codes /etc/config/*, /etc/node, /etc/crontabs/root, /usr/sbin and /etc/init.d, so
// each run uses a copy with those paths pointed at a temp directory (the shipped script is not changed). The
// scripts it copies into place are the real ones from firmware/openwrt.
// The promises under test: bad input stops before anything is changed; a home router gets the guest network,
// Wi-Fi, firewall and shaping and stays off until it is paired; a mesh relay does not hand out addresses or
// forward to the internet; re-running keeps the router key and replaces the cron job without touching others.

const fw = new URL("../firmware/openwrt/", import.meta.url).pathname;
const hasSh = (() => { try { execFileSync("sh", ["-c", "true"]); return true; } catch { return false; } })();
const skip = process.platform === "win32" || !hasSh;

// Settings live in $UCI_DB as "path=value" lines, the way uci show prints them.
const UCI_STUB = String.raw`#!/bin/sh
[ "$1" = -q ] && shift
db="$UCI_DB"; touch "$db"
case "$1" in
  get) v="$(grep "^$2=" "$db" | tail -n 1 | cut -d= -f2-)"; [ -n "$v" ] || exit 1; echo "$v" ;;
  show) grep "^$2\." "$db" || true ;;
  set) k="$(echo "$2" | cut -d= -f1)"; awk -v k="$k" 'index($0, k "=") != 1' "$db" > "$db.tmp"; echo "$2" >> "$db.tmp"; mv "$db.tmp" "$db" ;;
  add_list) echo "$2" >> "$db" ;;
  delete) awk -v p="$2" 'index($0, p "=") != 1 && index($0, p ".") != 1' "$db" > "$db.tmp" && mv "$db.tmp" "$db" ;;
  commit) echo "uci commit" >> "$LOG" ;;
esac
`;

// Logs "<name> <args>" for wifi, logger and each init.d script.
const LOG_STUB = '#!/bin/sh\necho "${0##*/} $*" >> "$LOG"\n';

// BSD sed (macOS) needs an empty suffix after -i, and reads BRE \( \) as literals; the shim passes -E and the
// copy's one BRE group is rewritten to ERE on the Mac (see runSetup). Only the Mac needs this shim.
const SED_SHIM_MAC = '#!/bin/sh\nif [ "$1" = -i ]; then shift; exec /usr/bin/sed -E -i "" "$@"; fi\nexec /usr/bin/sed -E "$@"\n';

// A router with two radios, your own Wi-Fi and LAN, and an SQM file. Nothing from Nøde yet.
const SETUP_DB = [
  "wireless.radio0=wifi-device",
  "wireless.radio0.disabled=1",
  "wireless.radio1=wifi-device",
  "wireless.radio1.disabled=1",
  "wireless.default_radio0=wifi-iface",
  "wireless.default_radio0.ssid=Home",
  "network.lan=interface",
  "network.lan.ipaddr=192.168.1.1",
  "firewall.lan=zone",
  "firewall.wan=zone",
].join("\n") + "\n";

const MESH_KEY = "test-mesh-key-not-a-secret-0123456789";
const NODE_KEY = "nr_test_key_0123456789";

type Run = {
  status: number | null;
  stdout: string;
  stderr: string;
  uci: string;
  log: string;
  cron: string | null;
  lines: string[];
  exists: (rel: string) => boolean;
  isExecutable: (rel: string) => boolean;
};

// vars are the environment the script sees (ROLE, MESH, NODE_KEY and so on); nothing else from the caller's
// environment is passed, so a stray NODE_KEY in the shell can't change a test.
function runSetup(vars: Record<string, string>, opts: { db?: string; cron?: string } = {}): Run {
  const root = mkdtempSync(join(tmpdir(), "nod-setup-test-"));
  try {
    const stubs = join(root, "stubs"); mkdirSync(stubs);
    const initd = join(root, "init.d"); mkdirSync(initd);
    const usrSbin = join(root, "usr-sbin"); mkdirSync(usrSbin);
    const keyDir = join(root, "etc-node"); mkdirSync(keyDir);
    const log = join(root, "log"); writeFileSync(log, "");
    const db = join(root, "uci.db"); writeFileSync(db, opts.db ?? SETUP_DB);
    const cron = join(root, "crontab");
    if (opts.cron !== undefined) writeFileSync(cron, opts.cron);
    const sqm = join(root, "sqm"); writeFileSync(sqm, "");

    // The scripts nod-setup copies into /usr/sbin, next to the runnable copy as they are next to the real one.
    for (const name of ["nod-limits.sh", "nod-sync.sh", "nod-update.sh", "nod-status.sh"]) {
      writeFileSync(join(root, name), readFileSync(join(fw, name)));
    }
    let body = readFileSync(join(fw, "nod-setup.sh"), "utf8")
      .replaceAll("/etc/crontabs/root", cron)
      .replaceAll("/etc/config/sqm", sqm)
      .replaceAll("/etc/config/node", join(root, "config-node"))
      .replaceAll("/etc/node", keyDir)
      .replaceAll("/usr/sbin/", usrSbin + "/")
      .replaceAll("/etc/init.d/", initd + "/");
    // On the Mac only: the script's sed expressions use BusyBox BRE (\|, \(, \)); BSD sed under the -E shim needs
    // the ERE spelling. The router's own sed is not changed.
    if (process.platform === "darwin") body = body.replaceAll("\\|", "|").replaceAll("\\(", "(").replaceAll("\\)", ")");
    const runnable = join(root, "nod-setup.sh");
    writeFileSync(runnable, body);

    const write = (dir: string, name: string, text: string) => { writeFileSync(join(dir, name), text); chmodSync(join(dir, name), 0o755); };
    write(stubs, "uci", UCI_STUB);
    write(stubs, "wifi", LOG_STUB);
    write(stubs, "logger", LOG_STUB);
    for (const name of ["cron", "network", "firewall", "sqm"]) write(initd, name, LOG_STUB);
    if (process.platform === "darwin") write(stubs, "sed", SED_SHIM_MAC);

    const r = spawnSync("sh", [runnable], {
      env: { PATH: `${stubs}:${process.env.PATH}`, UCI_DB: db, LOG: log, ...vars },
      encoding: "utf8",
    });
    // Read everything while the temp dir still exists; the caller only gets the captured values.
    const uci = readFileSync(db, "utf8");
    const installed = (rel: string) => existsSync(join(root, rel));
    const executable = (rel: string) => installed(rel) && (statSync(join(root, rel)).mode & 0o111) !== 0;
    const scripts = ["usr-sbin/nod-limits", "usr-sbin/nod-sync", "usr-sbin/nod-update", "usr-sbin/nod-status"];
    const present = new Set(scripts.filter(installed));
    const runnableScripts = new Set(scripts.filter(executable));
    return {
      status: r.status,
      stdout: r.stdout ?? "",
      stderr: r.stderr ?? "",
      uci,
      log: readFileSync(log, "utf8"),
      cron: existsSync(cron) ? readFileSync(cron, "utf8") : null,
      lines: uci.split("\n"),
      exists: (rel: string) => present.has(rel),
      isExecutable: (rel: string) => runnableScripts.has(rel),
    };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

test("router setup: a home router gets the guest network, Wi-Fi, firewall and shaping, and stays off until paired", { skip }, () => {
  const r = runSetup({ MAX_MBPS: "20", NODE_KEY }, { cron: "0 3 * * * /usr/bin/backup-home\n" });
  assert.equal(r.status, 0, r.stderr);
  for (const line of [
    "node.settings.role=home", "node.settings.max_mbps=20", "node.settings.daily_mb=2048",
    "node.settings.active=0", `node.settings.key=${NODE_KEY}`,
    "network.guest.ipaddr=10.77.0.1", "dhcp.guest.interface=guest",
    "wireless.node_ap_radio0.encryption=owe", "wireless.node_ap_radio0.isolate=1",
    "wireless.node_ap_radio0.disabled=1", "wireless.node_ap_radio1.disabled=1",
    "wireless.radio0.disabled=0", "wireless.radio1.disabled=0",
    "firewall.node_guest.forward=REJECT", "firewall.node_guest_wan=forwarding",
    "firewall.node_guest_wan.dest=wan", "sqm.node_guest.download=20000", "sqm.node_guest.upload=20000",
    "sqm.node_guest.eqdisc_opts=dual-dsthost", "sqm.node_guest.iqdisc_opts=dual-srchost",
  ]) {
    assert.ok(r.lines.includes(line), `expected ${line}`);
  }
  assert.ok(r.lines.includes("wireless.default_radio0.ssid=Home"), "your Wi-Fi stays");
  assert.ok(r.lines.includes("network.lan.ipaddr=192.168.1.1"), "your LAN stays");
  assert.ok(r.lines.includes("firewall.lan=zone"), "your firewall zones stay");
  assert.ok(r.lines.some((l) => l.startsWith("firewall.node_guest_nolan.dest_ip=192.168.0.0/16")), "private ranges are blocked for guests");
  assert.match(r.log, /^uci commit$/m);
  assert.match(r.log, /^network reload$/m);
  assert.match(r.log, /^firewall reload$/m);
  assert.match(r.log, /^sqm reload$/m);
  assert.match(r.log, /^cron restart$/m);
  assert.match(r.stdout, /Nøde home configured and paired\./);
  assert.equal(r.exists("usr-sbin/nod-limits"), true, "nod-limits is installed");
  assert.equal(r.isExecutable("usr-sbin/nod-sync"), true, "nod-sync is executable");
  assert.equal(r.exists("usr-sbin/nod-update"), true, "nod-update is installed");
  assert.equal(r.exists("usr-sbin/nod-status"), true, "nod-status is installed");
  assert.ok(r.cron?.includes("0 3 * * * /usr/bin/backup-home"), "other cron lines stay");
  assert.match(r.cron ?? "", /^\*\/5 \* \* \* \* .*nod-sync$/m, "the sync runs every 5 minutes");
});

test("router setup: without a key, sharing starts OFF and the output says how to pair", { skip }, () => {
  const r = runSetup({});
  assert.equal(r.status, 0, r.stderr);
  assert.ok(r.lines.includes("node.settings.active=0"));
  assert.ok(!r.lines.some((l) => l.startsWith("node.settings.key=")), "no key is written");
  assert.match(r.stdout, /Nøde home configured\. Sharing is OFF\./);
  assert.ok(r.lines.includes("node.settings.api=https://node.infinitumcorporation.ai"), "the default app address is used");
});

test("router setup: a mesh relay does not hand out addresses or forward to the internet", { skip }, () => {
  const r = runSetup({ ROLE: "relay", MESH: "1", MESH_KEY });
  assert.equal(r.status, 0, r.stderr);
  assert.ok(r.lines.includes("network.guest.proto=none"), "the relay doesn't serve addresses");
  assert.ok(r.lines.includes("dhcp.guest.ignore=1"), "the relay's DHCP is off");
  assert.ok(!r.lines.some((l) => l.startsWith("network.guest.ipaddr=")), "the relay has no guest address of its own");
  assert.ok(r.lines.includes("wireless.node_mesh_radio0.mesh_id=nodemesh"), "the mesh link is set up");
  assert.ok(r.lines.includes(`wireless.node_mesh_radio0.key=${MESH_KEY}`));
  assert.ok(!r.lines.includes("firewall.node_guest_wan=forwarding"), "only the gateway forwards to the internet");
});

test("router setup: a mesh gateway keeps its guest address and forwards to the uplink", { skip }, () => {
  const r = runSetup({ ROLE: "gateway", MESH: "1", MESH_KEY, UPLINK: "wan" });
  assert.equal(r.status, 0, r.stderr);
  assert.ok(r.lines.includes("network.guest.ipaddr=10.77.0.1"));
  assert.ok(r.lines.includes("firewall.node_guest_wan=forwarding"));
  assert.ok(r.lines.includes("firewall.node_guest_wan.dest=wan"));
  assert.ok(!r.lines.includes("dhcp.guest.ignore=1"));
});

test("router setup: bad input stops before anything is changed", { skip }, () => {
  const cases: [string, Record<string, string>, RegExp][] = [
    ["unknown role", { ROLE: "cloud" }, /ROLE must be home, business, relay or gateway/],
    ["relay without mesh", { ROLE: "relay" }, /A relay only makes sense with MESH=1/],
    ["short mesh key", { MESH: "1", MESH_KEY: "short" }, /MESH_KEY of at least 32 characters/],
    ["zero Mbit/s", { MAX_MBPS: "0" }, /MAX_MBPS must be a whole number/],
    ["fractional Mbit/s", { MAX_MBPS: "2.5" }, /MAX_MBPS must be a whole number/],
    ["hour 24", { HOURS: "8 24" }, /HOURS must be hours from 0 to 23/],
    ["SSID too long", { SSID: "x".repeat(33) }, /SSID must be 1 to 32 bytes/],
    ["SSID with a control character", { SSID: "Nøde\u0001" }, /SSID can't contain control characters/],
    ["key not from the app", { NODE_KEY: "abc123" }, /NODE_KEY must be the key from the app/],
    ["key with odd characters", { NODE_KEY: "nr_abc$(id)" }, /NODE_KEY has characters a Nøde key never has/],
    ["plain http API", { NODE_API: "http://example.com" }, /NODE_API must start with https/],
  ];
  for (const [name, vars, message] of cases) {
    const r = runSetup(vars);
    assert.notEqual(r.status, 0, `${name} should fail`);
    assert.match(r.stderr, message, name);
    assert.equal(r.uci, SETUP_DB, `${name} must not change the settings`);
    assert.equal(r.log, "", `${name} must not commit, reload or restart anything`);
    assert.equal(r.cron, null, `${name} must not create the cron job`);
    assert.equal(r.exists("usr-sbin/nod-limits"), false, `${name} must not install scripts`);
  }
});

test("router setup: re-running keeps the router key and replaces only the Nøde cron line", { skip }, () => {
  const existing = "0 3 * * * /usr/bin/backup-home\n*/5 * * * * /old/path/nod-sync\n";
  const r = runSetup({ MAX_MBPS: "10" }, { db: SETUP_DB + `node.settings=node\nnode.settings.key=${NODE_KEY}\n`, cron: existing });
  assert.equal(r.status, 0, r.stderr);
  assert.ok(r.lines.includes(`node.settings.key=${NODE_KEY}`), "the paired key survives a re-run");
  assert.match(r.stdout, /configured and paired/);
  assert.equal(r.cron?.split("\n").filter((l) => l.includes("nod-sync")).length, 1, `exactly one sync line, cron was:\n${r.cron}`);
  assert.ok(!r.cron?.includes("/old/path/nod-sync"), "the old sync line is replaced");
  assert.ok(r.cron?.includes("0 3 * * * /usr/bin/backup-home"), "other cron lines stay");
});
