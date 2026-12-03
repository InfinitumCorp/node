import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

// The Amplitude Browser SDK is vendored as a minified bundle. Its init options are the object literal
// `Hv` that `initInfinitumAmplitude` passes to `init`. The brief and docs/play-data-safety.md promise
// page views and sessions only, so this test reads that literal and pins it.
const vendor = readFileSync(new URL("../web/amplitude.vendor.js", import.meta.url), "utf8");
const boot = readFileSync(new URL("../web/amplitude-boot.js", import.meta.url), "utf8");

function initOptions(): Record<string, any> {
  const m = /var Hv=(\{[^;]*\});/.exec(vendor);
  assert.ok(m, "the vendored bundle no longer declares the init options literal `Hv`");
  // The literal is plain data (objects, true/false as !0/!1, strings), so it is evaluated on its own.
  return new Function(`return ${m[1]!.replace(/!0/g, "true").replace(/!1/g, "false")}`)();
}

test("the Amplitude init options track page views and sessions only", () => {
  const o = initOptions();
  const on = Object.entries(o.autocapture as Record<string, boolean>).filter(([, v]) => v).map(([k]) => k);
  assert.deepEqual(on.sort(), ["pageViews", "sessions"], "only pageViews and sessions may be on in autocapture");
});

test("the Amplitude init options send no IP address and fetch no remote config", () => {
  const o = initOptions();
  assert.equal(o.trackingOptions.ipAddress, false);
  assert.equal(o.fetchRemoteConfig, false);
  assert.equal(o.remoteConfig.fetchRemoteConfig, false);
  assert.equal(o.enableDiagnostics, false);
  assert.equal(o.serverZone, "US");
});

test("the boot script passes the public key through the wrapper that uses those options", () => {
  assert.match(vendor, /window\.initInfinitumAmplitude=Yc/);
  assert.match(vendor, /Xc\(e,Hv\)/, "the wrapper must call init with the Hv options");
  assert.match(boot, /initInfinitumAmplitude\('[0-9a-f]{32}'\)/, "boot must call the wrapper with one 32-hex key");
});
