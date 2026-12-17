import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { appendFileSync, chmodSync, cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";

// Router setup (firmware/openwrt/nod-setup.sh), run with a stand-in uci and with /etc and /usr/sbin in a temp folder.
const firmware = fileURLToPath(new URL("../firmware/openwrt/", import.meta.url));
const skip = process.platform !== "linux" && "needs a POSIX shell with GNU or busybox sed";

// Settings are key=value lines; only the uci calls nod-setup makes are answered.
const UCI = `
[ "$1" = -q ] && shift
cmd="$1"; arg="\${2:-}"
K="\${arg%%=*}" V="\${arg#*=}"
export K V
under='index($0, ENVIRON["K"] "=") == 1 || index($0, ENVIRON["K"] ".") == 1'
save() { awk "$1" "$STUB_UCI" > "$STUB_UCI.new" && mv "$STUB_UCI.new" "$STUB_UCI"; }
case "$cmd" in
  get) awk 'index($0, ENVIRON["K"] "=") == 1 { print substr($0, length(ENVIRON["K"]) + 2); found = 1 } END { exit !found }' "$STUB_UCI" ;;
  show) awk "$under" "$STUB_UCI" ;;
  delete) save "!($under)" ;;
  set|add_list)
    save 'index($0, ENVIRON["K"] "=") != 1'
    [ -z "$V" ] || printf '%s=%s\\n' "$K" "$V" >> "$STUB_UCI" ;;
esac
`;

function router(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "nod-setup-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const bin = join(dir, "bin"), etc = join(dir, "etc"), uciFile = join(dir, "uci.db"), src = join(dir, "src");
  for (const d of [bin, join(etc, "config"), join(etc, "crontabs"), join(etc, "init.d"), join(dir, "sbin"), src]) mkdirSync(d, { recursive: true });
  cpSync(firmware, src, { recursive: true });
  const setup = join(src, "nod-setup.sh");
  writeFileSync(setup, readFileSync(setup, "utf8").replaceAll("/etc/", `${etc}/`).replaceAll("/usr/sbin/", `${dir}/sbin/`));
  const stubs = { [join(bin, "uci")]: UCI } as Record<string, string>;
  for (const service of ["cron", "network", "firewall"]) stubs[join(etc, "init.d", service)] = "exit 0";
  for (const [file, text] of Object.entries(stubs)) {
    writeFileSync(file, `#!/bin/sh\n${text}\n`);
    chmodSync(file, 0o755);
  }
  writeFileSync(uciFile, "wireless.radio0=wifi-device\n");
  const read = (): Record<string, string> => Object.fromEntries(readFileSync(uciFile, "utf8").split("\n").filter(Boolean)
    .map((line) => [line.slice(0, line.indexOf("=")), line.slice(line.indexOf("=") + 1)]));
  return {
    /** The router has sqm-scripts installed. */
    sqm() { writeFileSync(join(etc, "config", "sqm"), ""); },
    set(key: string, value: string) { appendFileSync(uciFile, `${key}=${value}\n`); },
    setup(vars: Record<string, string> = {}): Record<string, string> {
      execFileSync("sh", [setup], { env: { PATH: `${bin}:${process.env.PATH}`, STUB_UCI: uciFile, ...vars }, stdio: "pipe" });
      return read();
    },
  };
}

test("running setup again keeps the router's key, app address and auto-update switch", { skip }, (t) => {
  const r = router(t);
  const first = r.setup({ NODE_KEY: "nr_testkeytestkeytestkey00", NODE_API: "https://node-ru.infinitumcorporation.ai" });
  assert.equal(first["node.settings.autoupdate"], undefined); // on unless the owner says otherwise
  r.set("node.settings.autoupdate", "0"); // the owner turns remote script updates off
  const again = r.setup({ DAILY_MB: "900" });
  assert.equal(again["node.settings.autoupdate"], "0");
  assert.equal(again["node.settings.key"], "nr_testkeytestkeytestkey00");
  assert.equal(again["node.settings.api"], "https://node-ru.infinitumcorporation.ai");
  assert.equal(again["node.settings.daily_mb"], "900");
});

test("a speed cap written with a leading zero is read as the same number, not as octal", { skip }, (t) => {
  for (const [typed, mbps] of [["010", "10"], ["08", "8"]] as const) {
    const r = router(t);
    r.sqm();
    const after = r.setup({ MAX_MBPS: typed });
    assert.equal(after["node.settings.max_mbps"], mbps);
    assert.equal(after["sqm.node_guest.download"], `${mbps}000`);
    assert.equal(after["sqm.node_guest.upload"], `${mbps}000`);
  }
});
