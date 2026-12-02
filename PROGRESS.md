# PROGRESS

Overnight build log for branch `feat/node-build-2026-12-03`. Newest first.

## Done

- **Sign-in returns to the tab the person was on** (`web/app.js`, `test/static.test.ts`). The bar's redirect URI drops the `#hash`, so after "Create a Cumulus ID" or "Sign in" from the Host tab the person came back signed in but on Find. `start()` now reads the bar's pending-sign-in marker before `loadBar()`, and `route()` keeps the last view in `sessionStorage` (`node:view`) except on the `?code` step. When signed in after a sign-in, the view is restored with `history.replaceState` before it is drawn. `web/cumulus-bar.js` is unchanged. A static test checks the wiring; it does not run the bar's OAuth round trip. (`npm test`: 81 pass, 0 fail, 1 skipped; before: 80 pass.)

- **Router sync status POST is tested** (`test/router-sync.test.ts`). `nod-sync.sh` reports nod-limits' state, hottest thermal zone and guest MB to `/api/router/status`, and that body had no test. The test points a copy of the script's `/tmp/node-state` at a temp file (same copy-and-substitute approach as the SQM tests; the shipped script is unchanged). 5 new cases: the POST carries state, tempC and usedMb as JSON, with the key read from a header file; a non-numeric temperature or usage is left out; quotes and backslashes are stripped from the state so the JSON stays valid; no POST after the app answers 401; no POST when nod-limits left no state file. The status POST is now covered, so the item is removed from "Next candidates". (`npm test`: 80 pass, 0 fail, 1 skipped; before: 75 pass.)
- **Router sync SQM speed cap and fair sharing are tested** (`test/router-sync.test.ts`). `nod-sync.sh` writes the guest speed cap into `/etc/config/sqm` when the app's `max_mbps` changes, and adds the `dual-dsthost` / `dual-srchost` fair-sharing options to routers that don't have them yet. Nothing tested those edits, because the script hard-codes `/etc/config/sqm`. Each test run now copies the script to a temp dir with that path pointed at a temp file (the shipped script is unchanged). 4 new cases: a new cap is written in kbit/s on both queues and fair sharing is added; an unchanged cap is not rewritten; hand-set fair-sharing options are kept while the cap still changes; with no SQM file the queue is left alone. Still not covered: the `/etc/init.d/sqm reload` call (the test machine has no init.d) and the status POST body. (`npm test`: 75 pass, 0 fail, 1 skipped; before: 71 pass.)
- **Router sync script is tested outside the e2e** (`test/router-sync.test.ts`). `firmware/openwrt/nod-sync.sh` (the 5-minute pull from the app: key handling, 401 stops sharing, unreachable keeps last settings, number and hour checks, guest network name checks, and the firewall/DNS fixes for older routers) had no test that `npm test` runs. The new test runs the real script with `sh` and stand-ins for `uci`, `curl`, `jsonfilter`, `logger`, `wifi` and `nod-limits`. 11 cases. It checks the key goes in a header file and never in curl's arguments. Not covered: the SQM edits (they need `/etc/config/sqm`) and the status POST body (it reads the fixed `/tmp/node-state`, which `router-limits.test.ts` also uses, so it is left out to avoid a race between the two files). (`npm test`: 71 pass, 0 fail, 1 skipped; before: 60 pass.)
- **Router limits script is tested outside the e2e** (`test/router-limits.test.ts`). `firmware/openwrt/nod-limits.sh` (stop switch, sharing hours, daily cap, non-numeric cap fallback, reason priority) only ran in the Docker e2e, which `npm test` never runs. The new test runs the real script with `sh` and stand-in `uci`, `date`, `logger` and `wifi` commands, so it runs on any dev machine. 8 cases. Not covered here: the `/sys` traffic counters and thermal zones (they don't exist off-router), which stay in `firmware/openwrt/test/e2e.sh`. The test writes `/tmp/node-state` and `/tmp/node-usage` (fixed paths in the script) and removes them afterwards. (`npm test`: 60 pass, 0 fail, 1 skipped; before: 52 pass.)
- **Create a Cumulus ID button actually starts account creation** (`web/app.js`). The sign-in card called `CumulusID.signIn({ create: true })`, but the bar's exported `signIn` drops its argument, so the button behaved like plain sign-in. It now calls `CumulusID.create()`, which sends `prompt=create`. A regression test in `test/static.test.ts` checks the call site and the bar's entry points. (`npm test`: 52 pass, 0 fail, 1 skipped; baseline was 51 pass.)

## Baseline state (from README and code, as of 2026-12-03)

- API, consent ledger, privacy coarsening, Cumulus ID sign-in, OpenAPI coverage, router scripts and their SHA256 checks all have tests and pass.
- No `TODO`/`FIXME` markers in `src/`, `web/`, `test/`, `firmware/`.

## Next candidates

- Router scripts: `firmware/openwrt/test/e2e.sh` is still not run by `npm test` (needs Docker with `openwrt/rootfs:x86-64-23.05.6`; Docker is not on this Mac). It does cover `nod-limits.sh`. `router-limits.test.ts` and `router-sync.test.ts` cover the logic both scripts reach without a router. Next: run `e2e.sh` in CI.
- Sign-in return path: a behavioural test of the OAuth round trip (`/?code` → redeem → `/#cid_token`) is still missing. The repo has no DOM harness and no dependencies, so it needs one added first. The bar itself is canonical in `cumulus-bar.js`, which must not be edited here.
- README "Not built yet": phone host agents (device-by-device testing needed; not a web-only task).

## Notes

- `web/cumulus-bar.js` is a copy of the canonical file (`id.cumuluscloud.app/id/bar.js`). Do not edit it here; re-copy instead.
- `web/sw.js` is network-first, so the `CACHE` name was not bumped for the `app.js` change.
