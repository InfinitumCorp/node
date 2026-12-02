import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync, chmodSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Runs firmware/openwrt/nod-status.sh as a POSIX shell would on a router, with stand-ins for uci (settings
// in a file), curl (answers the app's /healthz with a chosen result), logread (a fixed log), and date
// (a fixed time). The script hard-codes /tmp/node-state, /tmp/node-synced and /etc/crontabs/root, so each
// run uses a copy with those paths pointed at temp files (the shipped script is not changed). That keeps
// this test off the fixed /tmp files that the sync and limits tests also use.
// The promise under test: the output is safe to send to support, so it never shows the router key.

const script = new URL("../firmware/openwrt/nod-status.sh", import.meta.url).pathname;
const hasSh = (() => { try { execFileSync("sh", ["-c", "true"]); return true; } catch { return false; } })();
const skip = process.platform === "win32" || !hasSh;

const UCI_STUB = String.raw`#!/bin/sh
# Stand-in for OpenWrt uci: values live in $UCI_DB as key=value lines.
[ "$1" = -q ] && shift
db="$UCI_DB"; touch "$db"
case "$1" in
  get) if grep -q "^$2=" "$db"; then grep "^$2=" "$db" | tail -n 1 | cut -d= -f2-; else exit 1; fi ;;
  show) grep "^$2\\." "$db" || true ;;
  *) ;;
esac
`;

const CURL_STUB = `#!/bin/sh\nexit "$CURL_OK"\n`;
const LOGREAD_STUB = `#!/bin/sh\necho "node: sync ok"\n`;
const DATE_STUB = `#!/bin/sh\necho "2026-12-03 02:00"\n`;

type Opts = {
  settings?: Record<string, string>;
  wifi?: Record<string, string>;   // extra wireless lines, e.g. { "wireless.node_ap_radio0.disabled": "0" }
  synced?: string;                 // contents of /tmp/node-synced (date, time, HTTP code)
  state?: string;                  // contents of /tmp/node-state
  cron?: boolean;                  // whether /etc/crontabs/root has the nod-sync line
  healthy?: boolean;               // whether the app's /healthz answers
};

function runStatus(opts: Opts): string {
  const root = mkdtempSync(join(tmpdir(), "nod-status-test-"));
  const stubs = join(root, "stubs"); mkdirSync(stubs);
  const statePath = join(root, "node-state");
  const syncPath = join(root, "node-synced");
  const cronPath = join(root, "crontab");
  if (opts.state !== undefined) writeFileSync(statePath, opts.state);
  if (opts.synced !== undefined) writeFileSync(syncPath, opts.synced);
  writeFileSync(cronPath, opts.cron === false ? "" : "*/5 * * * * /usr/sbin/nod-sync\n");
  const runnable = join(root, "nod-status.sh");
  writeFileSync(runnable, readFileSync(script, "utf8")
    .replaceAll("/tmp/node-state", statePath)
    .replaceAll("/tmp/node-synced", syncPath)
    .replaceAll("/etc/crontabs/root", cronPath));
  const write = (name: string, body: string) => { writeFileSync(join(stubs, name), body); chmodSync(join(stubs, name), 0o755); };
  write("uci", UCI_STUB);
  write("curl", CURL_STUB);
  write("logread", LOGREAD_STUB);
  write("date", DATE_STUB);

  const db = join(root, "uci.db");
  const lines = [
    "wireless.node_ap_radio0=wifi-iface",
    "wireless.node_ap_radio0.ssid=Nøde",
    "wireless.node_ap_radio0.disabled=1",
    ...Object.entries(opts.wifi ?? {}).map(([k, v]) => `${k}=${v}`),
    ...Object.entries(opts.settings ?? {}).map(([k, v]) => `${k}=${v}`),
  ];
  writeFileSync(db, lines.join("\n") + "\n");
  try {
    return execFileSync("sh", [runnable], {
      env: {
        ...process.env,
        PATH: `${stubs}:${process.env.PATH}`,
        UCI_DB: db,
        CURL_OK: opts.healthy === false ? "1" : "0",
      },
      encoding: "utf8",
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

const KEY = "nr_test_key_0123456789";
const paired = {
  "node.settings.role": "home",
  "node.settings.api": "https://node.example.test",
  "node.settings.key": KEY,
  "node.settings.active": "1",
  "node.settings.hours": "8-17",
  "node.settings.max_mbps": "12",
  "node.settings.daily_mb": "500",
};

test("router status: a paired router shows its settings and never the key", { skip }, () => {
  const out = runStatus({ settings: paired, wifi: { "wireless.node_ap_radio0.disabled": "0" } });
  assert.doesNotMatch(out, new RegExp(KEY), "the router key must never be printed");
  assert.match(out, /role:\s+home/);
  assert.match(out, /app address:\s+https:\/\/node\.example\.test/);
  assert.match(out, /paired:\s+yes/);
  assert.match(out, /sharing switch:\s+on/);
  assert.match(out, /hours:\s+8-17/);
  assert.match(out, /speed cap:\s+12 Mbit\/s/);
  assert.match(out, /data per day:\s+500 MB/);
  assert.match(out, /Schedule:\s+nod-sync every 5 minutes/);
  assert.match(out, /Guest Wi-Fi:\s+on \(1 radio\(s\), network "Nøde"\)/);
  assert.match(out, /App reachable:\s+yes/);
});

test("router status: an unpaired router with no history says so", { skip }, () => {
  const out = runStatus({ settings: { "node.settings.role": "home" }, cron: false });
  assert.match(out, /paired:\s+no \(Host > your hotspot > Pair a router\)/);
  assert.match(out, /sharing switch:\s+off/);
  assert.match(out, /hours:\s+any time/);
  assert.match(out, /speed cap:\s+ Mbit\/s/);
  assert.match(out, /auto-update:\s+yes/);
  assert.match(out, /Last check: none since the router started/);
  assert.match(out, /Schedule:\s+missing; re-run nod-setup/);
  assert.match(out, /Guest Wi-Fi:\s+off/);
});

test("router status: auto-update off is shown as no", { skip }, () => {
  const out = runStatus({ settings: { ...paired, "node.settings.autoupdate": "0" } });
  assert.match(out, /auto-update:\s+no/);
});

test("router status: the last sync is explained for each HTTP result", { skip }, () => {
  const cases: [string, RegExp][] = [
    ["200", /Last sync:\s+2026-12-03 01:00, the app answered/],
    ["401", /Last sync:\s+2026-12-03 01:00, the app refused the key/],
    ["000", /Last sync:\s+2026-12-03 01:00, couldn't reach the app/],
    ["503", /Last sync:\s+2026-12-03 01:00, the app answered HTTP 503/],
  ];
  for (const [code, want] of cases) {
    const out = runStatus({ settings: paired, synced: `2026-12-03 01:00 ${code}\n` });
    assert.match(out, want, `code ${code}`);
  }
});

test("router status: the last check shows state, hottest sensor and guest data", { skip }, () => {
  const out = runStatus({ settings: paired, state: "ok\n54.5\n123\n" });
  assert.match(out, /Last check/);
  assert.match(out, /state:\s+ok/);
  assert.match(out, /hottest sensor:\s+54\.5 °C/);
  assert.match(out, /guest data today: 123 MB/);
  assert.match(out, /at:\s+2026-12-03 02:00/);
  assert.doesNotMatch(out, /none since the router started/);
});

test("router status: a missing sensor line is left out, not printed empty", { skip }, () => {
  const out = runStatus({ settings: paired, state: "limited\n\n7\n" });
  assert.doesNotMatch(out, /hottest sensor/);
  assert.match(out, /state:\s+limited/);
});

test("router status: an unreachable app is reported with the in-Russia address", { skip }, () => {
  const out = runStatus({ settings: paired, healthy: false });
  assert.match(out, /App reachable:\s+no \(check the internet link, or in Russia use https:\/\/node-ru\.infinitumcorporation\.ai\)/);
});

test("router status: the recent log is shown and the key stays out of it", { skip }, () => {
  const out = runStatus({ settings: paired });
  assert.match(out, /Recent log\n\s+node: sync ok/);
  assert.doesNotMatch(out, new RegExp(KEY));
});
