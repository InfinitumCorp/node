import assert from "node:assert/strict";
import { test } from "node:test";
import { JURISDICTIONS, POLICY_VERSION, PURPOSES, currentConsent, isPurpose, jurisdiction, type LedgerEntry } from "../src/consent.ts";

const EU = jurisdiction("EU");
const CA = jurisdiction("US-CA");
const e = (purpose: LedgerEntry["purpose"], granted: boolean, at: number): LedgerEntry => ({ purpose, granted, policy: POLICY_VERSION, at });

test("purpose catalogue: unique ids, only 'service' is necessary, necessary purposes are never licensed", () => {
  const ids = PURPOSES.map((p) => p.id);
  assert.equal(new Set(ids).size, ids.length);
  assert.deepEqual(PURPOSES.filter((p) => p.necessary).map((p) => p.id), ["service"]);
  for (const p of PURPOSES) {
    if (p.necessary) assert.equal(p.licensed, false, `${p.id} is necessary and must never be sold`);
    assert.ok(p.title.trim() && p.summary.trim(), `${p.id} has a title and summary`);
  }
  assert.equal(PURPOSES.find((p) => p.id === "host_bandwidth")!.licensed, false, "hosting is not a data product");
});

test("jurisdictions: unique codes, no conditional access, defaults only for optional purposes", () => {
  const codes = JURISDICTIONS.map((j) => j.code);
  assert.equal(new Set(codes).size, codes.length);
  assert.ok(codes.includes("OTHER"));
  for (const j of JURISDICTIONS) {
    assert.equal(j.conditionalAccess, false, `${j.code}: access must never depend on an optional purpose`);
    assert.ok(Number.isInteger(j.minAge) && j.minAge >= 13 && j.minAge <= 18, `${j.code}: plausible minimum age`);
    for (const [purpose, basis] of Object.entries(j.defaults)) {
      assert.ok(isPurpose(purpose), `${j.code}: unknown purpose ${purpose}`);
      assert.ok(!PURPOSES.find((p) => p.id === purpose)!.necessary, `${j.code}: necessary purposes have no default`);
      assert.ok(basis === "opt_in" || basis === "opt_out");
    }
    // Sharing a connection uses the host's data and battery: always an explicit choice, everywhere.
    assert.equal(j.defaults.host_bandwidth, "opt_in", `${j.code}: hosting must be opt-in`);
    for (const p of ["research", "campaign_measurement"] as const) assert.equal(j.defaults[p], "opt_in", `${j.code}: ${p} must be opt-in`);
  }
  for (const code of ["EU", "GB", "RU", "OTHER"]) {
    assert.ok(Object.values(jurisdiction(code).defaults).every((b) => b === "opt_in"), `${code} is strictly opt-in`);
  }
});

test("jurisdiction() lookup is case/whitespace-insensitive and falls back to the strictest set", () => {
  assert.equal(jurisdiction("eu").code, "EU");
  assert.equal(jurisdiction(" us-ca ").code, "US-CA");
  for (const v of [null, undefined, "", "XX", "EU;DROP", "  "]) assert.equal(jurisdiction(v).code, "OTHER", String(v));
});

test("isPurpose accepts exactly the catalogue ids", () => {
  for (const p of PURPOSES) assert.equal(isPurpose(p.id), true);
  for (const v of ["SERVICE", "", null, undefined, 1, {}, "host_bandwidth "]) assert.equal(isPurpose(v), false, String(v));
});

test("currentConsent: no ledger means jurisdiction defaults; service is always necessary", () => {
  const eu = currentConsent([], EU);
  assert.deepEqual(eu.service, { granted: true, source: "necessary" });
  for (const p of PURPOSES.filter((x) => !x.necessary)) assert.deepEqual(eu[p.id], { granted: false, source: "default" }, p.id);
  const ca = currentConsent([], CA);
  assert.deepEqual(ca.network_quality, { granted: true, source: "default" });
  assert.deepEqual(ca.venue_reports, { granted: true, source: "default" });
  assert.deepEqual(ca.host_bandwidth, { granted: false, source: "default" });
  assert.deepEqual(Object.keys(eu).sort(), PURPOSES.map((p) => p.id).sort());
});

test("currentConsent: a withdrawal of 'service' cannot switch the service off", () => {
  assert.deepEqual(currentConsent([e("service", false, 5)], EU).service, { granted: true, source: "necessary" });
});

test("currentConsent: latest choice wins regardless of ledger order; opt-out defaults can be withdrawn", () => {
  const ledger = [e("research", true, 300), e("research", false, 100), e("research", false, 200)];
  assert.deepEqual(currentConsent(ledger, EU).research, { granted: true, source: "choice" });
  assert.deepEqual(currentConsent([e("network_quality", false, 1)], CA).network_quality, { granted: false, source: "choice" });
  const mixed = currentConsent([e("host_bandwidth", true, 10), e("venue_reports", true, 11), e("host_bandwidth", false, 12)], EU);
  assert.equal(mixed.host_bandwidth.granted, false);
  assert.equal(mixed.venue_reports.granted, true);
  assert.equal(mixed.research.source, "default", "other purposes are untouched");
});

test("currentConsent: same timestamp resolves to the entry appended last", () => {
  assert.equal(currentConsent([e("research", true, 50), e("research", false, 50)], EU).research.granted, false);
  assert.equal(currentConsent([e("research", false, 50), e("research", true, 50)], EU).research.granted, true);
});

test("currentConsent: damaged entries are ignored and never grant", () => {
  const bad = [
    { ...e("host_bandwidth", true, 0), at: Number.NaN },
    { ...e("host_bandwidth", true, 0), at: Number.POSITIVE_INFINITY },
    { ...e("host_bandwidth", false, 0), granted: 1 as unknown as boolean },
    { ...e("host_bandwidth", false, 0), granted: "true" as unknown as boolean },
  ];
  assert.deepEqual(currentConsent(bad, EU).host_bandwidth, { granted: false, source: "default" });
  // A real withdrawal is not overridden by a corrupt later-looking grant.
  assert.equal(currentConsent([e("host_bandwidth", false, 10), ...bad], EU).host_bandwidth.granted, false);
  // Entries for unknown purposes are ignored.
  const r = currentConsent([{ purpose: "sell_everything" as LedgerEntry["purpose"], granted: true, policy: POLICY_VERSION, at: 1 }], EU);
  assert.ok(!("sell_everything" in r));
});

test("currentConsent does not mutate the ledger it is given", () => {
  const ledger = Object.freeze([e("research", true, 2), e("research", false, 1)]);
  currentConsent(ledger, EU);
  assert.deepEqual(ledger.map((x) => x.at), [2, 1]);
});
