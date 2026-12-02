# PROGRESS

Overnight build log for branch `feat/node-build-2026-12-03`. Newest first.

## Done

- **Router sync script is tested outside the e2e** (`test/router-sync.test.ts`). `firmware/openwrt/nod-sync.sh` (the 5-minute pull from the app: key handling, 401 stops sharing, unreachable keeps last settings, number and hour checks, guest network name checks, and the firewall/DNS fixes for older routers) had no test that `npm test` runs. The new test runs the real script with `sh` and stand-ins for `uci`, `curl`, `jsonfilter`, `logger`, `wifi` and `nod-limits`. 11 cases. It checks the key goes in a header file and never in curl's arguments. Not covered: the SQM edits (they need `/etc/config/sqm`) and the status POST body (it reads the fixed `/tmp/node-state`, which `router-limits.test.ts` also uses, so it is left out to avoid a race between the two files). (`npm test`: 71 pass, 0 fail, 1 skipped; before: 60 pass.)
- **Router limits script is tested outside the e2e** (`test/router-limits.test.ts`). `firmware/openwrt/nod-limits.sh` (stop switch, sharing hours, daily cap, non-numeric cap fallback, reason priority) only ran in the Docker e2e, which `npm test` never runs. The new test runs the real script with `sh` and stand-in `uci`, `date`, `logger` and `wifi` commands, so it runs on any dev machine. 8 cases. Not covered here: the `/sys` traffic counters and thermal zones (they don't exist off-router), which stay in `firmware/openwrt/test/e2e.sh`. The test writes `/tmp/node-state` and `/tmp/node-usage` (fixed paths in the script) and removes them afterwards. (`npm test`: 60 pass, 0 fail, 1 skipped; before: 52 pass.)
- **Create a Cumulus ID button actually starts account creation** (`web/app.js`). The sign-in card called `CumulusID.signIn({ create: true })`, but the bar's exported `signIn` drops its argument, so the button behaved like plain sign-in. It now calls `CumulusID.create()`, which sends `prompt=create`. A regression test in `test/static.test.ts` checks the call site and the bar's entry points. (`npm test`: 52 pass, 0 fail, 1 skipped; baseline was 51 pass.)

## Baseline state (from README and code, as of 2026-12-03)

- API, consent ledger, privacy coarsening, Cumulus ID sign-in, OpenAPI coverage, router scripts and their SHA256 checks all have tests and pass.
- No `TODO`/`FIXME` markers in `src/`, `web/`, `test/`, `firmware/`.

## Next candidates

- Router scripts: `firmware/openwrt/test/e2e.sh` is still not run by `npm test` (needs Docker with `openwrt/rootfs:x86-64-23.05.6`; Docker is not on this Mac). It does cover `nod-limits.sh`. `router-limits.test.ts` and `router-sync.test.ts` cover the logic both scripts reach without a router. Next: run `e2e.sh` in CI; add a stand-in test for `nod-sync.sh`'s SQM speed-cap and fair-sharing edits (needs a fake `/etc/config/sqm` path, which the script hard-codes); and a stand-in for the `nod-sync.sh` status POST once `/tmp/node-state` can be pointed at a temp dir.
- Sign-in return path: add an end-to-end style test for the redirect after "Create a Cumulus ID" (the bar's OAuth round trip is in the canonical `cumulus-bar.js`, which must not be edited here).
- README "Not built yet": phone host agents (device-by-device testing needed; not a web-only task).

## Notes

- `web/cumulus-bar.js` is a copy of the canonical file (`id.cumuluscloud.app/id/bar.js`). Do not edit it here; re-copy instead.
- `web/sw.js` is network-first, so the `CACHE` name was not bumped for the `app.js` change.
