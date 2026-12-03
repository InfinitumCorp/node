# Google Play Data safety: Nøde

Answers for the Play Console "Data safety" form. They describe what the code in this repo does today. `test/play-data-safety.test.ts` fails if a purpose, endpoint, host or deletion route named here disappears from the code, so update this file in the same change as any data change. Not legal advice; William confirms the final answers before submission.

Scope: the Nøde web app (`web/`) and its API (`src/app.ts`, `src/store.ts`). The router scripts (`firmware/openwrt/`) run on the host's router and are described in the last section.

## Data collected

| Play data type | Collected? | What it is | Linked to a person? | Purpose | Optional? |
|---|---|---|---|---|---|
| Personal info: User IDs | Yes | Cumulus ID account id (`cid_…`), for hosts who sign in | Yes, for hosts only | Account management, app functionality | Needed for hosting. Guests do not need an account. |
| Location: Approximate location | Yes, host | Hotspot position, stored to a 7-character geohash (about 150 m). Exact coordinates are not stored. | Yes, to the host's account | App functionality | Only when the host places a hotspot |
| Location: Approximate location | Yes, guest, not stored | Browser location, rounded to 3 decimal places (about 110 m), sent once in the search request `GET /api/hotspots`. Nøde does not store it. | No | App functionality (find nearby hotspots) | Only when the guest taps "Find"  |
| App activity: App interactions / Page views | Yes | Amplitude page views and sessions (see below) | No | Analytics | Always on (see Amplitude) |
| App info and performance: Diagnostics | Yes, anonymous | Network quality samples: ok/failed, latency (ms), download speed (Mbps), per hotspot | No (session is a random id, hashed on arrival; area kept to about 5 km) | Analytics, network quality reports | Opt-in only (`network_quality`) |
| Other actions: Visits | Yes, anonymous | One counted visit per hotspot per session (`kind: visit`) | No (session hashed) | Analytics, venue busy-hours reports | Opt-in only (`venue_reports`) |
| App activity: Other user-generated content | Yes, host | Hotspot names and notes the host writes | Yes, to the host's account | App functionality | Host's choice |
| User-generated content: Problem reports | Yes, anonymous | A guest's problem reason (one of a fixed list) per hotspot, counted per day | No | App functionality | Guest's choice |
| Device or other IDs | No | No advertising ID, no device ID. Sessions are random ids. | | | |
| Financial info, health, messages, photos, contacts, files, calendar, web browsing | No | Not collected | | | |

Router data (host's router, after pairing): the router reports its state (sharing on or off), hottest temperature and guest data used, in MB, to `POST /api/router/status`. Nothing about individual guests is sent. The router key is stored only as its SHA-256 hash.

## Amplitude (analytics)

- The Amplitude Browser SDK is loaded on every page (`web/amplitude-boot.js`, `web/amplitude.vendor.js`), with a public API key.
- Only page views and sessions are measured. No autocapture, no session replay, no remote config, no IP tracking. The vendored SDK's init options (`Hv` in `web/amplitude.vendor.js`, passed to `init` by `initInfinitumAmplitude`) turn on only `autocapture.pageViews` and `autocapture.sessions`, and set `trackingOptions.ipAddress`, `fetchRemoteConfig` and `remoteConfig.fetchRemoteConfig` to false. `test/amplitude-config.test.ts` pins these options; re-check them when the vendored SDK is updated.
- Declare as analytics, collected, and shared with Amplitude as a service provider. William confirms the "shared" answer against Play's definition before submission.
- Network hosts it may connect to (`web/_headers` `connect-src`): `https://api2.amplitude.com` and `https://api.amplitude.com`. No other third-party network host is allowed.

## Consent and purposes

Each optional purpose is a separate switch, recorded in an append-only consent ledger (`src/consent.ts`, `src/store.ts`). Access to the network is never conditional on an optional purpose.

| Purpose id | Title in app | Necessary | Default |
|---|---|---|---|
| `service` | Run the network | Yes | Needed to sign in and connect; nothing sold |
| `network_quality` | Network quality reports | No | Off until chosen in the EU, UK, Russia and other markets; on with a notice in California and other US markets (can be turned off) |
| `venue_reports` | Venue busy-hours | No | Same as `network_quality` |
| `research` | Consumer research | No | Off until chosen (no collection code exists yet, so nothing is collected under it) |
| `campaign_measurement` | Campaign measurement | No | Off until chosen (no collection code exists yet, so nothing is collected under it) |
| `host_bandwidth` | Share my connection | No | Off until chosen everywhere |

Data is not sold. The licensed data products (network quality, venue busy-hours) are aggregated: areas of about 5 km, one-hour windows, groups under 10 suppressed, counts rounded to 5. They are never tied to an account.

## Security and transfer

- Encrypted in transit: the app and API are served over HTTPS.
- Session ids are random, rotate daily and are hashed on arrival. Router keys are stored only as SHA-256 hashes.
- Retention: anonymous measurements are deleted 100 days after their hour. Problem reports and routers' daily reports are kept 35 days.

## Deletion

- In the app: Your data, then "Delete my Nøde data" (`DELETE /api/me`). This removes the account, the consent ledger, hotspots with their notes, pauses, problem reports, visit records, routers and their keys.
- On the web, without the app: `https://<product host>/account/delete` (`web/account/delete/index.html`) explains the in-app steps. It cannot delete on its own, because deletion needs a signed-in session.
- Anonymous analytics cannot be linked to an account, so they are not deleted per person. Cumulus ID accounts are managed by Cumulus ID and are not deleted by Nøde.

## Not collected or sold

Message or page contents, browsing history, passwords, payment data, precise or continuous location, device advertising IDs, contacts, photos, sensitive locations, anything about children.

## Open items before submission

1. Confirm the "shared" answer for Amplitude.
2. Host-side request logs (for example Cloudflare access logs) may record the `lat`/`lng` query of a guest's search. The app does not store it, but the answer for "Approximate location, not stored" must hold for the server logs too. Check the log retention before submitting. The app's own logs are pinned by `test/log-privacy.test.ts`: the server writes only a fixed string and an error message, never the request URL or coordinates. The host's access logs are not covered by that test and still need a check.
3. `POST /api/telemetry` now refuses a quality sample without `purpose: "network_quality"` and a visit without `purpose: "venue_reports"` (403). This is a declared-purpose check, not a check of the guest's choice: guests have no account, so the server cannot see it. The web app sends the purpose only while that switch is on. A native app must do the same, and it is then the app's job to send the purpose only after the guest turned the switch on.
4. Privacy policy URL: the public policy is `https://<product host>/privacy/` (`web/privacy/index.html`), linked from the app footer and the deletion page. William must confirm its text before publishing, and add a privacy contact address (none is in the repo, so none is written). The in-app "What we collect" screen (`/#/privacy`) is not a policy document; the Play listing uses the `/privacy/` URL.
