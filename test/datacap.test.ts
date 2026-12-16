import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";

// The router's daily data cap (firmware/openwrt/nod-limits.sh), run with a stand-in uci and guest bridge.
const script = fileURLToPath(new URL("../firmware/openwrt/nod-limits.sh", import.meta.url));
const skip = process.platform === "win32" && "needs a POSIX shell";
const MB = 1_048_576;

function router(t: TestContext, hours = "") {
  const dir = mkdtempSync(join(tmpdir(), "nod-limits-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const net = join(dir, "br-guest"), bin = join(dir, "bin");
  mkdirSync(bin);
  const stubs = {
    uci: 'case "$*" in "-q get node.settings.active") echo 1 ;; "-q get node.settings.daily_mb") echo 100 ;; "show wireless") ;; "-q get node.settings.hours") echo "$STUB_HOURS" ;; *) exit 1 ;; esac',
    logger: "exit 0",
    wifi: "exit 0",
  };
  for (const [name, body] of Object.entries(stubs)) {
    writeFileSync(join(bin, name), `#!/bin/sh\n${body}\n`);
    chmodSync(join(bin, name), 0o755);
  }
  return {
    usageFile: join(dir, "node-usage"),
    /** The guest bridge as the kernel shows it; null = there is none (no AP is up). */
    bridge(b: { ifindex: number; mb: number } | null) {
      rmSync(net, { recursive: true, force: true });
      if (!b) return;
      mkdirSync(join(net, "statistics"), { recursive: true });
      writeFileSync(join(net, "ifindex"), `${b.ifindex}\n`);
      writeFileSync(join(net, "statistics", "rx_bytes"), `${b.mb * MB}\n`);
      writeFileSync(join(net, "statistics", "tx_bytes"), "0\n");
    },
    /** One cron run: [state, guest MB today]. */
    check(env: Record<string, string> = {}) {
      execFileSync("sh", [script], { env: { ...process.env, ...env, PATH: `${bin}:${process.env.PATH}`, STUB_HOURS: hours, NOD_NET: net, NOD_TMP: dir } });
      const [state, , used] = readFileSync(join(dir, "node-state"), "utf8").split("\n");
      return [state, Number(used)];
    },
  };
}

test("reaching the daily cap holds when the guest bridge goes away with the AP", { skip }, (t) => {
  const r = router(t);
  r.bridge({ ifindex: 7, mb: 0 });
  assert.deepEqual(r.check(), ["sharing", 0]);
  r.bridge({ ifindex: 7, mb: 120 });
  assert.deepEqual(r.check(), ["daily limit reached", 120]);
  r.bridge(null);
  assert.deepEqual(r.check(), ["daily limit reached", 120]);
  assert.deepEqual(r.check(), ["daily limit reached", 120]);
});

test("a recreated guest bridge adds to the day's figure, even once its counter has passed the old one", { skip }, (t) => {
  const r = router(t);
  r.bridge({ ifindex: 7, mb: 0 });
  r.check();
  r.bridge({ ifindex: 7, mb: 30 });
  assert.deepEqual(r.check(), ["sharing", 30]);
  r.bridge({ ifindex: 9, mb: 10 }); // counter restarted lower
  assert.deepEqual(r.check(), ["sharing", 40]);
  r.bridge({ ifindex: 11, mb: 25 }); // restarted, and already higher than the last reading
  assert.deepEqual(r.check(), ["sharing", 65]);
  r.bridge({ ifindex: 11, mb: 60 });
  assert.deepEqual(r.check(), ["daily limit reached", 100]);
});

test("a new day starts from zero, and an older script's usage file keeps counting", { skip }, (t) => {
  const r = router(t);
  writeFileSync(r.usageFile, `2000-01-01 7 0 ${500 * MB}\n`);
  r.bridge({ ifindex: 7, mb: 200 });
  assert.deepEqual(r.check(), ["sharing", 0]);
  // Before this release the file held the day and the counter's value at its start.
  const today = readFileSync(r.usageFile, "utf8").split(" ")[0];
  writeFileSync(r.usageFile, `${today} ${150 * MB}\n`);
  assert.deepEqual(r.check(), ["sharing", 50]);
  r.bridge({ ifindex: 7, mb: 210 });
  assert.deepEqual(r.check(), ["sharing", 60]);
});

/** A check run when the router's own clock reads `hour`. The zone is set, not `date`: busybox ash ignores a stand-in. */
function checkAt(r: ReturnType<typeof router>, hour: number) {
  for (;;) {
    const utc = new Date().getUTCHours(), ahead = hour - utc;
    const out = r.check({ TZ: `TST${ahead < 0 ? "+" : "-"}${Math.abs(ahead)}` });
    if (new Date().getUTCHours() === utc) return out; // again if the hour turned over meanwhile
  }
}

test("sharing hours written with a leading zero mean the same hours", { skip }, (t) => {
  for (const [hours, hour, state] of [
    ["08 09", 8, "sharing"], ["08 09", 9, "sharing"], ["8 9", 8, "sharing"], ["00", 0, "sharing"],
    ["08 09", 18, "outside sharing hours"], ["0", 10, "outside sharing hours"], ["8-20", 9, "outside sharing hours"],
  ] as const) {
    const r = router(t, hours);
    r.bridge({ ifindex: 7, mb: 0 });
    assert.equal(checkAt(r, hour)[0], state, `hours "${hours}" at ${hour}:00`);
  }
});
