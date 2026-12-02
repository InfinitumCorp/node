import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Runs firmware/openwrt/nod-uninstall.sh as a POSIX shell would on a router, with stand-ins for uci (settings in
// a file, with show, delete and commit), wifi, logger and the init.d scripts (which only log their calls). The
// script hard-codes /etc/config/node, /etc/crontabs/root, /tmp/node-* and friends, so each run uses a copy with
// those paths pointed at a temp directory (the shipped script is not changed). That keeps this test off the
// real /tmp files the other router tests use.
// The promises under test: your own Wi-Fi, LAN and radios are left alone; the router key file and the Nøde
// scripts are removed; the cron job is removed without touching other cron lines; and it is safe to run on a
// router that never had some of these pieces.

const script = new URL("../firmware/openwrt/nod-uninstall.sh", import.meta.url).pathname;
const hasSh = (() => { try { execFileSync("sh", ["-c", "true"]); return true; } catch { return false; } })();
const skip = process.platform === "win32" || !hasSh;

const UCI_STUB = String.raw`#!/bin/sh
# Stand-in for OpenWrt uci: settings live in $UCI_DB as "path=value" lines, like uci show prints them.
[ "$1" = -q ] && shift
db="$UCI_DB"; touch "$db"
case "$1" in
  show) grep "^$2\." "$db" || true ;;
  delete) awk -v p="$2" 'index($0, p "=") != 1 && index($0, p ".") != 1' "$db" > "$db.tmp" && mv "$db.tmp" "$db" ;;
  commit) echo "uci commit" >> "$LOG" ;;
esac
`;

// Logs "<name> <args>" for wifi, logger and each init.d script.
const LOG_STUB = '#!/bin/sh\necho "${0##*/} $*" >> "$LOG"\n';

// BSD sed (macOS) needs an empty suffix after -i; BusyBox sed on the router does not. BSD sed also reads BRE
// \| \( \) as literals, so on the Mac the copy's sed calls are rewritten to extended regex (see runUninstall).
// Only the Mac needs this shim.
const SED_SHIM_MAC = '#!/bin/sh\nif [ "$1" = -i ]; then shift; exec /usr/bin/sed -E -i "" "$@"; fi\nexec /usr/bin/sed -E "$@"\n';

const UCI_DB = [
  "wireless.node_ap_radio0=wifi-iface",
  "wireless.node_ap_radio0.ssid=Nøde",
  "wireless.node_mesh_radio0=wifi-iface",
  "wireless.node_mesh_radio0.mesh_id=Nøde",
  "wireless.default_radio0=wifi-iface",
  "wireless.default_radio0.ssid=Home",
  "wireless.radio0.disabled=0",
  "network.lan.ipaddr=192.168.1.1",
  "network.guest=interface",
  "network.guest.proto=static",
  "network.guest_dev=device",
  "dhcp.lan=dhcp",
  "dhcp.guest=dhcp",
  "firewall.lan=zone",
  "firewall.node_guest=rule",
  "firewall.node_guest_wan=rule",
  "sqm.wan=queue",
  "sqm.node_guest=queue",
].join("\n") + "\n";

const DEFAULT_CRON = [
  "*/5 * * * * /usr/sbin/nod-sync",
  "* * * * * /usr/sbin/nod-limits",
  "0 3 * * * /usr/bin/backup-home",
].join("\n") + "\n";

// The files the script removes, in their temp-dir form.
const FILES = ["usr-sbin-nod-limits", "usr-sbin-nod-sync", "usr-sbin-nod-update", "usr-sbin-nod-status",
  "config-node", "tmp-node-state", "tmp-node-usage", "tmp-node-synced", "tmp-node-updated"];

// sqm: false means the router has no SQM at all (no /etc/config/sqm and no /etc/init.d/sqm).
type Opts = { cron?: string | null; sqm?: boolean };

function runUninstall(opts: Opts = {}) {
  const root = mkdtempSync(join(tmpdir(), "nod-uninstall-test-"));
  try {
    const stubs = join(root, "stubs"); mkdirSync(stubs);
    const initd = join(root, "init.d"); mkdirSync(initd);
    const log = join(root, "log"); writeFileSync(log, "");
    const db = join(root, "uci.db"); writeFileSync(db, UCI_DB);
    const cron = join(root, "crontab");
    if (opts.cron !== null) writeFileSync(cron, opts.cron ?? DEFAULT_CRON);
    const hasSqm = opts.sqm !== false;
    const sqm = join(root, "sqm");
    if (hasSqm) writeFileSync(sqm, "");
    for (const f of FILES) writeFileSync(join(root, f), "nr_test_key_0123456789\n");
    const keyDir = join(root, "etc-node"); mkdirSync(keyDir);
    writeFileSync(join(keyDir, "node.key"), "nr_test_key_0123456789\n");

    let body = readFileSync(script, "utf8")
      .replaceAll("/etc/crontabs/root", cron)
      .replaceAll("/etc/config/sqm", sqm)
      .replaceAll("/etc/config/node", join(root, "config-node"))
      .replaceAll("/etc/node", keyDir)
      .replaceAll("/usr/sbin/nod-", join(root, "usr-sbin-nod-"))
      .replaceAll("/tmp/node-", join(root, "tmp-node-"))
      .replaceAll("/etc/init.d/", initd + "/");
    // On the Mac only: the script's two sed expressions use BusyBox BRE (\|, \(, \)); BSD sed needs the ERE
    // spelling, and the shim passes -E. The router's own sed is not changed.
    if (process.platform === "darwin") body = body.replaceAll("\\|", "|").replaceAll("\\(", "(").replaceAll("\\)", ")");
    const runnable = join(root, "nod-uninstall.sh");
    writeFileSync(runnable, body);

    const write = (dir: string, name: string, body: string) => { writeFileSync(join(dir, name), body); chmodSync(join(dir, name), 0o755); };
    write(stubs, "uci", UCI_STUB);
    write(stubs, "wifi", LOG_STUB);
    write(stubs, "logger", LOG_STUB);
    for (const name of ["cron", "network", "firewall"]) write(initd, name, LOG_STUB);
    if (hasSqm) write(initd, "sqm", LOG_STUB);
    if (process.platform === "darwin") write(stubs, "sed", SED_SHIM_MAC);

    const stdout = execFileSync("sh", [runnable], {
      env: { ...process.env, PATH: `${stubs}:${process.env.PATH}`, UCI_DB: db, LOG: log },
      encoding: "utf8",
    });
    return {
      stdout,
      uci: readFileSync(db, "utf8"),
      log: readFileSync(log, "utf8"),
      cron: existsSync(cron) ? readFileSync(cron, "utf8") : null,
      exists: (name: string) => existsSync(join(root, name)),
      keyFileExists: existsSync(join(keyDir, "node.key")),
      keyDirExists: existsSync(keyDir),
    };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

test("router uninstall: removes Nøde's Wi-Fi, guest network, firewall and shaping; keeps yours", { skip }, () => {
  const r = runUninstall();
  const lines = r.uci.split("\n");
  for (const gone of ["wireless.node_ap_", "wireless.node_mesh_", "network.guest=", "network.guest.",
    "network.guest_dev=", "dhcp.guest=", "firewall.node_guest", "sqm.node_guest"]) {
    assert.equal(lines.some((l) => l.startsWith(gone)), false, `${gone} should be removed`);
  }
  assert.match(r.uci, /^wireless\.default_radio0\.ssid=Home$/m, "your own Wi-Fi network stays");
  assert.match(r.uci, /^network\.lan\.ipaddr=192\.168\.1\.1$/m, "the LAN stays");
  assert.match(r.uci, /^dhcp\.lan=dhcp$/m, "your DHCP stays");
  assert.match(r.uci, /^firewall\.lan=zone$/m, "your firewall zones stay");
  assert.match(r.uci, /^sqm\.wan=queue$/m, "your own SQM queue stays");
  assert.match(r.uci, /^wireless\.radio0\.disabled=0$/m, "radios that nod-setup switched on stay on");
  assert.match(r.log, /^uci commit$/m);
});

test("router uninstall: the cron job goes and other cron lines stay", { skip }, () => {
  const r = runUninstall();
  assert.equal(r.cron, "0 3 * * * /usr/bin/backup-home\n");
  assert.match(r.log, /^cron restart$/m);
});

test("router uninstall: the key file, scripts and state are removed, and the radios are reloaded", { skip }, () => {
  const r = runUninstall();
  assert.equal(r.keyFileExists, false, "the router key file must be removed");
  assert.equal(r.keyDirExists, false, "/etc/node must be removed");
  for (const f of ["usr-sbin-nod-limits", "usr-sbin-nod-sync", "config-node", "tmp-node-state"]) {
    assert.equal(r.exists(f), false, `${f} should be removed`);
  }
  assert.match(r.log, /^wifi reload$/m);
  assert.match(r.log, /^network reload$/m);
  assert.match(r.log, /^firewall reload$/m);
  assert.match(r.log, /^sqm reload$/m);
  assert.match(r.stdout, /Nøde removed\./);
  assert.match(r.stdout, /Unpair this router in the app \(Host > your hotspot > Unpair\)/);
});

test("router uninstall: a router with no cron job or SQM still finishes cleanly", { skip }, () => {
  const r = runUninstall({ cron: null, sqm: false });
  assert.equal(r.cron, null, "no crontab is created");
  assert.doesNotMatch(r.log, /^sqm reload$/m, "SQM is not reloaded when it isn't there");
  assert.doesNotMatch(r.log, /^cron restart$/m);
  assert.equal(r.keyFileExists, false);
  assert.match(r.stdout, /Nøde removed\./);
});
