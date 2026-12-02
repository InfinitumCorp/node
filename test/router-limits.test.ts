import { after, test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync, chmodSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Runs firmware/openwrt/nod-limits.sh as a real POSIX shell would on a router, with stand-ins for the
// OpenWrt commands it calls: uci (settings in a file), date (a chosen hour), logger (a file), wifi (no-op).
// The script's /sys counters and thermal zones don't exist here, so the traffic and heat checks see
// nothing; those paths are covered by the router e2e (firmware/openwrt/test/e2e.sh) instead.

const script = new URL("../firmware/openwrt/nod-limits.sh", import.meta.url).pathname;
const hasSh = (() => { try { execFileSync("sh", ["-c", "true"]); return true; } catch { return false; } })();
const skip = process.platform === "win32" || !hasSh;

const UCI_STUB = `#!/bin/sh
# Stand-in for OpenWrt uci: values live in $UCI_DB as key=value lines.
q=0
[ "$1" = -q ] && { q=1; shift; }
db="$UCI_DB"; touch "$db"
case "$1" in
  get) if grep -q "^$2=" "$db"; then grep "^$2=" "$db" | tail -n 1 | cut -d= -f2-; else exit 1; fi ;;
  set) key="\${2%%=*}"; val="\${2#*=}"
       grep -v "^$key=" "$db" > "$db.tmp" || true
       printf '%s=%s\\n' "$key" "$val" >> "$db.tmp"; mv "$db.tmp" "$db" ;;
  show) grep "^$2\\\\." "$db" || true ;;
  *) ;;
esac
`;

const DATE_STUB = `#!/bin/sh
case "$1" in
  +%H) printf '%02d\\n' "$FAKE_HOUR" ;;
  +%Y-%m-%d) echo 2026-12-03 ;;
  *) exit 1 ;;
esac
`;

const LOGGER_STUB = `#!/bin/sh\necho "$*" >> "$LOG_FILE"\n`;
const WIFI_STUB = `#!/bin/sh\nexit 0\n`;

type Run = { state: string[]; uci: Record<string, string>; log: string };

function runLimits(settings: Record<string, string>, hour: number, startDisabled = "0"): Run {
  const root = mkdtempSync(join(tmpdir(), "nod-limits-test-"));
  const stubs = join(root, "stubs"); mkdirSync(stubs);
  for (const [name, body] of Object.entries({ uci: UCI_STUB, date: DATE_STUB, logger: LOGGER_STUB, wifi: WIFI_STUB })) {
    writeFileSync(join(stubs, name), body); chmodSync(join(stubs, name), 0o755);
  }
  const db = join(root, "uci.db"), log = join(root, "log");
  writeFileSync(db, [
    "wireless.node_ap_radio0=wifi-iface",
    `wireless.node_ap_radio0.disabled=${startDisabled}`,
    ...Object.entries(settings).map(([k, v]) => `${k}=${v}`),
  ].join("\n") + "\n");
  try {
    execFileSync("sh", [script], {
      env: { ...process.env, PATH: `${stubs}:${process.env.PATH}`, UCI_DB: db, FAKE_HOUR: String(hour), LOG_FILE: log },
      encoding: "utf8",
    });
    const uci = Object.fromEntries(readFileSync(db, "utf8").split("\n").filter(Boolean).map((l) => {
      const i = l.indexOf("="); return [l.slice(0, i), l.slice(i + 1)];
    }));
    const state = readFileSync("/tmp/node-state", "utf8").split("\n");
    const logText = (() => { try { return readFileSync(log, "utf8"); } catch { return ""; } })();
    return { state, uci, log: logText };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

// The state and usage files are fixed paths in the script; start each run from a clean slate.
const clearState = () => { for (const f of ["/tmp/node-state", "/tmp/node-usage"]) rmSync(f, { force: true }); };
after(clearState);

const base = { "node.settings.active": "1", "node.settings.hours": "", "node.settings.daily_mb": "500" };

test("router limits: stopping by the host wins over everything else", { skip }, () => {
  clearState();
  const r = runLimits({ ...base, "node.settings.active": "0" }, 9, "0");
  assert.equal(r.state[0], "stopped by host");
  assert.equal(r.uci["wireless.node_ap_radio0.disabled"], "1");
  assert.match(r.log, /guest AP off: stopped by host/);
});

test("router limits: shares when on, with no hours set and under the daily limit", { skip }, () => {
  clearState();
  const r = runLimits(base, 14, "1");
  assert.equal(r.state[0], "sharing");
  assert.equal(r.state[2], "0", "guest MB today");
  assert.equal(r.uci["wireless.node_ap_radio0.disabled"], "0");
  assert.match(r.log, /guest AP on/);
});

test("router limits: off outside the listed sharing hours", { skip }, () => {
  clearState();
  const r = runLimits({ ...base, "node.settings.hours": "8 9 10" }, 3, "0");
  assert.equal(r.state[0], "outside sharing hours");
  assert.equal(r.uci["wireless.node_ap_radio0.disabled"], "1");
});

test("router limits: on inside the listed sharing hours", { skip }, () => {
  clearState();
  const r = runLimits({ ...base, "node.settings.hours": "8 9 10" }, 9, "1");
  assert.equal(r.state[0], "sharing");
  assert.equal(r.uci["wireless.node_ap_radio0.disabled"], "0");
});

test("router limits: an hour is matched whole, so 1 doesn't match 10 or 11", { skip }, () => {
  clearState();
  const r = runLimits({ ...base, "node.settings.hours": "10 11" }, 1, "0");
  assert.equal(r.state[0], "outside sharing hours");
});

test("router limits: a daily limit of zero is reached straight away", { skip }, () => {
  clearState();
  const r = runLimits({ ...base, "node.settings.daily_mb": "0" }, 12, "0");
  assert.equal(r.state[0], "daily limit reached");
  assert.equal(r.uci["wireless.node_ap_radio0.disabled"], "1");
});

test("router limits: a hand-edited daily limit that isn't a number falls back to 2048 and is logged", { skip }, () => {
  clearState();
  const r = runLimits({ ...base, "node.settings.daily_mb": "lots" }, 12, "1");
  assert.equal(r.state[0], "sharing");
  assert.match(r.log, /daily_mb 'lots' isn't a number; using 2048/);
});

test("router limits: when several reasons apply, the first one is reported", { skip }, () => {
  clearState();
  const r = runLimits({ ...base, "node.settings.hours": "8 9 10", "node.settings.daily_mb": "0" }, 3, "0");
  assert.equal(r.state[0], "outside sharing hours");
});
