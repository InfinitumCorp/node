import { after, test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync, chmodSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Runs firmware/openwrt/nod-sync.sh as a POSIX shell would on a router, with stand-ins for the OpenWrt
// and network commands it calls: uci (settings in a file), jsonfilter (a small Node JSON reader), curl
// (serves a chosen config body or status code, and records each call), logger (a file), wifi (no-op),
// and the nod-limits helper (a stub; the real one has its own test in router-limits.test.ts).
// The SQM edits are covered too: the script hard-codes /etc/config/sqm, so each run uses a copy of it
// with that path pointed at a temp file (the shipped script is not changed). The status POST body is
// covered the same way: /tmp/node-state is pointed at a temp file in each run.

const script = new URL("../firmware/openwrt/nod-sync.sh", import.meta.url).pathname;
const hasSh = (() => { try { execFileSync("sh", ["-c", "true"]); return true; } catch { return false; } })();
const skip = process.platform === "win32" || !hasSh;

const UCI_STUB = `#!/bin/sh
# Stand-in for OpenWrt uci: values live in $UCI_DB as key=value lines.
[ "$1" = -q ] && shift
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

const LOGGER_STUB = `#!/bin/sh\necho "$*" >> "$LOG_FILE"\n`;
const WIFI_STUB = `#!/bin/sh\necho reloaded >> "$LOG_FILE"\nexit 0\n`;
const LIMITS_STUB = `#!/bin/sh\necho "limits ran" >> "$LOG_FILE"\nexit 0\n`;

// Serves CFG_FILE as the body of GET /api/router/config and prints CFG_CODE as its HTTP status.
// Every call is appended to CURL_LOG so a test can check what was sent (and that the key was not in argv).
const CURL_STUB = `#!/bin/sh
echo "$*" >> "$CURL_LOG"
out=""; prev=""
for a in "$@"; do
  if [ "$prev" = "-o" ]; then out="$a"; fi
  prev="$a"
done
case "$*" in
  *"/api/router/config"*)
    if [ -n "$out" ] && [ -f "$CFG_FILE" ]; then cat "$CFG_FILE" > "$out"; fi
    printf '%s' "$CFG_CODE" ;;
esac
exit 0
`;

// jsonfilter -e '@.a.b' (and '@.a.list[*]' for every item) on stdin.
const JSONFILTER_HELPER = `const fs = require("fs");
let v; try { v = JSON.parse(fs.readFileSync(0, "utf8")); } catch { process.exit(1); }
const expr = process.argv[2] || "";
let cur = v; let all = false;
for (const p of expr.replace(/^@\\.?/, "").split(".").filter(Boolean)) {
  const m = p.match(/^(\\w+)\\[\\*\\]$/);
  cur = cur == null ? undefined : cur[m ? m[1] : p];
  if (m) all = true;
}
if (cur === undefined || cur === null) process.exit(1);
if (all) {
  if (!Array.isArray(cur)) process.exit(1);
  process.stdout.write(cur.map(String).join("\\n") + "\\n");
} else {
  process.stdout.write((typeof cur === "object" ? JSON.stringify(cur) : String(cur)) + "\\n");
}
`;

type Run = { uci: Record<string, string>; log: string; curl: string };

function runSync(opts: {
  settings: Record<string, string>;
  config?: unknown;          // JSON served by the stubbed API; omit for no body
  code: string;              // HTTP status the stubbed API returns ("" = unreachable)
  sqmFile?: boolean;         // whether the router has an SQM config file (/etc/config/sqm)
  state?: string;            // contents of nod-limits' /tmp/node-state; omit for no file
}): Run {
  const root = mkdtempSync(join(tmpdir(), "nod-sync-test-"));
  const stubs = join(root, "stubs"); mkdirSync(stubs);
  const sqmPath = join(root, "sqm");
  if (opts.sqmFile) writeFileSync(sqmPath, "");
  const statePath = join(root, "node-state");
  if (opts.state !== undefined) writeFileSync(statePath, opts.state);
  const runnable = join(root, "nod-sync.sh");
  const sqmInit = join(root, "sqm-init-stub"); // stands in for /etc/init.d/sqm; logs "sqm reloaded"
  writeFileSync(runnable, readFileSync(script, "utf8").replaceAll("/etc/config/sqm", sqmPath).replaceAll("/etc/init.d/sqm", sqmInit).replaceAll("/tmp/node-state", statePath));
  writeFileSync(sqmInit, `#!/bin/sh\necho "sqm reloaded" >> "$LOG_FILE"\nexit 0\n`);
  chmodSync(sqmInit, 0o755);
  const write = (name: string, body: string) => { writeFileSync(join(stubs, name), body); chmodSync(join(stubs, name), 0o755); };
  const helper = join(root, "jsonfilter.cjs");
  writeFileSync(helper, JSONFILTER_HELPER);
  write("uci", UCI_STUB);
  write("logger", LOGGER_STUB);
  write("wifi", WIFI_STUB);
  write("curl", CURL_STUB);
  write("jsonfilter", `#!/bin/sh\nexec "${process.execPath}" "${helper}" "$2"\n`);
  write("nod-limits", LIMITS_STUB);

  const db = join(root, "uci.db"), log = join(root, "log"), curlLog = join(root, "curl.log"), cfg = join(root, "cfg.json");
  if (opts.config !== undefined) writeFileSync(cfg, JSON.stringify(opts.config));
  writeFileSync(db, [
    "wireless.node_ap_radio0=wifi-iface",
    "wireless.node_ap_radio0.ssid=Nøde",
    ...Object.entries(opts.settings).map(([k, v]) => `${k}=${v}`),
  ].join("\n") + "\n");
  try {
    execFileSync("sh", [runnable], {
      env: {
        ...process.env,
        PATH: `${stubs}:${process.env.PATH}`,
        UCI_DB: db, LOG_FILE: log, CURL_LOG: curlLog, CFG_FILE: cfg, CFG_CODE: opts.code,
        NOD_LIMITS: join(stubs, "nod-limits"),
        NOD_UPDATE: join(stubs, "no-such-update"), // not executable, so the daily update step is skipped
      },
      encoding: "utf8",
    });
    const uci = Object.fromEntries(readFileSync(db, "utf8").split("\n").filter(Boolean).map((l) => {
      const i = l.indexOf("="); return [l.slice(0, i), l.slice(i + 1)];
    }));
    const read = (p: string) => (existsSync(p) ? readFileSync(p, "utf8") : "");
    return { uci, log: read(log), curl: read(curlLog) };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

// nod-sync writes /tmp/node-synced on every run (fixed path); remove it so the tests leave nothing behind.
after(() => rmSync("/tmp/node-synced", { force: true }));

const KEY = "nr_test_key_0123456789";
const paired = { "node.settings.key": KEY, "node.settings.active": "0", "node.settings.daily_mb": "2048", "node.settings.max_mbps": "10", "node.settings.hours": "" };
const config = (over: Record<string, unknown> = {}, limits: Record<string, unknown> = {}) => ({
  hotspot: "h1", name: "Cafe", ssid: "Nøde Cafe", active: true, pausedUntil: null,
  limits: { maxMbps: 20, dailyMb: 500, hours: [8, 9, 10], maxTempC: 42, ...limits },
  ...over,
});

test("router sync: with no key, only runs the limits and never calls the API", { skip }, () => {
  const r = runSync({ settings: { "node.settings.active": "1" }, code: "200" });
  assert.match(r.log, /limits ran/);
  assert.equal(r.curl, "", "no request should be made without a key");
  assert.equal(r.uci["node.settings.active"], "1", "settings are left alone");
});

test("router sync: applies the app's switch, caps, hours and name", { skip }, () => {
  const r = runSync({ settings: paired, config: config(), code: "200" });
  assert.equal(r.uci["node.settings.active"], "1");
  assert.equal(r.uci["node.settings.max_mbps"], "20");
  assert.equal(r.uci["node.settings.daily_mb"], "500");
  assert.equal(r.uci["node.settings.hours"], "8 9 10");
  assert.equal(r.uci["wireless.node_ap_radio0.ssid"], "Nøde Cafe");
  assert.match(r.log, /guest network name now Nøde Cafe/);
  assert.match(r.log, /limits ran/, "the limits run after the settings are applied");
});

test("router sync: the key goes in a header file, never on the command line", { skip }, () => {
  const r = runSync({ settings: paired, config: config(), code: "200" });
  assert.match(r.curl, /api\/router\/config/);
  assert.match(r.curl, /-H @\//, "the auth header is read from a file");
  assert.ok(!r.curl.includes(KEY), "the key must not appear in curl's arguments");
});

test("router sync: a refused key (401) stops sharing", { skip }, () => {
  const r = runSync({ settings: { ...paired, "node.settings.active": "1" }, code: "401" });
  assert.equal(r.uci["node.settings.active"], "0");
  assert.match(r.log, /no longer knows this router's key/);
});

test("router sync: an unreachable server keeps the last settings", { skip }, () => {
  const before = { ...paired, "node.settings.active": "1" };
  const r = runSync({ settings: before, config: config(), code: "" });
  assert.equal(r.uci["node.settings.active"], "1");
  assert.equal(r.uci["node.settings.max_mbps"], "10");
  assert.equal(r.uci["node.settings.daily_mb"], "2048");
  assert.match(r.log, /unreachable \(HTTP none\); keeping last settings/);
});

test("router sync: values that aren't numbers or hours are ignored, not written", { skip }, () => {
  const r = runSync({
    settings: paired,
    config: config({}, { dailyMb: "lots", hours: [8, 25] }),
    code: "200",
  });
  assert.equal(r.uci["node.settings.daily_mb"], "2048", "non-numeric daily limit is not written");
  assert.equal(r.uci["node.settings.hours"], "", "an out-of-range hour refuses the whole list");
});

test("router sync: a guest network name over 32 bytes is refused and the current one kept", { skip }, () => {
  const r = runSync({ settings: paired, config: config({ ssid: "x".repeat(33) }), code: "200" });
  assert.equal(r.uci["wireless.node_ap_radio0.ssid"], "Nøde");
  assert.match(r.log, /guest network name refused/);
});

test("router sync: a name counts bytes, so 16 Cyrillic letters (32 bytes) fit", { skip }, () => {
  const name = "я".repeat(16); // 2 bytes each in UTF-8
  const r = runSync({ settings: paired, config: config({ ssid: name }), code: "200" });
  assert.equal(r.uci["wireless.node_ap_radio0.ssid"], name);
});

test("router sync: 17 Cyrillic letters (34 bytes) is refused, though it is only 17 characters", { skip }, () => {
  const r = runSync({ settings: paired, config: config({ ssid: "я".repeat(17) }), code: "200" });
  assert.equal(r.uci["wireless.node_ap_radio0.ssid"], "Nøde");
  assert.match(r.log, /guest network name refused/);
});

test("router sync: a name with a control character is refused", { skip }, () => {
  const r = runSync({ settings: paired, config: config({ ssid: "bad\u0007name" }), code: "200" });
  assert.equal(r.uci["wireless.node_ap_radio0.ssid"], "Nøde");
  assert.match(r.log, /guest network name refused/);
});

test("router sync: old routers get the guest DNS and private-network fixes on their next sync", { skip }, () => {
  const r = runSync({
    settings: {
      ...paired,
      "firewall.node_guest_nolan": "rule",
      "firewall.node_guest_nolan.proto": "udp",
      "firewall.node_guest_dns": "rule",
      "firewall.node_guest_dns.proto": "udp",
    },
    config: config(),
    code: "200",
  });
  assert.equal(r.uci["firewall.node_guest_nolan.proto"], "all");
  assert.equal(r.uci["firewall.node_guest_dns.proto"], "tcp udp");
  assert.match(r.log, /kept off private networks for every protocol/);
  assert.match(r.log, /DNS now works over TCP too/);
});

test("router sync: a new speed cap is written to the guest SQM queue, which gets fair sharing", { skip }, () => {
  const r = runSync({
    settings: { ...paired, "sqm.node_guest": "queue" },
    config: config(),
    code: "200",
    sqmFile: true,
  });
  assert.equal(r.uci["sqm.node_guest.download"], "20000", "download cap in kbit/s");
  assert.equal(r.uci["sqm.node_guest.upload"], "20000", "upload cap in kbit/s");
  assert.equal(r.uci["sqm.node_guest.qdisc_advanced"], "1");
  assert.equal(r.uci["sqm.node_guest.qdisc_really_really_advanced"], "1");
  assert.equal(r.uci["sqm.node_guest.eqdisc_opts"], "dual-dsthost");
  assert.equal(r.uci["sqm.node_guest.iqdisc_opts"], "dual-srchost");
  assert.match(r.log, /guest speed cap now 20 Mbit\/s/);
  assert.match(r.log, /guests now share the speed cap fairly/);
  assert.match(r.log, /sqm reloaded/, "the SQM service is reloaded so the new queue takes effect");
});

test("router sync: an unchanged cap is not rewritten or reloaded in the SQM queue", { skip }, () => {
  const r = runSync({
    settings: { ...paired, "node.settings.max_mbps": "20", "sqm.node_guest": "queue", "sqm.node_guest.download": "5000", "sqm.node_guest.eqdisc_opts": "dual-dsthost" },
    config: config(),
    code: "200",
    sqmFile: true,
  });
  assert.equal(r.uci["sqm.node_guest.download"], "5000", "the cap is only written when it changes");
  assert.doesNotMatch(r.log, /speed cap now/);
  assert.doesNotMatch(r.log, /sqm reloaded/, "no reload when nothing in the queue changed");
});

test("router sync: the SQM service is reloaded once when only fair sharing is added", { skip }, () => {
  const r = runSync({
    settings: { ...paired, "node.settings.max_mbps": "20", "sqm.node_guest": "queue", "sqm.node_guest.download": "20000", "sqm.node_guest.upload": "20000" },
    config: config(),
    code: "200",
    sqmFile: true,
  });
  assert.equal(r.uci["sqm.node_guest.eqdisc_opts"], "dual-dsthost");
  assert.equal(r.log.split("\n").filter((l) => l === "sqm reloaded").length, 1, "one reload for the fair-sharing edit");
});

test("router sync: fair-sharing options already set by hand are kept", { skip }, () => {
  const r = runSync({
    settings: { ...paired, "sqm.node_guest": "queue", "sqm.node_guest.eqdisc_opts": "triple-isolate" },
    config: config(),
    code: "200",
    sqmFile: true,
  });
  assert.equal(r.uci["sqm.node_guest.eqdisc_opts"], "triple-isolate");
  assert.equal(r.uci["sqm.node_guest.qdisc_advanced"], undefined, "the fair-sharing block is skipped when options exist");
  assert.match(r.log, /guest speed cap now 20 Mbit\/s/, "the cap itself still changes");
});

test("router sync: without an SQM config file the queue is not touched", { skip }, () => {
  const r = runSync({
    settings: { ...paired, "sqm.node_guest": "queue", "sqm.node_guest.download": "10000" },
    config: config(),
    code: "200",
    sqmFile: false,
  });
  assert.equal(r.uci["sqm.node_guest.download"], "10000");
  assert.equal(r.uci["sqm.node_guest.eqdisc_opts"], undefined);
  assert.doesNotMatch(r.log, /speed cap now/);
});

test("router sync: reports the state, hottest zone and guest MB to the app", { skip }, () => {
  const r = runSync({ settings: paired, config: config(), code: "200", state: "sharing\n41\n120\n" });
  const posts = r.curl.split("\n").filter((l) => l.includes("/api/router/status"));
  assert.equal(posts.length, 1, "one status POST per run");
  assert.match(posts[0], /-d \{"state":"sharing","tempC":41,"usedMb":120\}/);
  assert.match(posts[0], /-H @\//, "the auth header is read from a file");
  assert.ok(!r.curl.includes(KEY), "the key must not appear in curl's arguments");
});

test("router sync: a non-numeric temperature or usage is left out of the report", { skip }, () => {
  const r = runSync({ settings: paired, config: config(), code: "200", state: "paused\nhot\n\n" });
  const post = r.curl.split("\n").find((l) => l.includes("/api/router/status")) ?? "";
  assert.match(post, /-d \{"state":"paused"\}/);
});

test("router sync: quotes in the reported state are stripped so the JSON stays valid", { skip }, () => {
  const r = runSync({ settings: paired, config: config(), code: "200", state: 'bad"name\\x\n39\n7\n' });
  const post = r.curl.split("\n").find((l) => l.includes("/api/router/status")) ?? "";
  assert.match(post, /-d \{"state":"badnamex","tempC":39,"usedMb":7\}/);
});

test("router sync: no status is reported when the app refused the key", { skip }, () => {
  const r = runSync({ settings: paired, config: config(), code: "401", state: "sharing\n41\n120\n" });
  assert.doesNotMatch(r.curl, /\/api\/router\/status/);
});

test("router sync: no status is reported when nod-limits left no state file", { skip }, () => {
  const r = runSync({ settings: paired, config: config(), code: "200" });
  assert.doesNotMatch(r.curl, /\/api\/router\/status/);
});
