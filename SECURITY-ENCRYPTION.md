# Security: encryption at rest in Nøde (inf512-v1)

**There is no "AES-512".** Nøde uses **inf512-v1** — *512-bit key material*: a 512-bit (64-byte)
master key, AES-256-GCM, and SHA-512-based HKDF. The reference implementation is vendored
unmodified in `third_party/inf512-v1/` (upstream commit and the one mechanical change are recorded
in `third_party/UPSTREAM.md`; envelope bytes are frozen and pinned by
`third_party/inf512-v1/vectors/inf512-v1.json`, which `test/inf512.test.ts` checks).

## What is covered

| Data | Where | How |
|---|---|---|
| Host's note for guests (free text a host writes about their venue) | `hotspot_notes.note` (D1 / SQLite) | AES-256-GCM envelope, base64url, record id bound into the info string |
| Buyer license reference (commercial data attached to data-license buyers) | `buyers.license` | AES-256-GCM envelope, buyer key hash bound into the info string |

Both go through `src/crypt.ts` (`sealField` on write, `openField` on read):
`info = "inf512-v1|node|<purpose>|<record-id>"`, so every row has its own HKDF-derived subkey.
Opening happens on every read path (`store.hotspot`, `myHotspots`, `nearby`, `publicHotspot`,
`store.buyer`). Legacy plaintext reads back as itself and migrates to an envelope on its next write.

## Master key

- `INF512_MASTER_KEY`, read from env/config by `src/server.ts` (Node) or the Worker's env bindings:
  64 bytes as 128 hex characters (a leading `0x` is accepted) or standard base64.
- Generate once per deployment with the vendored library's `randomMaster()`; never commit one.
  Without it, nothing changes: the covered columns are written as plaintext and one warning is
  logged when a field seal/open first runs without a key.
- Rotation: re-seal by configuring the new key and re-writing each covered value (the next
  `PATCH` of a note does this per hotspot; re-run `scripts/add-buyer.ts` per buyer). There is no
  automated rotation job yet. Rows sealed under an older key fail to open with the new one and are
  returned as stored bytes rather than breaking reads — check for the warning after rotating.

## What is deliberately not covered (honest scope)

- **Transport/TLS** — served by Cloudflare/Firebase Hosting, not this repo.
- **Anonymous analytics columns** (`quality_samples`, `venue_sessions`, problem counts,
  `report_log`) — deliberately unlinkable to anyone; session ids are hashed before storage.
- **Router keys and buyer keys** — only SHA-256 hashes are ever stored today (`routers.key_hash`,
  `buyers.key_hash`); the key itself is shown once at pairing/purchase.
- **The Russian mirror** (`mirror/`) — a stateless pass-through that stores nothing.
- **Firmware/router state** (uci config, `/tmp/node-state`) — lives on the router, out of scope here.
- **Browser storage** — the web app keeps only a daily-rotating anonymous session id in
  `localStorage`; the Cumulus ID token stays in the Cumulus bar's sessionStorage.
- **Searchable fields / range queries over encrypted values** — the two covered columns are read
  back whole; no queries filter on them encrypted.
- **XTS / file-level encryption** — not used: Nøde persists no files or volumes; both runtimes
  (Cloudflare Workers D1 and node:sqlite) get GCM envelopes through the same WebCrypto path
  (`web.ts`). XTS is available in the vendored library and tested against the shared vectors, so a
  future file/volume store can adopt it unchanged.
- **Key availability attacks** — an operator with the database but no key sees envelopes; envelopes
  replaced wholesale with older valid ones (rollback) are not detected. Binding ids into `info`
  stops cross-record swaps, not same-record rollbacks.
- Not FIPS validated. The vendored library's Kotlin/Swift paths are not used by this product.

## Verification

`npm test` runs 65 tests including `test/inf512.test.ts`: frozen-vector known answers (GCM, XTS,
HKDF/HMAC/SHA-512), round-trips through the real HTTP call path and store, tamper (one flipped
byte must fail), wrong-key and wrong-info rejection, plaintext migration, Node-vs-WebCrypto parity,
and the no-master-key fallback. CI covers Node only; Workers behaviour is identical code via the
same WebCrypto surface.
