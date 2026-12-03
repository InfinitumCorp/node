import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";

// docs/play-data-safety.md (open item 1) says the "research" and "campaign_measurement" consent switches
// have no collection code, so the Play answer is "nothing is collected under them". That is only true
// while nothing reads those purposes to collect data. These checks fail if a collection path appears
// without the doc and the store answer being reviewed first. The consent switches themselves stay.
const ROOT = new URL("../", import.meta.url);
const PURPOSES = ["research", "campaign_measurement"];
const DOC = readFileSync(new URL("docs/play-data-safety.md", ROOT), "utf8");

// Where each purpose id may appear, and why:
//   src/consent.ts         the purpose definitions and defaults (the switches, not collection)
//   web/i18n.js            the Russian label for the switch title
//   web/privacy/index.html the public policy's statement that no collection is in place yet
const ALLOWED = new Set(["src/consent.ts", "web/i18n.js", "web/privacy/index.html"]);

function listFiles(dir: string, exts: string[]): string[] {
  const out: string[] = [];
  for (const name of readdirSync(new URL(dir, ROOT), { withFileTypes: true })) {
    if (name.isDirectory()) {
      if (name.name === "node_modules") continue;
      out.push(...listFiles(`${dir}${name.name}/`, exts));
    } else if (exts.some((e) => name.name.endsWith(e))) {
      out.push(`${dir}${name.name}`);
    }
  }
  return out;
}

test("the research and campaign_measurement purposes appear only where the doc says they may", () => {
  const files = [...listFiles("src/", [".ts"]), ...listFiles("web/", [".js", ".html"]), ...listFiles("mirror/", [".mjs", ".ts", ".js"])];
  const offenders: string[] = [];
  for (const f of files) {
    if (ALLOWED.has(f)) continue;
    const text = readFileSync(new URL(f, ROOT), "utf8");
    // Match the purpose id as a quoted string or a bare identifier, e.g. "research", 'campaign_measurement', purpose: research
    for (const p of PURPOSES) {
      if (new RegExp(`(["'\`]${p}["'\`])|(\\b${p}\\b\\s*:)|(\\.${p}\\b)`).test(text)) offenders.push(`${f} mentions "${p}"`);
    }
  }
  assert.deepEqual(offenders, [], `collection for these purposes needs the play-data-safety doc updated first:\n${offenders.join("\n")}`);
});

test("the doc still says nothing is collected under either purpose", () => {
  for (const p of PURPOSES) {
    const row = DOC.split("\n").find((l) => l.includes(`\`${p}\``));
    assert.ok(row, `doc has no row for ${p}`);
    assert.match(row!, /no collection code exists yet/, `doc row for ${p} no longer says there is no collection code`);
  }
});
