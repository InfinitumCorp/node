import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";

// The router's sync with the app (firmware/openwrt/nod-sync.sh), run with stand-in uci, curl and jsonfilter.
const script = fileURLToPath(new URL("../firmware/openwrt/nod-sync.sh", import.meta.url));
const status = fileURLToPath(new URL("../firmware/openwrt/nod-status.sh", import.meta.url));
const skip = process.platform === "win32" && "needs a POSIX shell";

// Settings live in a JSON file; only the calls nod-sync and nod-status make are answered.
const UCI = `
const fs = require("node:fs");
const file = process.env.STUB_UCI;
const db = JSON.parse(fs.readFileSync(file, "utf8"));
const [cmd, arg] = process.argv.slice(2).filter((a) => a !== "-q");
if (cmd === "get") { if (db[arg] === undefined) process.exit(1); console.log(db[arg]); }
if (cmd === "set") {
  const at = arg.indexOf("="), key = arg.slice(0, at), value = arg.slice(at + 1);
  if (value === "") delete db[key]; else db[key] = value;
  fs.writeFileSync(file, JSON.stringify(db));
}
`;
const JSONFILTER = `
const fs = require("node:fs");
let v;
try { v = JSON.parse(fs.readFileSync(0, "utf8")); } catch { process.exit(1); }
const path = process.argv[3].slice(2).replace("[*]", "");
for (const k of path.split(".")) v = v?.[k];
if (v === undefined || v === null) process.exit(1);
for (const x of [v].flat()) console.log(String(x));
`;
// The config request writes STUB_BODY to the -o file and prints STUB_CODE; status posts just succeed.
const CURL = `
out=""
while [ $# -gt 0 ]; do [ "$1" = -o ] && { out="$2"; shift; }; shift; done
[ -n "$out" ] && [ "$out" != /dev/null ] || exit 0
cp "$STUB_BODY" "$out"
printf '%s' "$STUB_CODE"
`;

function router(t: TestContext, settings: Record<string, string>) {
  const dir = mkdtempSync(join(tmpdir(), "nod-sync-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const bin = join(dir, "bin"), uciFile = join(dir, "uci.json"), body = join(dir, "body");
  mkdirSync(bin);
  writeFileSync(join(dir, "uci.cjs"), UCI);
  writeFileSync(join(dir, "jsonfilter.cjs"), JSONFILTER);
  const stubs = {
    uci: `exec "${process.execPath}" "${join(dir, "uci.cjs")}" "$@"`,
    jsonfilter: `exec "${process.execPath}" "${join(dir, "jsonfilter.cjs")}" "$@"`,
    curl: CURL,
    logger: "exit 0",
    wifi: "exit 0",
    logread: "exit 0",
  };
  for (const [name, text] of Object.entries(stubs)) {
    writeFileSync(join(bin, name), `#!/bin/sh\n${text}\n`);
    chmodSync(join(bin, name), 0o755);
  }
  writeFileSync(uciFile, JSON.stringify({ "node.settings.key": "nr_testkeytestkeytestkey00", ...settings }));
  const env = (code: number) => ({
    ...process.env, PATH: `${bin}:${process.env.PATH}`, NOD_TMP: dir, NOD_LIMITS: "true", NOD_UPDATE: join(dir, "none"),
    STUB_UCI: uciFile, STUB_BODY: body, STUB_CODE: String(code),
  });
  return {
    /** One cron run against an app that answers `code` with `answer`; returns the router's settings after it. */
    sync(code: number, answer: string): Record<string, string> {
      writeFileSync(body, answer);
      execFileSync("sh", [script], { env: env(code) });
      return JSON.parse(readFileSync(uciFile, "utf8"));
    },
    status: () => execFileSync("sh", [status], { env: env(200), encoding: "utf8" }),
  };
}

const HOST = { "node.settings.active": "1", "node.settings.daily_mb": "500", "node.settings.hours": "9 10 11" };
const config = (limits: object, active = true) => JSON.stringify({ hotspot: "hs_test", ssid: "Nøde", active, limits });

test("the router follows the app's settings", { skip }, (t) => {
  const r = router(t, HOST);
  const after = r.sync(200, config({ maxMbps: 25, dailyMb: 900, hours: [] }, false));
  assert.equal(after["node.settings.active"], "0");
  assert.equal(after["node.settings.daily_mb"], "900");
  assert.equal(after["node.settings.hours"], undefined); // any time
  assert.match(r.status(), /Last sync: .*the app answered$/m);
});

test("a 200 that isn't the hotspot's settings changes nothing", { skip }, (t) => {
  const r = router(t, HOST);
  const answers = [
    "<html><body>Pay your internet bill to continue</body></html>", // an ISP's login or payment page
    "{}",
    '{"active":true}',
    config({ maxMbps: 25, dailyMb: 900, hours: [] }).slice(0, 40), // cut off mid-answer
    "",
  ];
  for (const answer of answers) {
    const after = r.sync(200, answer);
    for (const [k, v] of Object.entries(HOST)) assert.equal(after[k], v, `${k} after ${JSON.stringify(answer)}`);
  }
  r.sync(200, answers[0]!);
  assert.doesNotMatch(r.status(), /the app answered$/m);
  assert.match(r.status(), /Last sync: .*not this hotspot's settings/);
});
