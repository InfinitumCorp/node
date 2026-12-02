# PROGRESS

Overnight build log for branch `feat/node-build-2026-12-03`. Newest first.

## Done

- **Create a Cumulus ID button actually starts account creation** (`web/app.js`). The sign-in card called `CumulusID.signIn({ create: true })`, but the bar's exported `signIn` drops its argument, so the button behaved like plain sign-in. It now calls `CumulusID.create()`, which sends `prompt=create`. A regression test in `test/static.test.ts` checks the call site and the bar's entry points. (`npm test`: 52 pass, 0 fail, 1 skipped; baseline was 51 pass.)

## Baseline state (from README and code, as of 2026-12-03)

- API, consent ledger, privacy coarsening, Cumulus ID sign-in, OpenAPI coverage, router scripts and their SHA256 checks all have tests and pass.
- No `TODO`/`FIXME` markers in `src/`, `web/`, `test/`, `firmware/`.

## Next candidates

- Router scripts: `firmware/openwrt/test/e2e.sh` exists but is not run by `npm test`. Check whether it can run locally and whether it covers `nod-limits.sh`.
- Sign-in return path: add an end-to-end style test for the redirect after "Create a Cumulus ID" (the bar's OAuth round trip is in the canonical `cumulus-bar.js`, which must not be edited here).
- README "Not built yet": phone host agents (device-by-device testing needed; not a web-only task).

## Notes

- `web/cumulus-bar.js` is a copy of the canonical file (`id.cumuluscloud.app/id/bar.js`). Do not edit it here; re-copy instead.
- `web/sw.js` is network-first, so the `CACHE` name was not bumped for the `app.js` change.
